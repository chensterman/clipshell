import path from "node:path";
import { clipContentMs, isAudioTrack, isVideoTrack, timelineDurationMs, type Clip, type Project } from "@clipshell/schema";
import { blurRadius, facePolicy, followPlan, parseFaceRef, type FaceIndex, type FollowPlan } from "./faces.ts";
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
  faces?: Record<string, FaceIndex>;
  maskPath?: string;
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
 * Without a follow track the frame is center-cropped. A follow track pans a window of the project size.
 * Blur masks are a second input, composited after the cuts and under captions.
 */
export function planRender(input: PlanInput): RenderPlan {
  const outputAbs = resolveInside(input.projectDir, input.outputPath);
  if (!outputAbs) {
    throw new Error(`Output escapes the project: ${input.outputPath}`);
  }

  const track = input.project.tracks.find(isVideoTrack);
  if (!track) throw new Error("Project has no video track.");

  const audioTrack = input.project.tracks.find(isAudioTrack);
  const inputOrder: string[] = [];
  const inputIndex = new Map<string, number>();
  const remember = (assetId: string) => {
    if (inputIndex.has(assetId)) return;
    inputIndex.set(assetId, inputOrder.length);
    inputOrder.push(assetId);
  };
  for (const clip of track.clips) remember(clip.asset);
  for (const clip of audioTrack?.clips ?? []) remember(clip.asset);

  const videoUses = new Map<string, number>();
  const audioUses = new Map<string, number>();
  for (const clip of track.clips) {
    videoUses.set(clip.asset, (videoUses.get(clip.asset) ?? 0) + 1);
    if (input.hasAudio[clip.asset]) audioUses.set(clip.asset, (audioUses.get(clip.asset) ?? 0) + 1);
  }
  for (const clip of audioTrack?.clips ?? []) {
    audioUses.set(clip.asset, (audioUses.get(clip.asset) ?? 0) + 1);
  }

  const anyAudio = track.clips.some((clip) => input.hasAudio[clip.asset]) || (audioTrack?.clips.length ?? 0) > 0;
  const { width, height } = outputSize(input.project, input.profile);
  const filters: string[] = [];
  const videoCursor = new Map<string, number>();
  const audioCursor = new Map<string, number>();

  for (const assetId of inputOrder) {
    const index = inputIndex.get(assetId) ?? 0;
    videoCursor.set(assetId, 0);
    audioCursor.set(assetId, 0);
    const videos = videoUses.get(assetId) ?? 0;
    const audios = audioUses.get(assetId) ?? 0;
    if (videos > 1) {
      const videoOuts = Array.from({ length: videos }, (_, slot) => `[i${index}v${slot}]`).join("");
      filters.push(`[${index}:v]split=${videos}${videoOuts}`);
    }
    if (audios > 1) {
      const audioOuts = Array.from({ length: audios }, (_, slot) => `[i${index}a${slot}]`).join("");
      filters.push(`[${index}:a]asplit=${audios}${audioOuts}`);
    }
  }

  const concatPads: string[] = [];
  for (const [clipIndex, clip] of track.clips.entries()) {
    const index = inputIndex.get(clip.asset) ?? 0;
    const videoSlot = videoCursor.get(clip.asset) ?? 0;
    videoCursor.set(clip.asset, videoSlot + 1);
    const videoSrc = (videoUses.get(clip.asset) ?? 0) > 1 ? `[i${index}v${videoSlot}]` : `[${index}:v]`;
    const follow = followFor(clip, input.faces, { width, height });
    const videoChain = [
      `${videoSrc}trim=start=${seconds(clip.srcInMs)}:end=${seconds(clip.srcOutMs)}`,
      "setpts=PTS-STARTPTS",
      `fps=${input.project.fps}`,
      ...(follow
        ? [
            `crop=${follow.w}:${follow.h}:x='${escapeFilterPath(follow.xExpr)}':y='${escapeFilterPath(follow.yExpr)}'`,
            `scale=${width}:${height}`,
          ]
        : [`scale=${width}:${height}:force_original_aspect_ratio=increase`, `crop=${width}:${height}`]),
      "setsar=1",
      "format=yuv420p",
    ];
    if (clip.speed !== 1) videoChain.push(`setpts=PTS/${clip.speed}`);
    if (clip.gapBeforeMs > 0) {
      videoChain.push(`tpad=start_mode=add:start_duration=${seconds(clip.gapBeforeMs)}:color=black`);
    }
    filters.push(`${videoChain.join(",")}[v${clipIndex}]`);

    if (anyAudio) {
      if (input.hasAudio[clip.asset]) {
        const audioSlot = audioCursor.get(clip.asset) ?? 0;
        audioCursor.set(clip.asset, audioSlot + 1);
        const audioSrc = (audioUses.get(clip.asset) ?? 0) > 1 ? `[i${index}a${audioSlot}]` : `[${index}:a]`;
        const audioChain = [
          `${audioSrc}atrim=start=${seconds(clip.srcInMs)}:end=${seconds(clip.srcOutMs)}`,
          "asetpts=PTS-STARTPTS",
          ...pace(clip),
          "aresample=48000",
          "aformat=sample_fmts=fltp:channel_layouts=stereo",
        ];
        if (clip.gapBeforeMs > 0) audioChain.push(`adelay=${clip.gapBeforeMs}:all=1`);
        filters.push(`${audioChain.join(",")}[a${clipIndex}]`);
      } else {
        const duration = clip.gapBeforeMs + clipContentMs(clip);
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
  let audioLabel = "[a]";
  const beds = audioTrack?.clips ?? [];
  if (beds.length > 0) {
    let cursor = 0;
    beds.forEach((clip, bedIndex) => {
      cursor += clip.gapBeforeMs;
      const start = cursor;
      cursor += clipContentMs(clip);
      const index = inputIndex.get(clip.asset) ?? 0;
      const audioSlot = audioCursor.get(clip.asset) ?? 0;
      audioCursor.set(clip.asset, audioSlot + 1);
      const audioSrc = (audioUses.get(clip.asset) ?? 0) > 1 ? `[i${index}a${audioSlot}]` : `[${index}:a]`;
      const chain = [
        `${audioSrc}atrim=start=${seconds(clip.srcInMs)}:end=${seconds(clip.srcOutMs)}`,
        "asetpts=PTS-STARTPTS",
        ...pace(clip),
        "aresample=48000",
        "aformat=sample_fmts=fltp:channel_layouts=stereo",
      ];
      if (start > 0) chain.push(`adelay=${start}:all=1`);
      filters.push(`${chain.join(",")}[bed${bedIndex}]`);
    });
    const mix = ["[a]", ...beds.map((_, index) => `[bed${index}]`)].join("");
    filters.push(`${mix}amix=inputs=${beds.length + 1}:duration=first:normalize=0[amix]`);
    audioLabel = "[amix]";
  }
  let videoLabel = "[v]";
  if (input.maskPath) {
    const radius = blurRadius(facePolicy(input.project).strength, height, input.project.size[1]);
    const maskIndex = inputOrder.length;
    filters.push(
      `[v]split[vbase][vsoft]`,
      `[vsoft]boxblur=lr=${radius}:lp=2:cr=${radius}:cp=2[vblur]`,
      `[${maskIndex}:v]format=gray[vmask]`,
      `[vblur][vmask]alphamerge[vfg]`,
      `[vbase][vfg]overlay=format=auto[vb]`,
    );
    videoLabel = "[vb]";
  }
  if (input.assPath) {
    filters.push(`${videoLabel}ass=filename='${escapeFilterPath(input.assPath)}'[vc]`);
    videoLabel = "[vc]";
  }

  const args = ["-y", "-hide_banner"];
  for (const assetId of inputOrder) {
    const src = input.project.assets[assetId]?.src;
    if (!src) throw new Error(`Missing asset ${assetId}`);
    const abs = resolveInside(input.projectDir, src);
    if (!abs) throw new Error(`Asset escapes the project: ${assetId}`);
    args.push("-i", abs);
  }
  if (input.maskPath) {
    args.push(
      "-f",
      "rawvideo",
      "-pix_fmt",
      "gray",
      "-s",
      `${width}x${height}`,
      "-r",
      String(input.project.fps),
      "-i",
      input.maskPath,
    );
  }
  args.push("-filter_complex", filters.join(";"), "-map", videoLabel);
  if (anyAudio) args.push("-map", audioLabel);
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

function pace(clip: Clip): string[] {
  const filters: string[] = [];
  if (clip.speed !== 1) filters.push(`atempo=${clip.speed}`);
  if (clip.gain !== 1) filters.push(`volume=${clip.gain}`);
  return filters;
}

function followFor(clip: Clip, faces: Record<string, FaceIndex> | undefined, output: { width: number; height: number }): FollowPlan | undefined {
  if (!clip.reframe) return undefined;
  const index = faces?.[clip.asset];
  if (!index) throw new Error(`No face index for ${clip.asset}.`);
  const id = parseFaceRef(clip.reframe.follow);
  const track = index.tracks.find((item) => item.id === id);
  if (!track) throw new Error(`No face track ${clip.reframe.follow} on ${clip.asset}.`);
  const plan = followPlan({
    source: { width: index.width, height: index.height },
    samples: track.samples,
    srcInMs: clip.srcInMs,
    srcOutMs: clip.srcOutMs,
    output,
    padding: clip.reframe.padding,
  });
  if (!plan) throw new Error(`${clip.reframe.follow} does not appear in ${clip.id}.`);
  return plan;
}
