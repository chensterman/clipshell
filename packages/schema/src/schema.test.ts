import assert from "node:assert/strict";
import test from "node:test";
import { parseProject, timelineDurationMs } from "./index.ts";

const reel = `
preset: reel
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
        srcOutMs: 3500
        gapBeforeMs: 200
`;

test("parse fills reel defaults and keeps integer times", () => {
  const result = parseProject(reel);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.project.version, 1);
  assert.equal(result.project.fps, 30);
  assert.deepEqual(result.project.size, [1080, 1920]);
  assert.equal(result.project.preset, "reel");
  const story = result.project.tracks[0];
  assert.equal(story?.kind, "video");
  if (story?.kind === "video") assert.equal(story.clips[0]?.gapBeforeMs, 0);
  assert.equal(timelineDurationMs(result.project), 2700);
});

test("a preset picks the frame, and size overrides it", () => {
  const square = parseProject(reel.replace("preset: reel", "preset: square"));
  const wide = parseProject(reel.replace("preset: reel", "preset: landscape\nsize: [1280, 720]"));
  assert.equal(square.ok, true);
  assert.equal(wide.ok, true);
  if (!square.ok || !wide.ok) return;
  assert.deepEqual(square.project.size, [1080, 1080]);
  assert.deepEqual(wide.project.size, [1280, 720]);
});

test("parse keeps a karaoke track off the timeline duration", () => {
  const result = parseProject(`
${reel}
  - id: captions
    kind: caption
    lines:
      - id: l1
        words:
          - { t0: 0, t1: 400, w: hello }
`);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.project.tracks[1]?.kind, "caption");
  assert.equal(timelineDurationMs(result.project), 2700);
});

test("parse rejects a caption track shaped like video, and a float timestamp", () => {
  const captions = parseProject(`
assets:
  talk:
    src: media/talk.mp4
tracks:
  - id: captions
    kind: caption
    clips:
      - id: c1
        asset: talk
        srcInMs: 0
        srcOutMs: 1000
`);
  assert.equal(captions.ok, false);

  const fraction = parseProject(reel.replace("srcOutMs: 1000", "srcOutMs: 1.5"));
  assert.equal(fraction.ok, false);
});

test("parse keeps a follow target and a blur list", () => {
  const result = parseProject(`
${reel}
        reframe:
          follow: face:f1
effects:
  - kind: blur_faces
    tracks: [face:f2]
  - kind: keep_faces
    tracks: [face:f1]
`);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const story = result.project.tracks[0];
  assert.equal(story?.kind, "video");
  if (story?.kind === "video") {
    assert.equal(story.clips[1]?.reframe?.follow, "face:f1");
    assert.equal(story.clips[1]?.reframe?.padding, 1.4);
  }
  assert.equal(result.project.effects[0]?.kind, "blur_faces");
  if (result.project.effects[0]?.kind === "blur_faces") assert.equal(result.project.effects[0].strength, 24);
});

test("parse reports invalid YAML", () => {
  const result = parseProject("tracks: [\n");
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.issues[0]?.code, "yaml");
});
