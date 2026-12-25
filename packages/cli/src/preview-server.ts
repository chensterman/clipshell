import { createReadStream, watch, type FSWatcher } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { spawn, type ChildProcess } from "node:child_process";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { probeMedia } from "./media.ts";
import { buildPreviewModel, type PreviewModel } from "./preview-model.ts";
import { faceIndexRel, readFaceFile } from "./faces-media.ts";
import { resolveInside, withCaptions, wordIndexSchema, type AssetFacts, type FaceIndex, type WordIndex } from "@clipshell/compile";
import { applyBlurStrength, applyCaptionStyle, applyCaptionWord, applyClipPatch, captionStyleSchema, isVideoTrack, parseProject, setFaceRole, splitClip, writeProject, type Project } from "@clipshell/schema";
import { indexProject, wordIndexRel } from "./index-media.ts";
import { z } from "zod";

const sessionSchema = z.object({
  playheadMs: z.number().int().nonnegative(),
  selection: z
    .object({
      kind: z.enum(["range", "word", "face"]),
      t0: z.number().int().nonnegative().optional(),
      t1: z.number().int().nonnegative().optional(),
      clipId: z.string().optional(),
      lineId: z.string().optional(),
      word: z.string().optional(),
      face: z.string().optional(),
      assetId: z.string().optional(),
    })
    .nullable()
    .optional(),
});

export type PreviewSession = z.infer<typeof sessionSchema>;

export type ReelHistory = {
  stack: string[];
  lastKind: string;
  lastAt: number;
};

type Io = {
  file: string;
  projectDir: string;
  stdout: (chunk: string) => void;
  stderr: (chunk: string) => void;
};

export function createReelHistory(): ReelHistory {
  return { stack: [], lastKind: "", lastAt: 0 };
}

/** Write the reel, keeping the previous text so the preview can undo. Slider drags of the same kind share one step. */
export async function writeReel(file: string, yaml: string, history: ReelHistory, kind: string, now = Date.now()): Promise<void> {
  const current = await readFile(file, "utf8");
  if (current === yaml) return;
  if (history.lastKind !== kind || now - history.lastAt > 400) {
    history.stack.push(current);
    if (history.stack.length > 50) history.stack.shift();
  }
  history.lastKind = kind;
  history.lastAt = now;
  await writeFile(file, yaml);
}

/** Restore the previous reel text. Returns false when there is nothing to undo. */
export async function undoReel(file: string, history: ReelHistory): Promise<boolean> {
  const previous = history.stack.pop();
  if (previous == null) return false;
  history.lastKind = "";
  history.lastAt = 0;
  await writeFile(file, previous);
  return true;
}

export async function startPreview(io: Io): Promise<number> {
  const clients = new Set<http.ServerResponse>();
  const job = { kind: "" as "" | "index" | "render", state: "idle" as "idle" | "running" | "error", message: "", output: "" };
  const history = createReelHistory();
  const server = http.createServer((req, res) => {
    void handle(io, clients, job, history, req, res).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      if (!res.headersSent) sendJson(res, 500, { ok: false, message });
      else res.end();
    });
  });
  const apiPort = await listen(server);
  const api = `http://127.0.0.1:${apiPort}`;
  const uiPort = await firstFreePort(5174);
  const previewDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../apps/preview");
  const viteBin = path.join(previewDir, "node_modules", ".bin", "vite");
  let vite: ChildProcess;
  try {
    await stat(viteBin);
  } catch {
    io.stderr("The preview app is not installed. From the repo root, run pnpm install.\n");
    server.close();
    return 1;
  }
  vite = spawn(viteBin, ["--host", "127.0.0.1", "--port", String(uiPort), "--strictPort"], {
    cwd: previewDir,
    env: { ...process.env, CLIP_PREVIEW_API: api, CLIP_PREVIEW_PORT: String(uiPort) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  vite.stderr?.on("data", (chunk: Buffer) => {
    const text = chunk.toString();
    if (text.toLowerCase().includes("error")) io.stderr(text);
  });

  const stopWatch = watchProject(io.file, io.projectDir, () => {
    broadcast(clients, "project");
  });

  const ui = `http://127.0.0.1:${uiPort}`;
  const ready = await waitForHttp(ui, 20000);
  if (!ready) {
    io.stderr("The preview page did not start.\n");
    await shutdown(server, vite, stopWatch);
    return 1;
  }
  io.stdout(`preview  ${ui}\nsession  .clip/session.json\n`);

  await new Promise<void>((resolve) => {
    const stop = () => resolve();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    vite.once("exit", stop);
  });
  await shutdown(server, vite, stopWatch);
  return 0;
}

type PreviewJob = { kind: "" | "index" | "render"; state: "idle" | "running" | "error"; message: string; output: string };

async function handle(
  io: Io,
  clients: Set<http.ServerResponse>,
  job: PreviewJob,
  history: ReelHistory,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (req.method === "POST" && url.pathname === "/api/undo") {
    const undone = await undoReel(io.file, history);
    if (!undone) {
      sendJson(res, 400, { ok: false, message: "There is nothing to undo." });
      return;
    }
    sendJson(res, 200, { ok: true });
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/job") {
    sendJson(res, 200, job);
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/index") {
    if (job.state === "running") {
      sendJson(res, 409, { ok: false, message: "Indexing is already running." });
      return;
    }
    const project = await loadProject(io.file);
    if (!project) {
      sendJson(res, 400, { ok: false, message: "Could not read the reel." });
      return;
    }
    job.kind = "index";
    job.state = "running";
    job.message = "Indexing words and faces…";
    broadcast(clients, "job");
    try {
      const indexed = await indexProject(project, io.projectDir, {});
      if (indexed.issues.length > 0) {
        job.state = "error";
        job.message = indexed.issues[0]?.message ?? "Indexing failed.";
      } else {
        job.state = "idle";
        job.message = "";
      }
    } catch (error) {
      job.state = "error";
      job.message = error instanceof Error ? error.message : String(error);
    }
    broadcast(clients, "job");
    broadcast(clients, "project");
    sendJson(res, job.state === "error" ? 500 : 200, { ok: job.state !== "error", message: job.message });
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/render") {
    if (job.state === "running") {
      sendJson(res, 409, { ok: false, message: "The preview is already busy." });
      return;
    }
    const body = await readBody(req);
    let json: { profile?: unknown } = {};
    try {
      json = body ? JSON.parse(body) as { profile?: unknown } : {};
    } catch {
      sendJson(res, 400, { ok: false, message: "Render request was not valid JSON." });
      return;
    }
    const profile = json.profile === "final" ? "final" : "preview";
    const output = profile === "final" ? "renders/final.mp4" : "renders/preview.mp4";
    job.kind = "render";
    job.state = "running";
    job.message = profile === "final" ? "Rendering the full-size file…" : "Rendering a preview file…";
    job.output = "";
    broadcast(clients, "job");
    try {
      await runRender(io.file, profile, output);
      job.state = "idle";
      job.message = "";
      job.output = output;
    } catch (error) {
      job.state = "error";
      job.message = error instanceof Error ? error.message : String(error);
    }
    broadcast(clients, "job");
    sendJson(res, job.state === "error" ? 500 : 200, { ok: job.state !== "error", message: job.message, output: job.output });
    return;
  }
  if (req.method === "GET" && url.pathname.startsWith("/renders/")) {
    const name = segment(url.pathname.slice("/renders/".length));
    const abs = name ? resolveInside(io.projectDir, path.join("renders", name)) : null;
    if (!abs) {
      sendJson(res, 404, { ok: false, message: "Missing render." });
      return;
    }
    await serveFile(req, res, abs);
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/project") {
    const model = await loadModel(io);
    sendJson(res, model ? 200 : 500, model ?? { ok: false, message: "Could not read the reel." });
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/session") {
    sendJson(res, 200, await readSession(io.projectDir));
    return;
  }
  if (req.method === "PUT" && url.pathname === "/api/caption-word") {
    const body = await readBody(req);
    let json: { lineId?: unknown; t0?: unknown; w?: unknown };
    try {
      json = JSON.parse(body) as { lineId?: unknown; t0?: unknown; w?: unknown };
    } catch {
      sendJson(res, 400, { ok: false, message: "Caption word was not valid JSON." });
      return;
    }
    if (typeof json.lineId !== "string" || typeof json.t0 !== "number" || typeof json.w !== "string") {
      sendJson(res, 400, { ok: false, message: "Caption word needs a line id, a start time, and text." });
      return;
    }
    const project = await loadProject(io.file);
    const next = project ? applyCaptionWord(project, json.lineId, Math.round(json.t0), json.w) : undefined;
    if (!next) {
      sendJson(res, 400, { ok: false, message: "That caption word is not on this reel." });
      return;
    }
    await writeReel(io.file, writeProject(next), history, "caption-word");
    sendJson(res, 200, { ok: true });
    return;
  }
  if (req.method === "PUT" && url.pathname === "/api/caption-style") {
    const body = await readBody(req);
    let json: unknown;
    try {
      json = JSON.parse(body);
    } catch {
      sendJson(res, 400, { ok: false, message: "Caption style was not valid JSON." });
      return;
    }
    const style = captionStyleSchema.safeParse(json);
    if (!style.success) {
      sendJson(res, 400, { ok: false, message: "Caption style did not match the expected shape." });
      return;
    }
    const project = await loadProject(io.file);
    const next = project ? applyCaptionStyle(project, style.data) : undefined;
    if (!next) {
      sendJson(res, 400, { ok: false, message: "This reel has no caption track." });
      return;
    }
    await writeReel(io.file, writeProject(next), history, "caption-style");
    sendJson(res, 200, { ok: true });
    return;
  }
  if (req.method === "PUT" && url.pathname === "/api/face-role") {
    const body = await readBody(req);
    let json: { face?: unknown; role?: unknown };
    try {
      json = JSON.parse(body) as { face?: unknown; role?: unknown };
    } catch {
      sendJson(res, 400, { ok: false, message: "Face role was not valid JSON." });
      return;
    }
    if ((json.role !== "blur" && json.role !== "keep") || typeof json.face !== "string") {
      sendJson(res, 400, { ok: false, message: "Face role needs a face id and a role of blur or keep." });
      return;
    }
    const project = await loadProject(io.file);
    const next = project ? setFaceRole(project, json.face, json.role) : undefined;
    if (!next) {
      sendJson(res, 400, { ok: false, message: "That face id is not valid." });
      return;
    }
    await writeReel(io.file, writeProject(next), history, "face-role");
    sendJson(res, 200, { ok: true });
    return;
  }
  if (req.method === "PUT" && url.pathname === "/api/face-roles") {
    const body = await readBody(req);
    let json: { faces?: unknown; role?: unknown };
    try {
      json = JSON.parse(body) as { faces?: unknown; role?: unknown };
    } catch {
      sendJson(res, 400, { ok: false, message: "Face roles were not valid JSON." });
      return;
    }
    if ((json.role !== "blur" && json.role !== "keep") || !Array.isArray(json.faces) || json.faces.some((face) => typeof face !== "string")) {
      sendJson(res, 400, { ok: false, message: "Face roles need a list of face ids and a role of blur or keep." });
      return;
    }
    const project = await loadProject(io.file);
    if (!project) {
      sendJson(res, 400, { ok: false, message: "Could not read the reel." });
      return;
    }
    let next = project;
    for (const face of json.faces as string[]) {
      const updated = setFaceRole(next, face, json.role);
      if (!updated) {
        sendJson(res, 400, { ok: false, message: "That face id is not valid." });
        return;
      }
      next = updated;
    }
    await writeReel(io.file, writeProject(next), history, "face-roles");
    sendJson(res, 200, { ok: true });
    return;
  }
  if (req.method === "PUT" && url.pathname === "/api/blur-strength") {
    const body = await readBody(req);
    let json: { strength?: unknown };
    try {
      json = JSON.parse(body) as { strength?: unknown };
    } catch {
      sendJson(res, 400, { ok: false, message: "Blur strength was not valid JSON." });
      return;
    }
    if (typeof json.strength !== "number" || !Number.isFinite(json.strength)) {
      sendJson(res, 400, { ok: false, message: "Blur strength needs a number from 1 to 96." });
      return;
    }
    const project = await loadProject(io.file);
    if (!project) {
      sendJson(res, 400, { ok: false, message: "Could not read the reel." });
      return;
    }
    await writeReel(io.file, writeProject(applyBlurStrength(project, json.strength)), history, "blur-strength");
    sendJson(res, 200, { ok: true });
    return;
  }
  if (req.method === "PUT" && url.pathname === "/api/clip") {
    const body = await readBody(req);
    let json: { id?: unknown; srcInMs?: unknown; srcOutMs?: unknown; gapBeforeMs?: unknown; gain?: unknown; speed?: unknown };
    try {
      json = JSON.parse(body) as typeof json;
    } catch {
      sendJson(res, 400, { ok: false, message: "Clip edit was not valid JSON." });
      return;
    }
    if (typeof json.id !== "string") {
      sendJson(res, 400, { ok: false, message: "Clip edit needs a clip id." });
      return;
    }
    const project = await loadProject(io.file);
    const clip = project?.tracks.flatMap((track) => (track.kind === "caption" ? [] : track.clips)).find((item) => item.id === json.id);
    if (!project || !clip) {
      sendJson(res, 400, { ok: false, message: "That clip id is not on this reel." });
      return;
    }
    let sourceDurationMs: number | undefined;
    if (typeof json.srcInMs === "number" || typeof json.srcOutMs === "number") {
      const src = project.assets[clip.asset]?.src;
      const abs = src ? resolveInside(io.projectDir, src) : null;
      if (abs) {
        const probe = await probeMedia(abs);
        sourceDurationMs = probe.durationMs;
      }
    }
    const next = applyClipPatch(project, {
      id: json.id,
      srcInMs: typeof json.srcInMs === "number" ? json.srcInMs : undefined,
      srcOutMs: typeof json.srcOutMs === "number" ? json.srcOutMs : undefined,
      gapBeforeMs: typeof json.gapBeforeMs === "number" ? json.gapBeforeMs : undefined,
      gain: typeof json.gain === "number" ? json.gain : undefined,
      speed: typeof json.speed === "number" ? json.speed : undefined,
      sourceDurationMs,
    });
    if (!next) {
      sendJson(res, 400, { ok: false, message: "That trim leaves nothing to play." });
      return;
    }
    const timing = typeof json.speed === "number" || typeof json.srcInMs === "number" || typeof json.srcOutMs === "number" || typeof json.gapBeforeMs === "number";
    const retimed = timing ? await captionsForSpeed(next, io.projectDir) : next;
    await writeReel(io.file, writeProject(retimed), history, "clip");
    sendJson(res, 200, { ok: true });
    return;
  }
  if (req.method === "PUT" && url.pathname === "/api/split") {
    const body = await readBody(req);
    let json: { id?: unknown; playheadMs?: unknown };
    try {
      json = JSON.parse(body) as { id?: unknown; playheadMs?: unknown };
    } catch {
      sendJson(res, 400, { ok: false, message: "Split was not valid JSON." });
      return;
    }
    if (typeof json.id !== "string" || typeof json.playheadMs !== "number") {
      sendJson(res, 400, { ok: false, message: "Split needs a clip id and a playhead time." });
      return;
    }
    const project = await loadProject(io.file);
    const next = project ? splitClip(project, json.id, Math.round(json.playheadMs)) : undefined;
    if (!next) {
      sendJson(res, 400, { ok: false, message: "That split is too close to a clip edge." });
      return;
    }
    await writeReel(io.file, writeProject(next), history, "split");
    sendJson(res, 200, { ok: true });
    return;
  }
  if (req.method === "PUT" && url.pathname === "/api/session") {
    const body = await readBody(req);
    const parsed = sessionSchema.safeParse(JSON.parse(body));
    if (!parsed.success) {
      sendJson(res, 400, { ok: false, message: "Session did not match the expected shape." });
      return;
    }
    await writeSession(io.projectDir, parsed.data);
    sendJson(res, 200, { ok: true });
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/events") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    res.write(": ok\n\n");
    clients.add(res);
    req.on("close", () => clients.delete(res));
    return;
  }
  if (req.method === "GET" && url.pathname.startsWith("/media/")) {
    const assetId = segment(url.pathname.slice("/media/".length));
    const project = await loadProject(io.file);
    const src = assetId ? project?.assets[assetId]?.src : undefined;
    const abs = src ? resolveInside(io.projectDir, src) : null;
    if (!abs) {
      sendJson(res, 404, { ok: false, message: "Missing media." });
      return;
    }
    await serveFile(req, res, abs);
    return;
  }
  if (req.method === "GET" && url.pathname.startsWith("/stills/")) {
    const [assetId, trackId] = url.pathname.slice("/stills/".length).split("/").map(segment);
    const abs = await stillPath(io, assetId, trackId);
    if (!abs) {
      sendJson(res, 404, { ok: false, message: "Missing still." });
      return;
    }
    await serveFile(req, res, abs);
    return;
  }
  sendJson(res, 404, { ok: false, message: "Not found." });
}

async function loadModel(io: Io): Promise<PreviewModel | null> {
  const project = await loadProject(io.file);
  if (!project) return null;
  const faces = await loadFaces(project, io.projectDir);
  const sources: Record<string, { width: number; height: number }> = {};
  const facts: Record<string, AssetFacts> = {};
  for (const [id, asset] of Object.entries(project.assets)) {
    const abs = resolveInside(io.projectDir, asset.src);
    if (!abs) {
      facts[id] = { exists: false };
      continue;
    }
    try {
      const probe = await probeMedia(abs);
      facts[id] = { exists: true, ...probe };
      if (probe.width && probe.height) sources[id] = { width: probe.width, height: probe.height };
    } catch {
      facts[id] = { exists: true, hasVideo: false };
    }
  }
  const model = buildPreviewModel({
    file: path.basename(io.file),
    project,
    projectDir: io.projectDir,
    faces,
    sources,
    facts,
  });
  const indexes = [];
  for (const [id, asset] of Object.entries(project.assets)) {
    const fact = facts[id];
    if (fact?.hasVideo === false && fact.hasAudio) {
      indexes.push({ assetId: id, words: true, faces: true });
      continue;
    }
    const wordsPath = resolveInside(io.projectDir, wordIndexRel(id));
    const facesPath = resolveInside(io.projectDir, faceIndexRel(id));
    const words = wordsPath ? await exists(wordsPath) : false;
    const faceIndex = facesPath ? await exists(facesPath) : false;
    indexes.push({ assetId: id, words, faces: faceIndex });
    if (fact?.exists && !words) {
      model.issues.push({ code: "word_index_missing", assetId: id, message: `${id} has no word index. Run clip index.` });
    }
    if (fact?.exists && fact.hasVideo !== false && !faceIndex) {
      model.issues.push({ code: "face_index_missing", assetId: id, message: `${id} has no face index. Run clip index.` });
    }
  }
  model.indexes = indexes;
  return model;
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

function broadcast(clients: Set<http.ServerResponse>, event: string): void {
  for (const client of clients) client.write(`event: ${event}\ndata: refresh\n\n`);
}

function runRender(file: string, profile: "preview" | "final", output: string): Promise<void> {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  const tsx = path.join(root, "node_modules", "tsx", "dist", "cli.mjs");
  const cli = path.join(root, "packages", "cli", "src", "main.ts");
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [tsx, cli, "render", file, "--profile", profile, "--out", output, "--json"], {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(stderr.trim() || `Render failed with code ${code ?? "unknown"}.`));
    });
  });
}

/** Place caption words on the timeline again after a clip's speed or source range changes. */
async function captionsForSpeed(project: Project, projectDir: string): Promise<Project> {
  if (!project.tracks.some((track) => track.kind === "caption")) return project;
  const indexes: Record<string, WordIndex> = {};
  for (const clip of project.tracks.find(isVideoTrack)?.clips ?? []) {
    if (indexes[clip.asset]) continue;
    const indexPath = resolveInside(projectDir, wordIndexRel(clip.asset));
    if (!indexPath) return project;
    try {
      indexes[clip.asset] = wordIndexSchema.parse(JSON.parse(await readFile(indexPath, "utf8")));
    } catch {
      return project;
    }
  }
  return withCaptions(project, indexes);
}

async function loadProject(file: string): Promise<Project | null> {
  try {
    const parsed = parseProject(await readFile(file, "utf8"));
    return parsed.ok ? parsed.project : null;
  } catch {
    return null;
  }
}

async function loadFaces(project: Project, projectDir: string): Promise<Record<string, FaceIndex>> {
  const story = project.tracks.find((track) => track.kind === "video");
  const faces: Record<string, FaceIndex> = {};
  if (!story || story.kind !== "video") return faces;
  for (const clip of story.clips) {
    if (faces[clip.asset]) continue;
    const indexPath = resolveInside(projectDir, faceIndexRel(clip.asset));
    if (!indexPath) continue;
    try {
      faces[clip.asset] = await readFaceFile(indexPath);
    } catch {
      // A missing index just leaves the face rail empty.
    }
  }
  return faces;
}

async function stillPath(io: Io, assetId: string | null, trackId: string | null): Promise<string | null> {
  if (!assetId || !trackId) return null;
  const project = await loadProject(io.file);
  if (!project) return null;
  const indexPath = resolveInside(io.projectDir, faceIndexRel(assetId));
  if (!indexPath) return null;
  try {
    const index = await readFaceFile(indexPath);
    const track = index.tracks.find((item) => item.id === trackId);
    if (!track?.still) return null;
    return resolveInside(io.projectDir, track.still);
  } catch {
    return null;
  }
}

async function readSession(projectDir: string): Promise<PreviewSession> {
  try {
    const parsed = sessionSchema.parse(JSON.parse(await readFile(path.join(projectDir, ".clip", "session.json"), "utf8")));
    return parsed;
  } catch {
    return { playheadMs: 0, selection: null };
  }
}

async function writeSession(projectDir: string, session: PreviewSession): Promise<void> {
  const dir = path.join(projectDir, ".clip");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "session.json"), `${JSON.stringify(session, null, 2)}\n`);
}

async function serveFile(req: http.IncomingMessage, res: http.ServerResponse, abs: string): Promise<void> {
  const info = await stat(abs);
  const type = contentType(abs);
  const range = req.headers.range;
  if (range) {
    const match = /^bytes=(\d+)-(\d*)$/.exec(range);
    if (!match) {
      res.writeHead(416, { "Content-Range": `bytes */${info.size}` });
      res.end();
      return;
    }
    const start = Number(match[1]);
    const end = match[2] ? Number(match[2]) : info.size - 1;
    if (start >= info.size || end < start) {
      res.writeHead(416, { "Content-Range": `bytes */${info.size}` });
      res.end();
      return;
    }
    res.writeHead(206, {
      "Content-Type": type,
      "Content-Length": end - start + 1,
      "Content-Range": `bytes ${start}-${end}/${info.size}`,
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-cache",
    });
    createReadStream(abs, { start, end }).pipe(res);
    return;
  }
  res.writeHead(200, {
    "Content-Type": type,
    "Content-Length": info.size,
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-cache",
  });
  createReadStream(abs).pipe(res);
}

export function contentType(file: string): string {
  const ext = path.extname(file).toLowerCase();
  if (ext === ".mp4") return "video/mp4";
  if (ext === ".webm") return "video/webm";
  if (ext === ".mp3") return "audio/mpeg";
  if (ext === ".wav") return "audio/wav";
  if (ext === ".m4a") return "audio/mp4";
  if (ext === ".aac") return "audio/aac";
  if (ext === ".ogg") return "audio/ogg";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".png") return "image/png";
  return "application/octet-stream";
}

function segment(value: string | undefined): string | null {
  if (!value) return null;
  let decoded = value;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return null;
  }
  if (!decoded || decoded.includes("/") || decoded.includes("\\") || decoded.includes("..")) return null;
  return decoded;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload), "Cache-Control": "no-cache" });
  res.end(payload);
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 1_000_000) {
        reject(new Error("Session body is too large."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function watchProject(file: string, projectDir: string, onChange: () => void): () => void {
  const watchers: FSWatcher[] = [];
  let timer: NodeJS.Timeout | undefined;
  const fire = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(onChange, 80);
  };
  for (const target of [file, path.join(projectDir, ".clip", "index")]) {
    try {
      watchers.push(watch(target, fire));
    } catch {
      // The index folder appears after the first clip index.
    }
  }
  return () => {
    if (timer) clearTimeout(timer);
    for (const item of watchers) item.close();
  };
}

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address && typeof address === "object") resolve(address.port);
      else reject(new Error("Preview API did not bind a port."));
    });
  });
}

function firstFreePort(start: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = http.createServer();
    probe.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE" && start < 5300) {
        resolve(firstFreePort(start + 1));
        return;
      }
      reject(error);
    });
    probe.listen(start, "127.0.0.1", () => {
      const address = probe.address();
      const port = address && typeof address === "object" ? address.port : start;
      probe.close(() => resolve(port));
    });
  });
}

async function waitForHttp(url: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok || response.status === 404) return true;
    } catch {
      // Vite is still booting.
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return false;
}

async function shutdown(server: http.Server, vite: ChildProcess, stopWatch: () => void): Promise<void> {
  stopWatch();
  if (!vite.killed) vite.kill("SIGTERM");
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
