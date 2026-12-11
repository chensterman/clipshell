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
  assert.equal(result.project.tracks[0]?.clips[0]?.gapBeforeMs, 0);
  assert.equal(timelineDurationMs(result.project), 2700);
});

test("parse rejects a caption track and a float timestamp", () => {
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
  if (captions.ok) return;
  assert.ok(captions.issues.some((issue) => issue.message.includes("kind")));

  const fraction = parseProject(reel.replace("srcOutMs: 1000", "srcOutMs: 1.5"));
  assert.equal(fraction.ok, false);
});

test("parse reports invalid YAML", () => {
  const result = parseProject("tracks: [\n");
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.issues[0]?.code, "yaml");
});
