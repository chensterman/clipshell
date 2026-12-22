import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  faceDetectionSchema,
  faceIndexSchema,
  linkDetections,
  maskLayout,
  outputSize,
  paintBlurFrame,
  type FaceIndex,
  type FaceTrack,
  type MaskShape,
  type RenderProfile,
} from "@clipshell/compile";
import type { Project } from "@clipshell/schema";
import { runCapture } from "./media.ts";

const SAMPLE_MS = 100;
const DETECTOR_VERSION = 9;
const MIN_TRACK_SAMPLES = 5;
const FACE_MODELS = [
  {
    name: "scrfd_10g_kps.onnx",
    url: "https://github.com/yakhyo/uniface/releases/download/weights/scrfd_10g_kps.onnx",
    sha256: "5838f7fe053675b1c7a08b633df49e7af5495cee0493c7dcf6697200b85b5b91",
  },
  {
    name: "face_landmarker.task",
    url: "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task",
    sha256: "64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff",
  },
] as const;

export function faceIndexRel(assetId: string): string {
  return path.join(".clip", "index", `${safeId(assetId)}.faces.json`);
}

export async function buildFaceIndex(input: {
  id: string;
  source: string;
  projectDir: string;
  mtimeMs: number;
  size: number;
}): Promise<FaceIndex> {
  const python = await detectorPython();
  await ensureFaceModels();
  const script = path.join(repoRoot(), "vision", "detect_faces.py");
  const detected = await runCapture(python, [script, input.source, String(SAMPLE_MS)], { stderr: "inherit" });
  const raw = faceDetectionSchema.parse(JSON.parse(detected.stdout));
  const linked = linkDetections(raw.frames).filter((track) => track.samples.length >= MIN_TRACK_SAMPLES);
  await rm(path.join(input.projectDir, ".clip", "faces", safeId(input.id)), { recursive: true, force: true });
  const tracks: FaceTrack[] = [];
  for (const track of linked) {
    const still = await writeStill(input, raw.width, raw.height, track);
    tracks.push(still ? { ...track, still } : track);
  }
  return {
    assetId: input.id,
    width: raw.width,
    height: raw.height,
    durationMs: raw.durationMs,
    sourceMtimeMs: input.mtimeMs,
    sourceSize: input.size,
    detector: DETECTOR_VERSION,
    tracks,
  };
}

export function blurMaskLayout(
  project: Project,
  faces: Record<string, FaceIndex>,
  profile: RenderProfile,
): { width: number; height: number; frames: MaskShape[][]; dilate: number; feather: number } | undefined {
  const output = outputSize(project, profile);
  const layout = maskLayout({ project, faces, output });
  if (layout.frames.length === 0) return undefined;
  return {
    width: layout.width,
    height: layout.height,
    frames: layout.frames,
    dilate: Math.max(3, Math.round(layout.height / 140)),
    feather: Math.max(4, Math.round(layout.height / 90)),
  };
}

export async function streamBlurMask(
  layout: { width: number; height: number; frames: MaskShape[][]; dilate: number; feather: number },
  stdin: NodeJS.WritableStream,
  onProgress?: (done: number, total: number) => void,
): Promise<void> {
  const python = await maskPython().catch(() => undefined);
  if (python) {
    await streamBlurMaskCv(python, layout, stdin, onProgress);
    return;
  }
  await streamBlurMaskJs(layout, stdin, onProgress);
}

async function streamBlurMaskCv(
  python: string,
  layout: { width: number; height: number; frames: MaskShape[][]; dilate: number; feather: number },
  stdin: NodeJS.WritableStream,
  onProgress?: (done: number, total: number) => void,
): Promise<void> {
  const script = path.join(repoRoot(), "vision", "paint_mask.py");
  const child = spawn(python, [script], { stdio: ["pipe", "pipe", "pipe"] });
  if (!child.stdin || !child.stdout || !child.stderr) {
    child.kill("SIGKILL");
    throw new Error("The mask painter did not open its pipes.");
  }
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    const match = /mask (\d+)\/(\d+)/.exec(chunk);
    if (match && onProgress) onProgress(Number(match[1]), Number(match[2]));
  });
  const painted = new Promise<void>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`mask painter exited ${code}`));
    });
  });
  child.stdout.on("data", (chunk: Buffer) => {
    if (!stdin.write(chunk)) child.stdout.pause();
  });
  stdin.on("drain", () => child.stdout.resume());
  const ended = new Promise<void>((resolve, reject) => {
    child.stdout.on("end", resolve);
    child.stdout.on("error", reject);
  });
  await writeFrame(child.stdin, Buffer.from(`${JSON.stringify({
    width: layout.width,
    height: layout.height,
    dilate: layout.dilate,
    feather: layout.feather,
    frames: layout.frames.length,
  })}\n`));
  for (const shapes of layout.frames) {
    await writeFrame(child.stdin, Buffer.from(`${JSON.stringify(shapes)}\n`));
  }
  child.stdin.end();
  await Promise.all([painted, ended]);
}

async function streamBlurMaskJs(
  layout: { width: number; height: number; frames: MaskShape[][]; dilate: number; feather: number },
  stdin: NodeJS.WritableStream,
  onProgress?: (done: number, total: number) => void,
): Promise<void> {
  const frame = Buffer.alloc(layout.width * layout.height);
  const total = layout.frames.length;
  for (let index = 0; index < total; index += 1) {
    paintBlurFrame(layout.width, layout.height, layout.frames[index] ?? [], layout.dilate, layout.feather, frame);
    await writeFrame(stdin, frame);
    if (onProgress && (index === 0 || (index + 1) % 50 === 0 || index + 1 === total)) {
      onProgress(index + 1, total);
    }
  }
}

function writeFrame(stdin: NodeJS.WritableStream, frame: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => {
      stdin.off("error", onError);
      reject(error);
    };
    stdin.once("error", onError);
    if (stdin.write(frame)) {
      stdin.off("error", onError);
      resolve();
      return;
    }
    stdin.once("drain", () => {
      stdin.off("error", onError);
      resolve();
    });
  });
}

async function writeStill(
  input: { id: string; source: string; projectDir: string },
  width: number,
  height: number,
  track: FaceTrack,
): Promise<string | undefined> {
  const sample = track.samples.reduce((best, item) => (item.w * item.h > best.w * best.h ? item : best));
  const crop = clampCrop(sample, width, height);
  const rel = path.join(".clip", "faces", safeId(input.id), `${track.id}.jpg`);
  const abs = path.resolve(input.projectDir, rel);
  await mkdir(path.dirname(abs), { recursive: true });
  try {
    await runCapture("ffmpeg", [
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-ss",
      (sample.t / 1000).toFixed(3),
      "-i",
      input.source,
      "-frames:v",
      "1",
      "-vf",
      `crop=${crop.w}:${crop.h}:${crop.x}:${crop.y}`,
      abs,
    ]);
  } catch {
    return undefined;
  }
  return rel;
}

function clampCrop(sample: FaceTrack["samples"][number], width: number, height: number): { x: number; y: number; w: number; h: number } {
  let w = Math.max(2, sample.w - (sample.w % 2));
  let h = Math.max(2, sample.h - (sample.h % 2));
  w = Math.min(w, width - (width % 2));
  h = Math.min(h, height - (height % 2));
  const x = Math.min(Math.max(0, sample.x - (sample.x % 2)), Math.max(0, width - w));
  const y = Math.min(Math.max(0, sample.y - (sample.y % 2)), Math.max(0, height - h));
  return { x, y, w, h };
}

function repoRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
}

async function ensureFaceModels(): Promise<void> {
  const dir = path.join(repoRoot(), "vision", "models");
  await mkdir(dir, { recursive: true });
  for (const model of FACE_MODELS) {
    const dest = path.join(dir, model.name);
    if (await fileSha256(dest) === model.sha256) continue;
    const response = await fetch(model.url);
    if (!response.ok) {
      throw new Error(`Could not download ${model.name} from ${model.url}.`);
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    const digest = createHash("sha256").update(bytes).digest("hex");
    if (digest !== model.sha256) {
      throw new Error(`${model.name} downloaded with the wrong checksum.`);
    }
    const partial = `${dest}.part`;
    await writeFile(partial, bytes);
    await rename(partial, dest);
  }
}

async function fileSha256(file: string): Promise<string | undefined> {
  try {
    return createHash("sha256").update(await readFile(file)).digest("hex");
  } catch {
    return undefined;
  }
}

async function maskPython(): Promise<string> {
  const python = await detectorPython();
  await runCapture(python, ["-c", "import cv2, numpy"]);
  return python;
}

async function detectorPython(): Promise<string> {
  const root = repoRoot();
  const venvPython = path.join(root, "vision", ".venv", "bin", "python3");
  try {
    await access(venvPython);
    await runCapture(venvPython, ["-c", "import cv2, mediapipe, numpy, onnxruntime"]);
    return venvPython;
  } catch {
    // Create or repair the detector environment before the first face index.
  }
  try {
    await runCapture("python3", ["-m", "venv", path.join(root, "vision", ".venv")]);
    await runCapture(venvPython, ["-m", "pip", "install", "-r", path.join(root, "vision", "requirements.txt")]);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("not on PATH")) {
      throw new Error("python3 is not on PATH, so faces cannot be indexed.");
    }
    throw new Error(`Could not install the face detector.\n${message}`);
  }
  return venvPython;
}

export async function readFaceFile(file: string): Promise<FaceIndex> {
  return faceIndexSchema.parse(JSON.parse(await readFile(file, "utf8")));
}

function safeId(id: string): string {
  return id.replaceAll(/[^A-Za-z0-9_-]/g, "_");
}
