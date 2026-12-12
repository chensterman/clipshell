import path from "node:path";
import { isVideoTrack, timelineDurationMs, type Project } from "@clipshell/schema";
import { resolveInside } from "./paths.ts";

export type RenderProfile = "preview" | "final";
export type VideoEncoder = "libx264" | "h264_videotoolbox";

export type PlanInput = {
  project: Project;
  projectDir: string;
  hasAudio: Record<string, boolean>;
  profile: RenderProfile;
  outputPath: string;
  videoEncoder: VideoEncoder;
  assPath?: string;
};

export type RenderPlan = {
  args: string[];
  durationMs: number;
  width: number;
  height: number;
  outputPath: string;
};

function even(value: number): number {
  return value - (value % 2);
}

export function outputSize(project: Project, profile: RenderProfile): { width: number; height: number } {
  const [width, height] = project.size;
  if (profile === "final") return { width: even(width), height: even(height) };
  return { width: even(Math.max(2, Math.floor(width / 2))), height: even(Math.max(2, Math.floor(height / 2))) };
}

function seconds(ms: number): string {
  return (ms / 1000).toFixed(3);
}

function escapeFilterPath(file: string): string {
  return file
    .replaceAll("\\", "\\\\")
    .replaceAll(":", "\\:")
    .replaceAll("'", "\\'")
    .replaceAll(",", "\\,")
    .replaceAll("[", "\\[")
    .replaceAll("]", "\\]");
}

/**
 * Lower a one-track timeline to an ffmpeg argv.
 * Landscape sources are center-cropped to the reel size. Face-follow crop comes later.
 */
export function planRender(input: PlanInput): RenderPlan {
  const outputAbs = resolveInside(input.projectDir, input.outputPath);
  if (!outputAbs) {
    throw new Error(`Output escapes the project: ${input.outputPath}`);
  }

  const track = input.project.tracks.find(isVideoTrack);
  if (!track) throw new Error("Project has no video track.");

  const inputOrder: string[] = [];
  const inputIndex = new Map<string, number>();
  for (const clip of track.clips) {
    if (!inputIndex.has(clip.asset)) {
      inputIndex.set(clip.asset, inputOrder.length);
      inputOrder.push(clip.asset);
    }
  }

  const useCount = new Map<string, number>();
  for (const clip of track.clips) {
    useCount.set(clip.asset, (useCount.get(clip.asset) ?? 0) + 1);
  }

  const anyAudio = track.clips.some((clip) => input.hasAudio[clip.asset]);
  const { width, height } = outputSize(input.project, input.profile);
  const filters: string[] = [];
  const cursor = new Map<string, number>();

  for (const assetId of inputOrder) {
    const index = inputIndex.get(assetId) ?? 0;
    const count = useCount.get(assetId) ?? 1;
    cursor.set(assetId, 0);
    if (count <= 1) continue;
    const videoOuts = Array.from({ length: count }, (_, slot) => `[i${index}v${slot}]`).join("");
    filters.push(`[${index}:v]split=${count}${videoOuts}`);
    if (input.hasAudio[assetId]) {
      const audioOuts = Array.from({ length: count }, (_, slot) => `[i${index}a${slot}]`).join("");
      filters.push(`[${index}:a]asplit=${count}${audioOuts}`);
    }
  }

  const concatPads: string[] = [];
  for (const [clipIndex, clip] of track.clips.entries()) {
    const index = inputIndex.get(clip.asset) ?? 0;
    const count = useCount.get(clip.asset) ?? 1;
    const slot = cursor.get(clip.asset) ?? 0;
    cursor.set(clip.asset, slot + 1);
    const videoSrc = count > 1 ? `[i${index}v${slot}]` : `[${index}:v]`;
    const videoChain = [
      `${videoSrc}trim=start=${seconds(clip.srcInMs)}:end=${seconds(clip.srcOutMs)}`,
      "setpts=PTS-STARTPTS",
      `fps=${input.project.fps}`,
      `scale=${width}:${height}:force_original_aspect_ratio=increase`,
      `crop=${width}:${height}`,
      "setsar=1",
      "format=yuv420p",
    ];
    if (clip.gapBeforeMs > 0) {
      videoChain.push(`tpad=start_mode=add:start_duration=${seconds(clip.gapBeforeMs)}:color=black`);
    }
    filters.push(`${videoChain.join(",")}[v${clipIndex}]`);

    if (anyAudio) {
      if (input.hasAudio[clip.asset]) {
        const audioSrc = count > 1 ? `[i${index}a${slot}]` : `[${index}:a]`;
        const audioChain = [
          `${audioSrc}atrim=start=${seconds(clip.srcInMs)}:end=${seconds(clip.srcOutMs)}`,
          "asetpts=PTS-STARTPTS",
          "aresample=48000",
          "aformat=sample_fmts=fltp:channel_layouts=stereo",
        ];
        if (clip.gapBeforeMs > 0) audioChain.push(`adelay=${clip.gapBeforeMs}:all=1`);
        filters.push(`${audioChain.join(",")}[a${clipIndex}]`);
      } else {
        const duration = clip.gapBeforeMs + (clip.srcOutMs - clip.srcInMs);
        filters.push(
          `anullsrc=channel_layout=stereo:sample_rate=48000,atrim=duration=${seconds(duration)},asetpts=PTS-STARTPTS[a${clipIndex}]`,
        );
      }
      concatPads.push(`[v${clipIndex}]`, `[a${clipIndex}]`);
    } else {
      concatPads.push(`[v${clipIndex}]`);
    }
  }

  const clipCount = track.clips.length;
  if (anyAudio) {
    filters.push(`${concatPads.join("")}concat=n=${clipCount}:v=1:a=1[v][a]`);
  } else {
    filters.push(`${concatPads.join("")}concat=n=${clipCount}:v=1:a=0[v]`);
  }
  const videoLabel = input.assPath ? "[vc]" : "[v]";
  if (input.assPath) filters.push(`[v]ass=filename='${escapeFilterPath(input.assPath)}'[vc]`);

  const args = ["-y", "-hide_banner"];
  for (const assetId of inputOrder) {
    const src = input.project.assets[assetId]?.src;
    if (!src) throw new Error(`Missing asset ${assetId}`);
    const abs = resolveInside(input.projectDir, src);
    if (!abs) throw new Error(`Asset escapes the project: ${assetId}`);
    args.push("-i", abs);
  }
  args.push("-filter_complex", filters.join(";"), "-map", videoLabel);
  if (anyAudio) args.push("-map", "[a]");
  args.push("-r", String(input.project.fps));

  if (input.videoEncoder === "h264_videotoolbox") {
    args.push("-c:v", "h264_videotoolbox", "-b:v", input.profile === "preview" ? "2M" : "8M");
  } else if (input.profile === "preview") {
    args.push("-c:v", "libx264", "-preset", "veryfast", "-crf", "28");
  } else {
    args.push("-c:v", "libx264", "-preset", "medium", "-crf", "18");
  }
  if (anyAudio) args.push("-c:a", "aac", "-b:a", "160k");
  args.push("-pix_fmt", "yuv420p", "-movflags", "+faststart", outputAbs);

  return {
    args,
    durationMs: timelineDurationMs(input.project),
    width,
    height,
    outputPath: path.relative(input.projectDir, outputAbs),
  };
}
