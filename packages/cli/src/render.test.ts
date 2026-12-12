import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { probeMedia } from "./media.ts";
import { run } from "./run.ts";

const exec = promisify(execFile);

async function tempProject(): Promise<string> {
  const root = path.resolve(".tmp-tests");
  await mkdir(root, { recursive: true });
  return mkdtemp(path.join(root, "reel-"));
}

test("check reports a missing source", async () => {
  const dir = await tempProject();
  try {
    await writeFile(
      path.join(dir, "reel.yaml"),
      `
assets:
  talk:
    src: media/talk.mp4
tracks:
  - id: story
    kind: video
    clips:
      - id: c1
        asset: talk
        srcInMs: 0
        srcOutMs: 1000
`,
    );
    let out = "";
    const code = await run(["check", "--json"], {
      cwd: dir,
      stdout: (chunk) => {
        out += chunk;
      },
      stderr: () => {},
    });
    assert.equal(code, 1);
    const report = JSON.parse(out) as { ok: boolean; issues: Array<{ code: string }> };
    assert.equal(report.ok, false);
    assert.equal(report.issues[0]?.code, "asset_missing");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("render cuts a landscape source into a vertical preview", async () => {
  const dir = await tempProject();
  try {
    await mkdir(path.join(dir, "media"));
    const src = path.join(dir, "media", "talk.mp4");
    await exec("ffmpeg", [
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=red:s=1920x1080:d=4:r=30",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=4",
      "-shortest",
      "-pix_fmt",
      "yuv420p",
      "-c:v",
      "libx264",
      "-c:a",
      "aac",
      src,
    ]);
    await writeFile(
      path.join(dir, "reel.yaml"),
      `
preset: reel
maxMs: 5000
assets:
  talk:
    src: media/talk.mp4
tracks:
  - id: story
    kind: video
    clips:
      - id: c1
        asset: talk
        srcInMs: 0
        srcOutMs: 1000
      - id: c2
        asset: talk
        srcInMs: 2000
        srcOutMs: 3000
`,
    );

    let out = "";
    const checkCode = await run(["check", "--json"], {
      cwd: dir,
      stdout: (chunk) => {
        out += chunk;
      },
      stderr: () => {},
    });
    assert.equal(checkCode, 0, out);
    const check = JSON.parse(out) as { durationMs: number; clipCount: number };
    assert.equal(check.durationMs, 2000);
    assert.equal(check.clipCount, 2);

    out = "";
    let err = "";
    const renderCode = await run(["render", "--profile", "preview", "--json"], {
      cwd: dir,
      stdout: (chunk) => {
        out += chunk;
      },
      stderr: (chunk) => {
        err += chunk;
      },
    });
    assert.equal(renderCode, 0, `${out}\n${err}`);
    const render = JSON.parse(out) as { output: string; width: number; height: number };
    assert.equal(render.width, 540);
    assert.equal(render.height, 960);

    const probed = await probeMedia(path.join(dir, render.output));
    assert.equal(probed.width, 540);
    assert.equal(probed.height, 960);
    assert.ok(probed.hasAudio);
    assert.ok(probed.durationMs >= 1800 && probed.durationMs <= 2300, `duration ${probed.durationMs}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("captions from a word index burn into the preview", async () => {
  const dir = await tempProject();
  try {
    await mkdir(path.join(dir, "media"));
    await mkdir(path.join(dir, ".clip", "index"), { recursive: true });
    const src = path.join(dir, "media", "talk.mp4");
    await exec("ffmpeg", [
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=blue:s=1920x1080:d=2:r=30",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=2",
      "-shortest",
      "-pix_fmt",
      "yuv420p",
      "-c:v",
      "libx264",
      "-c:a",
      "aac",
      src,
    ]);
    await writeFile(
      path.join(dir, "reel.yaml"),
      `
assets:
  talk:
    src: media/talk.mp4
tracks:
  - id: story
    kind: video
    clips:
      - id: c1
        asset: talk
        srcInMs: 0
        srcOutMs: 2000
`,
    );
    await writeFile(
      path.join(dir, ".clip", "index", "talk.words.json"),
      `${JSON.stringify({
        assetId: "talk",
        durationMs: 2000,
        words: [
          { t0: 0, t1: 400, w: "hello" },
          { t0: 400, t1: 900, w: "there" },
        ],
        silences: [],
      })}\n`,
    );
    let out = "";
    let err = "";
    const captionCode = await run(["captions", "--json"], {
      cwd: dir,
      stdout: (chunk) => {
        out += chunk;
      },
      stderr: (chunk) => {
        err += chunk;
      },
    });
    assert.equal(captionCode, 0, `${out}\n${err}`);
    out = "";
    err = "";
    const renderCode = await run(["render", "--profile", "preview", "--json"], {
      cwd: dir,
      stdout: (chunk) => {
        out += chunk;
      },
      stderr: (chunk) => {
        err += chunk;
      },
    });
    const ass = await readFile(path.join(dir, ".clip", "captions.ass"), "utf8");
    assert.match(ass, /hello/);
    assert.match(ass, /\\k40/);
    if (renderCode !== 0) {
      const failed = JSON.parse(out) as { issues: { message: string }[] };
      assert.match(failed.issues[0]?.message ?? err, /libass/);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("index reports a missing whisper model before transcribing", async () => {
  const dir = await tempProject();
  try {
    await mkdir(path.join(dir, "media"));
    await writeFile(path.join(dir, "media", "talk.mp4"), "");
    await writeFile(
      path.join(dir, "reel.yaml"),
      `
assets:
  talk:
    src: media/talk.mp4
tracks:
  - id: story
    kind: video
    clips:
      - id: c1
        asset: talk
        srcInMs: 0
        srcOutMs: 1000
`,
    );
    let out = "";
    const code = await run(["index", "--model", path.join(dir, "missing.bin"), "--json"], {
      cwd: dir,
      stdout: (chunk) => {
        out += chunk;
      },
      stderr: () => {},
    });
    assert.equal(code, 1, out);
    assert.match(out, /Whisper model not found/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
