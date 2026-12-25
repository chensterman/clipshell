import assert from "node:assert/strict";
import test from "node:test";
import { applyBlurStrength, applyCaptionStyle, applyCaptionWord, applyClipPatch, clipContentMs, parseProject, setFaceRole, snapCaption, splitClip, timelineDurationMs, writeProject } from "./index.ts";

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

test("applyCaptionWord rewrites one word and leaves the timing", () => {
  const parsed = parseProject(`
${reel}
  - id: captions
    kind: caption
    lines:
      - id: l1
        words:
          - { t0: 0, t1: 400, w: hello }
          - { t0: 400, t1: 800, w: there }
`);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  const next = applyCaptionWord(parsed.project, "l1", 400, "world");
  const line = next?.tracks.find((track) => track.kind === "caption");
  assert.equal(line?.kind, "caption");
  if (line?.kind !== "caption") return;
  assert.equal(line.lines[0]?.words[1]?.w, "world");
  assert.equal(line.lines[0]?.words[1]?.t0, 400);
  assert.equal(applyCaptionWord(parsed.project, "l1", 400, "  "), undefined);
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
  if (result.project.effects[0]?.kind === "blur_faces") assert.equal(result.project.effects[0].strength, 56);
});

test("a karaoke string and a caption look both parse, and the look round-trips", () => {
  const plain = parseProject(`
${reel}
  - id: captions
    kind: caption
    style: karaoke
    lines:
      - id: l1
        words:
          - { t0: 0, t1: 400, w: hello }
`);
  assert.equal(plain.ok, true);
  if (!plain.ok) return;
  const track = plain.project.tracks[1];
  assert.equal(track?.kind, "caption");
  if (track?.kind !== "caption") return;
  assert.equal(track.style.font, "Arial");
  assert.equal(track.style.align, "bottom");

  const styled = applyCaptionStyle(plain.project, {
    ...track.style,
    font: "Georgia",
    size: 0.06,
    color: "#ffee00",
    highlight: "#ffffff",
    outline: "#111111",
    align: "top",
    margin: 0.12,
  });
  assert.ok(styled);
  if (!styled) return;
  const again = parseProject(writeProject(styled));
  assert.equal(again.ok, true);
  if (!again.ok) return;
  const written = again.project.tracks[1];
  assert.equal(written?.kind, "caption");
  if (written?.kind !== "caption") return;
  assert.equal(written.style.font, "Georgia");
  assert.equal(written.style.color, "#ffee00");
  assert.equal(written.style.align, "top");
  assert.equal(snapCaption({ top: 0.05, height: 0.08, safeTop: 0.12, safeBottom: 0.18 }).align, "top");
  assert.equal(snapCaption({ top: 0.4, height: 0.08, safeTop: 0.12, safeBottom: 0.18 }).align, "middle");
  assert.equal(snapCaption({ top: 0.7, height: 0.08, safeTop: 0.12, safeBottom: 0.18 }).align, "bottom");
});

test("setFaceRole moves a face from keep to blur without listing it twice", () => {
  const parsed = parseProject(`
${reel}
effects:
  - kind: keep_faces
    tracks: [face:f1, face:f2]
`);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  const next = setFaceRole(parsed.project, "face:f2", "blur");
  assert.ok(next);
  if (!next) return;
  const blur = next.effects.find((effect) => effect.kind === "blur_faces");
  const keep = next.effects.find((effect) => effect.kind === "keep_faces");
  assert.deepEqual(blur?.tracks, ["face:f2"]);
  assert.deepEqual(keep?.tracks, ["face:f1"]);
  const back = setFaceRole(next, "face:f2", "keep");
  assert.deepEqual(back?.effects.find((effect) => effect.kind === "blur_faces"), undefined);
  assert.deepEqual(back?.effects.find((effect) => effect.kind === "keep_faces")?.tracks, ["face:f1", "face:f2"]);
});

test("applyBlurStrength writes a clamped radius onto the blur effect", () => {
  const parsed = parseProject(reel);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  const next = applyBlurStrength(parsed.project, 80);
  const blur = next.effects.find((effect) => effect.kind === "blur_faces");
  assert.equal(blur?.kind, "blur_faces");
  if (blur?.kind === "blur_faces") assert.equal(blur.strength, 80);
  const capped = applyBlurStrength(next, 200);
  const cappedBlur = capped.effects.find((effect) => effect.kind === "blur_faces");
  if (cappedBlur?.kind === "blur_faces") assert.equal(cappedBlur.strength, 96);
});

test("gain and speed default to 1, and speed shortens the timeline", () => {
  const parsed = parseProject(reel);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  const clip = parsed.project.tracks[0];
  assert.equal(clip?.kind, "video");
  if (clip?.kind !== "video") return;
  assert.equal(clip.clips[0]?.gain, 1);
  assert.equal(clip.clips[0]?.speed, 1);
  const fast = applyClipPatch(parsed.project, { id: "c1", speed: 2 });
  assert.ok(fast);
  if (!fast) return;
  const story = fast.tracks[0];
  if (story?.kind !== "video") return;
  assert.equal(clipContentMs(story.clips[0]!), 500);
  assert.equal(timelineDurationMs(fast), 2200);
  const loud = applyClipPatch(fast, { id: "c1", gain: 9 });
  const loudClip = loud?.tracks[0];
  if (loudClip?.kind !== "video") return;
  assert.equal(loudClip.clips[0]?.gain, 4);
  const trimmed = applyClipPatch(parsed.project, { id: "c1", srcInMs: 200, srcOutMs: 800, gapBeforeMs: 50, sourceDurationMs: 4000 });
  const trimmedClip = trimmed?.tracks[0];
  if (trimmedClip?.kind !== "video") return;
  assert.equal(trimmedClip.clips[0]?.srcInMs, 200);
  assert.equal(trimmedClip.clips[0]?.srcOutMs, 800);
  assert.equal(trimmedClip.clips[0]?.gapBeforeMs, 50);
  assert.equal(applyClipPatch(parsed.project, { id: "missing", gain: 2 }), undefined);
});

test("splitClip cuts a clip at the playhead and keeps the source range", () => {
  const parsed = parseProject(reel);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  const next = splitClip(parsed.project, "c1", 400);
  assert.ok(next);
  if (!next) return;
  const story = next.tracks[0];
  assert.equal(story?.kind, "video");
  if (story?.kind !== "video") return;
  assert.equal(story.clips.length, 3);
  assert.equal(story.clips[0]?.srcOutMs, 400);
  assert.equal(story.clips[1]?.id, "c1b");
  assert.equal(story.clips[1]?.srcInMs, 400);
  assert.equal(story.clips[1]?.srcOutMs, 1000);
  assert.equal(timelineDurationMs(next), 2700);
  assert.equal(splitClip(parsed.project, "c1", 20), undefined);
});

test("an audio track parses and does not extend the story", () => {
  const parsed = parseProject(`
${reel}
  - id: bed
    kind: audio
    clips:
      - id: music
        asset: talk
        srcInMs: 0
        srcOutMs: 8000
        gain: 0.4
`);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.project.tracks[1]?.kind, "audio");
  assert.equal(timelineDurationMs(parsed.project), 2700);
});

test("parse reports invalid YAML", () => {
  const result = parseProject("tracks: [\n");
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.issues[0]?.code, "yaml");
});
