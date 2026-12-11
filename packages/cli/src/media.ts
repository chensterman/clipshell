import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import type { VideoEncoder } from "@clipshell/compile";

const exec = promisify(execFile);

export type Probe = {
  durationMs: number;
  hasVideo: boolean;
  hasAudio: boolean;
  width?: number;
  height?: number;
};

type ProbeJson = {
  format?: { duration?: string };
  streams?: Array<{ codec_type?: string; duration?: string; width?: number; height?: number }>;
};

export async function probeMedia(file: string): Promise<Probe> {
  const { stdout } = await exec(
    "ffprobe",
    ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", file],
    { maxBuffer: 10 * 1024 * 1024 },
  );
  const data = JSON.parse(stdout) as ProbeJson;
  const streams = data.streams ?? [];
  const video = streams.find((stream) => stream.codec_type === "video");
  const seconds = Number(data.format?.duration ?? video?.duration);
  if (!Number.isFinite(seconds)) {
    throw new Error(`ffprobe returned no duration for ${file}`);
  }
  return {
    durationMs: Math.round(seconds * 1000),
    hasVideo: video != null,
    hasAudio: streams.some((stream) => stream.codec_type === "audio"),
    width: video?.width,
    height: video?.height,
  };
}

export async function detectVideoEncoder(): Promise<VideoEncoder> {
  try {
    const { stdout } = await exec("ffmpeg", ["-hide_banner", "-encoders"], { maxBuffer: 10 * 1024 * 1024 });
    return stdout.includes("h264_videotoolbox") ? "h264_videotoolbox" : "libx264";
  } catch {
    return "libx264";
  }
}

export function runFfmpeg(args: string[], onStderr?: (chunk: string) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"] });
    const chunks: string[] = [];
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      chunks.push(chunk);
      onStderr?.(chunk);
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      reject(error.code === "ENOENT" ? new Error("ffmpeg is not on PATH.") : error);
    });
    child.on("close", (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      const tail = chunks.join("").trim().split("\n").slice(-20).join("\n");
      reject(new Error(tail || `ffmpeg exited ${code}`));
    });
  });
}
