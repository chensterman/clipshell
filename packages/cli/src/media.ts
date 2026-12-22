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

export function runCapture(
  bin: string,
  args: string[],
  options?: { stderr?: "pipe" | "inherit" },
): Promise<{ stdout: string; stderr: string }> {
  const inherit = options?.stderr === "inherit";
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ["ignore", "pipe", inherit ? "inherit" : "pipe"] });
    const out: string[] = [];
    const err: string[] = [];
    if (!child.stdout) {
      reject(new Error(`${bin} did not open stdout.`));
      return;
    }
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => out.push(chunk));
    if (!inherit) {
      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk: string) => err.push(chunk));
    }
    child.on("error", (error: NodeJS.ErrnoException) => {
      reject(error.code === "ENOENT" ? new Error(`${bin} is not on PATH.`) : error);
    });
    child.on("close", (code) => {
      if (code === 0) {
        resolve({ stdout: out.join(""), stderr: err.join("") });
        return;
      }
      const tail = err.join("").trim().split("\n").slice(-20).join("\n");
      reject(new Error(tail || `${bin} exited ${code}`));
    });
  });
}

export function runFfmpeg(
  args: string[],
  onStderr?: (chunk: string) => void,
  writeStdin?: (stdin: NodeJS.WritableStream) => Promise<void>,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("ffmpeg", args, { stdio: [writeStdin ? "pipe" : "ignore", "ignore", "pipe"] });
    const chunks: string[] = [];
    if (!child.stderr) {
      reject(new Error("ffmpeg did not open stderr."));
      return;
    }
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      chunks.push(chunk);
      onStderr?.(chunk);
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      reject(error.code === "ENOENT" ? new Error("ffmpeg is not on PATH.") : error);
    });
    const encoded = new Promise<void>((done, fail) => {
      child.on("close", (code) => {
        if (code === 0) {
          done();
          return;
        }
        const tail = chunks.join("").trim().split("\n").slice(-20).join("\n");
        fail(new Error(tail || `ffmpeg exited ${code}`));
      });
    });
    const pumped = writeStdin && child.stdin
      ? writeStdin(child.stdin).finally(() => {
          child.stdin?.end();
        })
      : Promise.resolve();
    Promise.all([encoded, pumped]).then(
      () => resolve(),
      (error: unknown) => {
        child.kill("SIGKILL");
        reject(error);
      },
    );
  });
}
