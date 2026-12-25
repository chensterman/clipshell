import assert from "node:assert/strict";
import test from "node:test";
import type { FaceIndex } from "@clipshell/compile";
import { parseProject } from "@clipshell/schema";
import { buildPreviewModel } from "./preview-model.ts";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { contentType, createReelHistory, undoReel, writeReel } from "./preview-server.ts";
import { selectionReadout } from "../../../apps/preview/src/types.ts";

const yaml = `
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
        reframe:
          follow: face:f1
      - id: c2
        asset: talk
        srcInMs: 2000
        srcOutMs: 3000
        gapBeforeMs: 200
  - id: captions
    kind: caption
    lines:
      - id: l1
        words:
          - { t0: 100, t1: 500, w: hello }
effects:
  - kind: blur_faces
    tracks: [face:f2]
  - kind: keep_faces
    tracks: [face:f1]
`;

const faces: Record<string, FaceIndex> = {
  talk: {
    assetId: "talk",
    width: 1920,
    height: 1080,
    durationMs: 4000,
    tracks: [
      { id: "f1", still: ".clip/faces/talk/f1.jpg", samples: [{ t: 100, x: 1200, y: 200, w: 300, h: 400 }] },
      { id: "f2", samples: [{ t: 100, x: 200, y: 200, w: 280, h: 360 }] },
    ],
  },
};

test("preview model places clips, captions, and face roles on one timeline", () => {
  const parsed = parseProject(yaml);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  const model = buildPreviewModel({
    file: "reel.yaml",
    project: parsed.project,
    projectDir: "/tmp/reel",
    faces,
    sources: { talk: { width: 1920, height: 1080 } },
    facts: { talk: { exists: true, durationMs: 4000, hasVideo: true, hasAudio: false } },
  });
  assert.equal(model.durationMs, 2200);
  assert.equal(model.clips[0]?.contentInMs, 0);
  assert.equal(model.clips[1]?.timelineInMs, 1000);
  assert.equal(model.clips[1]?.contentInMs, 1200);
  assert.equal(model.lines[0]?.words[0]?.w, "hello");
  assert.equal(model.faces.find((face) => face.id === "face:f1")?.role, "keep");
  assert.equal(model.faces.find((face) => face.id === "face:f1")?.following, true);
  assert.equal(model.faces.find((face) => face.id === "face:f2")?.role, "blur");
  assert.equal(model.blurStrength, 56);
  assert.deepEqual(model.indexes, []);
  assert.equal(model.caption?.font, "Arial");
  assert.equal(model.caption?.align, "bottom");
  assert.ok(model.clips[0]?.crop && model.clips[0].crop.w < 1920);
  assert.deepEqual(
    model.issues.map((issue) => issue.code),
    [],
  );
});

test("undo restores the reel after a preview write, and a slider drag is one step", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "clipshell-undo-"));
  const file = path.join(dir, "reel.yaml");
  await writeFile(file, "first\n");
  const history = createReelHistory();
  await writeReel(file, "second\n", history, "blur-strength", 1000);
  await writeReel(file, "third\n", history, "blur-strength", 1200);
  assert.equal(await readFile(file, "utf8"), "third\n");
  assert.equal(await undoReel(file, history), true);
  assert.equal(await readFile(file, "utf8"), "first\n");
  assert.equal(await undoReel(file, history), false);
});

test("selection readout names the playhead, clip, and selected word", () => {
  const readout = selectionReadout(12400, "c1", { kind: "word", lineId: "l1", word: "hello", t0: 12400, t1: 12800 });
  assert.equal(readout.label, "Playhead 0:12.4 · clip c1 · word “hello”");
  assert.equal(readout.handoff, "playheadMs 12400\nclip c1\nword hello t0 12400 t1 12800 line l1");
});

test("preview serves audio files with an audio content type", () => {
  assert.equal(contentType("media/song.mp3"), "audio/mpeg");
  assert.equal(contentType("media/song.wav"), "audio/wav");
  assert.equal(contentType("media/song.m4a"), "audio/mp4");
  assert.equal(contentType("media/song.aac"), "audio/aac");
  assert.equal(contentType("media/song.ogg"), "audio/ogg");
  assert.equal(contentType("media/talk.mp4"), "video/mp4");
});
