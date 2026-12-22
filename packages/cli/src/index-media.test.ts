import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { parseProject } from "@clipshell/schema";
import { indexProject } from "./index-media.ts";

const exec = promisify(execFile);

test("index skips word and face scans for an audio-only asset", async () => {
  const root = path.resolve(".tmp-tests");
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(path.join(root, "audio-"));
  try {
    await mkdir(path.join(dir, "media"));
    await exec("ffmpeg", [
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=1",
      path.join(dir, "media", "song.wav"),
    ]);
    const parsed = parseProject(`
assets:
  song:
    src: media/song.wav
tracks:
  - id: bed
    kind: audio
    clips:
      - id: music
        asset: song
        srcInMs: 0
        srcOutMs: 1000
`);
    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;
    const indexed = await indexProject(parsed.project, dir, {});
    assert.deepEqual(indexed.issues, []);
    assert.deepEqual(indexed.words, []);
    assert.deepEqual(indexed.faces, []);
    const written = await readdir(path.join(dir, ".clip")).catch(() => []);
    assert.deepEqual(written, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
