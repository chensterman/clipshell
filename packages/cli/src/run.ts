import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  checkProject,
  facePolicy,
  planRender,
  renderAss,
  resolveInside,
  resolveOutput,
  tightenProject,
  withCaptions,
  wordIndexSchema,
  type AssetFacts,
  type FaceIndex,
  type RenderProfile,
  type VideoEncoder,
  type WordIndex,
} from "@clipshell/compile";
import {
  isCaptionTrack,
  isVideoTrack,
  parseProject,
  timelineDurationMs,
  videoTrack,
  writeProject,
  type Issue,
  type Project,
} from "@clipshell/schema";
import { blurMaskLayout, faceIndexRel, readFaceFile, streamBlurMask } from "./faces-media.ts";
import { indexProject, wordIndexRel } from "./index-media.ts";
import { startPreview } from "./preview-server.ts";
import { detectVideoEncoder, probeMedia, runFfmpeg } from "./media.ts";

export type Io = {
  cwd?: string;
  stdout?: (chunk: string) => void;
  stderr?: (chunk: string) => void;
};

type CommandName = "check" | "render" | "index" | "captions" | "tighten" | "preview";

type Flags = {
  json: boolean;
  dryRun: boolean;
  force: boolean;
  profile: RenderProfile;
  out?: string;
  file?: string;
  model?: string;
  minSilenceMs?: number;
};

type CommandParse = { command: CommandName; flags: Flags } | { help: true } | { error: string };

const HELP = `clip check [reel.yaml] [--json]
clip index [reel.yaml] [--model model.bin] [--force] [--json]
clip tighten [reel.yaml] [--min-silence-ms 400] [--dry-run] [--json]
clip captions [reel.yaml] [--dry-run] [--json]
clip render [reel.yaml] [--profile preview|final] [--out renders/preview.mp4] [--dry-run] [--json]
clip preview [reel.yaml]

Check a project, index words and faces, jump-cut pauses, and burn karaoke captions.
Name face:f1 on a clip to follow it. Blur only the tracks listed under effects.
preset sets the frame: reel 1080x1920, portrait 1080x1350, square 1080x1080, landscape 1920x1080.
size: [width, height] overrides that.
`;

export async function run(argv: string[], io: Io = {}): Promise<number> {
  const stdout = io.stdout ?? ((chunk: string) => process.stdout.write(chunk));
  const stderr = io.stderr ?? ((chunk: string) => process.stderr.write(chunk));
  const cwd = io.cwd ?? process.cwd();
  const parsed = parseArgv(argv);

  if ("error" in parsed) {
    stderr(`${parsed.error}${HELP}`);
    return 1;
  }
  if ("help" in parsed) {
    stdout(HELP);
    return 0;
  }

  const file = path.resolve(cwd, parsed.flags.file ?? "reel.yaml");
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch {
    return emit(stdout, stderr, parsed.flags.json, {
      ok: false,
      issues: [{ code: "project_missing", message: `Cannot read ${file}.` }],
    });
  }

  const loaded = parseProject(text);
  if (!loaded.ok) {
    return emit(stdout, stderr, parsed.flags.json, { ok: false, issues: loaded.issues });
  }

  const projectDir = path.dirname(file);
  if (parsed.command === "preview") {
    return startPreview({ file, projectDir, stdout, stderr });
  }
  if (parsed.command === "index") {
    const indexed = await indexProject(loaded.project, projectDir, {
      model: parsed.flags.model,
      force: parsed.flags.force,
    });
    const faceCounts = new Map(indexed.faces.map((item) => [item.assetId, item.tracks.length]));
    const wordCounts = new Map(indexed.words.map((item) => [item.assetId, item]));
    const ids = [...new Set([...wordCounts.keys(), ...faceCounts.keys()])];
    const summary = ids
      .map((id) => {
        const words = wordCounts.get(id);
        return `${id}: ${words?.words.length ?? 0} words, ${words?.silences.length ?? 0} silences, ${faceCounts.get(id) ?? 0} faces`;
      })
      .join("\n");
    return emit(stdout, stderr, parsed.flags.json, {
      ok: indexed.issues.length === 0,
      summary: summary || "indexed",
      indexes: indexed.words.map((item) => ({
        assetId: item.assetId,
        words: item.words.length,
        silences: item.silences.length,
      })),
      faces: indexed.faces.map((item) => ({
        assetId: item.assetId,
        tracks: item.tracks.map((track) => ({ id: `face:${track.id}`, still: track.still })),
      })),
      issues: indexed.issues,
    });
  }

  const { facts, issues: probeIssues } = await loadFacts(loaded.project, projectDir);
  const { faces, issues: faceIssues } = await readFaceIndexes(loaded.project, projectDir);
  const issues = [...probeIssues, ...faceIssues, ...checkProject(loaded.project, { projectDir, facts, faces })];
  const clipCount = videoTrack(loaded.project)?.clips.length ?? 0;
  const summary = {
    durationMs: timelineDurationMs(loaded.project),
    width: loaded.project.size[0],
    height: loaded.project.size[1],
    clipCount,
    issues,
  };

  if (parsed.command === "captions" || parsed.command === "tighten") {
    if (issues.length > 0) return emit(stdout, stderr, parsed.flags.json, { ok: false, ...summary });
    const loadedIndexes = await readIndexes(loaded.project, projectDir);
    if ("issues" in loadedIndexes) return emit(stdout, stderr, parsed.flags.json, { ok: false, issues: loadedIndexes.issues });
    const edited =
      parsed.command === "tighten"
        ? withCaptions(tightenProject(loaded.project, loadedIndexes.indexes, { minSilenceMs: parsed.flags.minSilenceMs }), loadedIndexes.indexes)
        : withCaptions(loaded.project, loadedIndexes.indexes);
    const story = videoTrack(edited);
    if (!story || story.clips.length === 0) {
      return emit(stdout, stderr, parsed.flags.json, {
        ok: false,
        issues: [{ code: "tight_empty", message: "Tighten removed every clip." }],
      });
    }
    const editedIssues = checkProject(edited, { projectDir, facts });
    if (editedIssues.length > 0) return emit(stdout, stderr, parsed.flags.json, { ok: false, issues: editedIssues });
    const yaml = writeProject(edited);
    const lineCount = edited.tracks.find(isCaptionTrack)?.lines.length ?? 0;
    if (!parsed.flags.dryRun) await writeFile(file, yaml);
    return emit(stdout, stderr, parsed.flags.json, {
      ok: true,
      summary: `${parsed.flags.dryRun ? "dry run" : "wrote"} ${path.basename(file)}  ${story.clips.length} clips  ${lineCount} caption lines`,
      dryRun: parsed.flags.dryRun,
      clips: story.clips.length,
      captionLines: lineCount,
      yaml: parsed.flags.dryRun ? yaml : undefined,
    });
  }

  if (parsed.command === "check" || issues.length > 0) {
    return emit(stdout, stderr, parsed.flags.json, { ok: issues.length === 0, ...summary });
  }

  const outputPath = parsed.flags.out ?? `renders/${parsed.flags.profile}.mp4`;
  const output = resolveOutput(projectDir, outputPath);
  if ("issue" in output) {
    return emit(stdout, stderr, parsed.flags.json, { ok: false, issues: [output.issue] });
  }

  const hasAudio = Object.fromEntries(
    Object.entries(facts).map(([id, fact]) => [id, fact.hasAudio === true]),
  );
  const assPath = await writeCaptions(loaded.project, projectDir, parsed.flags.dryRun);
  const mask =
    facePolicy(loaded.project).blur.size > 0
      ? blurMaskLayout(loaded.project, faces, parsed.flags.profile)
      : undefined;
  const maskPath = mask ? "pipe:0" : undefined;
  let encoder: VideoEncoder = parsed.flags.profile === "final" ? await detectVideoEncoder() : "libx264";
  let plan = planRender({
    project: loaded.project,
    projectDir,
    hasAudio,
    profile: parsed.flags.profile,
    outputPath,
    videoEncoder: encoder,
    assPath,
    faces,
    maskPath,
  });

  if (parsed.flags.dryRun) {
    return emit(stdout, stderr, parsed.flags.json, {
      ok: true,
      dryRun: true,
      output: output.rel,
      durationMs: plan.durationMs,
      width: plan.width,
      height: plan.height,
      profile: parsed.flags.profile,
      encoder,
      args: plan.args,
    });
  }

  await mkdir(path.dirname(output.abs), { recursive: true });
  const log = parsed.flags.json ? undefined : stderr;
  const encode = (args: string[]) =>
    runFfmpeg(
      args,
      log,
      mask
        ? (stdin) =>
            streamBlurMask(mask, stdin, parsed.flags.json ? undefined : (done, total) => {
              stderr(`mask ${done}/${total}\n`);
            })
        : undefined,
    );
  try {
    await encode(plan.args);
  } catch (error) {
    if (encoder !== "h264_videotoolbox") {
      return emit(stdout, stderr, parsed.flags.json, { ok: false, issues: [renderIssue(error, assPath)] });
    }
    encoder = "libx264";
    plan = planRender({
      project: loaded.project,
      projectDir,
      hasAudio,
      profile: parsed.flags.profile,
      outputPath,
      videoEncoder: encoder,
      assPath,
      faces,
      maskPath,
    });
    stderr("VideoToolbox encode failed. Retrying with libx264.\n");
    try {
      await encode(plan.args);
    } catch (fallback) {
      return emit(stdout, stderr, parsed.flags.json, { ok: false, issues: [renderIssue(fallback, assPath)] });
    }
  }

  return emit(stdout, stderr, parsed.flags.json, {
    ok: true,
    output: output.rel,
    durationMs: plan.durationMs,
    width: plan.width,
    height: plan.height,
    profile: parsed.flags.profile,
    encoder,
  });
}

function renderIssue(error: unknown, assPath?: string): Issue {
  const message = errorText(error);
  if (assPath && message.includes("No such filter: 'ass'")) {
    return {
      code: "captions_unavailable",
      message:
        "This ffmpeg was built without libass, so karaoke cannot be burned in. The script is in .clip/captions.ass. Install an ffmpeg build with libass.",
    };
  }
  return { code: "render_failed", message };
}

async function writeCaptions(project: Project, projectDir: string, dryRun: boolean): Promise<string | undefined> {
  const captions = project.tracks.find(isCaptionTrack);
  if (!captions || captions.lines.length === 0) return undefined;
  const abs = resolveInside(projectDir, path.join(".clip", "captions.ass"));
  if (!abs) throw new Error("Cannot write captions inside the project.");
  if (!dryRun) {
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, renderAss(project));
  }
  return abs;
}

async function readFaceIndexes(
  project: Project,
  projectDir: string,
): Promise<{ faces: Record<string, FaceIndex>; issues: Issue[] }> {
  const story = project.tracks.find(isVideoTrack);
  const faces: Record<string, FaceIndex> = {};
  const issues: Issue[] = [];
  for (const clip of story?.clips ?? []) {
    if (faces[clip.asset]) continue;
    const indexPath = resolveInside(projectDir, faceIndexRel(clip.asset));
    if (!indexPath) continue;
    try {
      await access(indexPath);
    } catch {
      continue;
    }
    try {
      faces[clip.asset] = await readFaceFile(indexPath);
    } catch {
      issues.push({
        code: "face_index_invalid",
        assetId: clip.asset,
        message: `Face index for ${clip.asset} could not be read. Run clip index again.`,
      });
    }
  }
  return { faces, issues };
}

async function readIndexes(
  project: Project,
  projectDir: string,
): Promise<{ indexes: Record<string, WordIndex> } | { issues: Issue[] }> {
  const story = project.tracks.find(isVideoTrack);
  const indexes: Record<string, WordIndex> = {};
  const issues: Issue[] = [];
  for (const clip of story?.clips ?? []) {
    if (indexes[clip.asset]) continue;
    const indexPath = resolveInside(projectDir, wordIndexRel(clip.asset));
    if (!indexPath) {
      issues.push({ code: "index_missing", assetId: clip.asset, message: `No word index for ${clip.asset}. Run clip index.` });
      continue;
    }
    try {
      indexes[clip.asset] = wordIndexSchema.parse(JSON.parse(await readFile(indexPath, "utf8")));
    } catch {
      issues.push({ code: "index_missing", assetId: clip.asset, message: `No word index for ${clip.asset}. Run clip index.` });
    }
  }
  if (issues.length > 0) return { issues };
  return { indexes };
}

async function loadFacts(
  project: Project,
  projectDir: string,
): Promise<{ facts: Record<string, AssetFacts>; issues: Issue[] }> {
  const facts: Record<string, AssetFacts> = {};
  const issues: Issue[] = [];
  for (const [id, asset] of Object.entries(project.assets)) {
    const abs = resolveInside(projectDir, asset.src);
    if (!abs) {
      facts[id] = { exists: false };
      continue;
    }
    try {
      await access(abs);
    } catch {
      facts[id] = { exists: false };
      continue;
    }
    try {
      const probe = await probeMedia(abs);
      facts[id] = { exists: true, ...probe };
    } catch (error) {
      facts[id] = { exists: true, hasVideo: false };
      issues.push({
        code: "probe_failed",
        assetId: id,
        message: errorText(error),
      });
    }
  }
  return { facts, issues };
}

function emit(
  stdout: (chunk: string) => void,
  stderr: (chunk: string) => void,
  json: boolean,
  report: { ok: boolean; issues?: Issue[]; [key: string]: unknown },
): number {
  if (json) {
    stdout(`${JSON.stringify(report, null, 2)}\n`);
    return report.ok ? 0 : 1;
  }
  if (!report.ok) {
    if (typeof report.summary === "string" && report.summary.length > 0) stderr(`${report.summary}\n`);
    const issues = report.issues ?? [];
    stderr(`${issues.length} ${issues.length === 1 ? "issue" : "issues"}\n`);
    for (const issue of issues) stderr(`  ${issue.code}  ${issue.message}\n`);
    return 1;
  }
  const duration = typeof report.durationMs === "number" ? `${(report.durationMs / 1000).toFixed(1)}s` : "";
  const frame = `${report.width}×${report.height}`;
  if (typeof report.summary === "string") {
    stdout(`${report.summary}\n`);
    if (report.dryRun === true && typeof report.yaml === "string") stdout(report.yaml);
    return 0;
  }
  if (report.dryRun === true) {
    const args = Array.isArray(report.args) ? report.args.map(String) : [];
    stdout(`dry run  ${duration}  ${frame}\nffmpeg ${shellJoin(args)}\n`);
  } else if (typeof report.output === "string") {
    stdout(`wrote ${report.output}  ${duration}  ${frame}\n`);
  } else {
    stdout(`ok  ${duration}  ${report.clipCount} clips  ${frame}\n`);
  }
  return 0;
}

function parseArgv(argv: string[]): CommandParse {
  if (argv.includes("--help") || argv.includes("-h")) return { help: true };
  if (argv.length === 0) return { error: "Missing command.\n" };
  const [command, ...rest] = argv;
  if (command !== "check" && command !== "render" && command !== "index" && command !== "captions" && command !== "tighten" && command !== "preview") {
    return { error: `Unknown command ${command}.\n` };
  }

  const flags: Flags = { json: false, dryRun: false, force: false, profile: "preview" };
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index] ?? "";
    if (arg === "--json") flags.json = true;
    else if (arg === "--dry-run") flags.dryRun = true;
    else if (arg === "--force") flags.force = true;
    else if (arg === "--model") {
      const value = rest[(index += 1)];
      if (!value) return { error: "--model expects a path.\n" };
      flags.model = value;
    } else if (arg === "--min-silence-ms") {
      const value = Number(rest[(index += 1)]);
      if (!Number.isInteger(value) || value < 0) return { error: "--min-silence-ms expects a whole number of milliseconds.\n" };
      flags.minSilenceMs = value;
    } else if (arg === "--profile") {
      const value = rest[(index += 1)];
      if (value !== "preview" && value !== "final") return { error: "--profile expects preview or final.\n" };
      flags.profile = value;
    } else if (arg === "--out") {
      const value = rest[(index += 1)];
      if (!value) return { error: "--out expects a path.\n" };
      flags.out = value;
    } else if (arg.startsWith("-")) {
      return { error: `Unknown flag ${arg}.\n` };
    } else if (!flags.file) {
      flags.file = arg;
    } else {
      return { error: `Unexpected argument ${arg}.\n` };
    }
  }
  return { command, flags };
}

function shellJoin(args: string[]): string {
  return args
    .map((arg) => (/[^A-Za-z0-9_./:=+-]/.test(arg) ? `'${arg.replaceAll("'", `'\\''`)}'` : arg))
    .join(" ");
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
