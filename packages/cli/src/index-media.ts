import { access, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { faceIndexSchema, resolveInside, silencesFromFfmpegLog, wordIndexSchema, wordsFromWhisperJson, type FaceIndex, type WordIndex } from "@clipshell/compile";
import type { Issue, Project } from "@clipshell/schema";
import { buildFaceIndex, faceIndexRel } from "./faces-media.ts";
import { probeMedia, runCapture } from "./media.ts";

export async function indexProject(
  project: Project,
  projectDir: string,
  options: { model?: string; force?: boolean },
): Promise<{ words: WordIndex[]; faces: FaceIndex[]; issues: Issue[] }> {
  const words: WordIndex[] = [];
  const faces: FaceIndex[] = [];
  const issues: Issue[] = [];
  for (const [id, asset] of Object.entries(project.assets)) {
    const abs = resolveInside(projectDir, asset.src);
    if (!abs) {
      issues.push({ code: "asset_escapes_project", assetId: id, message: `${id} src must stay inside the project.` });
      continue;
    }
    let fileStat;
    try {
      fileStat = await stat(abs);
    } catch {
      issues.push({ code: "asset_missing", assetId: id, message: `Missing media file ${asset.src}.` });
      continue;
    }
    const indexPath = resolveInside(projectDir, wordIndexRel(id));
    const facesPath = resolveInside(projectDir, faceIndexRel(id));
    if (!indexPath || !facesPath) {
      issues.push({ code: "output_escapes_project", assetId: id, message: "Cannot write the index inside the project." });
      continue;
    }
    let probed;
    try {
      probed = await probeMedia(abs);
    } catch (error) {
      issues.push({
        code: "probe_failed",
        assetId: id,
        message: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    if (!probed.hasVideo) {
      if (!probed.hasAudio) {
        issues.push({
          code: "asset_no_media",
          assetId: id,
          message: `${id} has no video or audio stream.`,
        });
      }
      continue;
    }
    if (!options.force) {
      const cached = await readCached(indexPath, fileStat.mtimeMs, fileStat.size);
      if (cached) words.push(cached);
    }
    if (options.force || words.at(-1)?.assetId !== id) {
      try {
        words.push(
          await transcribeAsset({
            id,
            source: abs,
            indexPath,
            projectDir,
            mtimeMs: Math.round(fileStat.mtimeMs),
            size: fileStat.size,
            model: options.model,
          }),
        );
      } catch (error) {
        issues.push({
          code: "index_failed",
          assetId: id,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }

    if (!options.force) {
      const cachedFaces = await readCachedFaces(facesPath, fileStat.mtimeMs, fileStat.size);
      if (cachedFaces) {
        faces.push(cachedFaces);
        continue;
      }
    }
    try {
      const probed = await probeMedia(abs);
      if (!probed.hasVideo || probed.width == null || probed.height == null) {
        throw new Error(`${id} has no video stream to scan for faces.`);
      }
      const indexed = await buildFaceIndex({
        id,
        source: abs,
        projectDir,
        mtimeMs: Math.round(fileStat.mtimeMs),
        size: fileStat.size,
      });
      await writeFaceFile(facesPath, indexed);
      faces.push(indexed);
    } catch (error) {
      issues.push({
        code: "face_index_failed",
        assetId: id,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { words, faces, issues };
}

async function transcribeAsset(input: {
  id: string;
  source: string;
  indexPath: string;
  projectDir: string;
  mtimeMs: number;
  size: number;
  model?: string;
}): Promise<WordIndex> {
  const work = resolveInside(input.projectDir, path.join(".clip", "work", safeId(input.id)));
  if (!work) throw new Error("Cannot write index files inside the project.");
  await mkdir(path.dirname(input.indexPath), { recursive: true });
  await mkdir(path.dirname(work), { recursive: true });
  const model = await resolveModel(input.model);
  const wav = `${work}.wav`;
  await runCapture("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-i", input.source, "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", wav]);
  const silenceLog = await runCapture("ffmpeg", [
    "-hide_banner",
    "-i",
    wav,
    "-af",
    "silencedetect=noise=-35dB:d=0.25",
    "-f",
    "null",
    "-",
  ]);
  const whisperBase = work;
  await runCapture("whisper-cli", ["-m", model, "-f", wav, "-oj", "-of", whisperBase]);
  const raw = JSON.parse(await readFile(`${whisperBase}.json`, "utf8")) as unknown;
  const durationMs = await wavDuration(wav);
  const index: WordIndex = {
    assetId: input.id,
    durationMs,
    sourceMtimeMs: input.mtimeMs,
    sourceSize: input.size,
    words: wordsFromWhisperJson(raw),
    silences: silencesFromFfmpegLog(silenceLog.stderr, durationMs),
  };
  await writeFile(input.indexPath, `${JSON.stringify(index, null, 2)}\n`);
  return index;
}

async function wavDuration(wav: string): Promise<number> {
  const { stdout } = await runCapture("ffprobe", [
    "-v",
    "error",
    "-show_entries",
    "format=duration",
    "-of",
    "csv=p=0",
    wav,
  ]);
  const seconds = Number(stdout.trim());
  if (!Number.isFinite(seconds)) throw new Error(`No duration for ${wav}`);
  return Math.round(seconds * 1000);
}

async function readCachedFaces(indexPath: string, mtimeMs: number, size: number): Promise<FaceIndex | undefined> {
  try {
    const parsed = faceIndexSchema.parse(JSON.parse(await readFile(indexPath, "utf8")));
    if (parsed.sourceMtimeMs !== Math.round(mtimeMs) || parsed.sourceSize !== size) return undefined;
    const samples = parsed.tracks.flatMap((track) => track.samples);
    if (samples.length > 0 && samples.every((sample) => !sample.contour)) return undefined;
    if (parsed.detector !== 9) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

async function writeFaceFile(indexPath: string, index: FaceIndex): Promise<void> {
  await mkdir(path.dirname(indexPath), { recursive: true });
  await writeFile(indexPath, `${JSON.stringify(index, null, 2)}\n`);
}

async function readCached(indexPath: string, mtimeMs: number, size: number): Promise<WordIndex | undefined> {
  try {
    const parsed = wordIndexSchema.parse(JSON.parse(await readFile(indexPath, "utf8")));
    if (parsed.sourceMtimeMs === Math.round(mtimeMs) && parsed.sourceSize === size) return parsed;
  } catch {
    return undefined;
  }
  return undefined;
}

async function resolveModel(explicit?: string): Promise<string> {
  if (explicit) return existingModel(explicit, `Whisper model not found: ${explicit}`);
  if (process.env.CLIP_WHISPER_MODEL) {
    return existingModel(process.env.CLIP_WHISPER_MODEL, `Whisper model not found: ${process.env.CLIP_WHISPER_MODEL}`);
  }
  const candidates = [
    path.join(os.homedir(), ".clipshell", "models", "ggml-small.en.bin"),
    path.join(os.homedir(), ".clipshell", "models", "ggml-base.en.bin"),
  ];
  for (const candidate of candidates) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      // Try the next location.
    }
  }
  throw new Error("No GGML model found. Pass --model, or place ggml-small.en.bin in ~/.clipshell/models.");
}

async function existingModel(file: string, message: string): Promise<string> {
  try {
    await access(file);
    return file;
  } catch {
    throw new Error(message);
  }
}

export function wordIndexRel(assetId: string): string {
  return path.join(".clip", "index", `${safeId(assetId)}.words.json`);
}

function safeId(id: string): string {
  return id.replaceAll(/[^A-Za-z0-9_-]/g, "_");
}
