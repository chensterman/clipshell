import { mkdir, open, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  faceDetectionSchema,
  faceIndexSchema,
  linkDetections,
  maskLayout,
  outputSize,
  paintMask,
  type FaceIndex,
  type FaceTrack,
  type RenderProfile,
} from "@clipshell/compile";
import type { Project } from "@clipshell/schema";
import { runCapture } from "./media.ts";

const SAMPLE_MS = 200;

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
  const binary = await detectorBinary();
  const detected = await runCapture(binary, [input.source, String(SAMPLE_MS)]);
  const raw = faceDetectionSchema.parse(JSON.parse(detected.stdout));
  const linked = linkDetections(raw.frames);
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
    tracks,
  };
}

export async function writeBlurMask(
  project: Project,
  projectDir: string,
  faces: Record<string, FaceIndex>,
  profile: RenderProfile,
  dryRun: boolean,
): Promise<string | undefined> {
  const output = outputSize(project, profile);
  const layout = maskLayout({ project, faces, output });
  if (layout.frames.length === 0) return undefined;
  const rel = path.join(".clip", "work", "blur-mask.raw");
  const abs = path.resolve(projectDir, rel);
  if (!dryRun) {
    await mkdir(path.dirname(abs), { recursive: true });
    const handle = await open(abs, "w");
    try {
      let last = paintMask(layout.width, layout.height, []);
      for (const frame of layout.frames) {
        last = paintMask(layout.width, layout.height, frame);
        await handle.write(last);
      }
      await handle.write(last);
      await handle.write(last);
    } finally {
      await handle.close();
    }
  }
  return abs;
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

async function detectorBinary(): Promise<string> {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  const source = path.join(root, "vision", "detect_faces.swift");
  const binary = path.join(root, "vision", "detect_faces");
  let fresh = false;
  try {
    const [sourceStat, binaryStat] = await Promise.all([stat(source), stat(binary)]);
    fresh = binaryStat.mtimeMs >= sourceStat.mtimeMs;
  } catch {
    fresh = false;
  }
  if (!fresh) {
    try {
      await runCapture("swiftc", ["-o", binary, source]);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("not on PATH")) {
        throw new Error("swiftc is not on PATH, so faces cannot be indexed.");
      }
      throw new Error(`Could not compile the face detector.\n${message}`);
    }
  }
  return binary;
}

export async function readFaceFile(file: string): Promise<FaceIndex> {
  return faceIndexSchema.parse(JSON.parse(await readFile(file, "utf8")));
}

function safeId(id: string): string {
  return id.replaceAll(/[^A-Za-z0-9_-]/g, "_");
}
