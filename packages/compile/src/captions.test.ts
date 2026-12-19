import assert from "node:assert/strict";
import test from "node:test";
import { parseProject, timelineDurationMs } from "@clipshell/schema";
import { renderAss } from "./ass.ts";
import { withCaptions } from "./captions.ts";
import { planRender } from "./plan.ts";
import { tightenProject } from "./tighten.ts";
import { silencesFromFfmpegLog, tokensToWords, wordsFromSegment, type WordIndex } from "./words.ts";

function projectOf(yaml: string) {
  const parsed = parseProject(yaml);
  if (!parsed.ok) throw new Error(parsed.issues.map((issue) => issue.message).join("\n"));
  return parsed.project;
}

const talk = `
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
        srcOutMs: 3000
`;

test("token pieces join into words on a leading space", () => {
  const words = tokensToWords([
    { text: " Hel", from: 100, to: 180 },
    { text: "lo", from: 180, to: 260 },
    { text: " there", from: 300, to: 500 },
    { text: "<|endoftext|>", from: 500, to: 500 },
  ]);
  assert.deepEqual(words, [
    { t0: 100, t1: 260, w: "Hello" },
    { t0: 300, t1: 500, w: "there" },
  ]);
});

test("a segment without tokens splits time across its words", () => {
  const words = wordsFromSegment("hi there", 0, 1000);
  assert.equal(words.length, 2);
  assert.equal(words[0]?.w, "hi");
  assert.equal(words[1]?.t1, 1000);
  assert.ok((words[0]?.t1 ?? 0) > 0);
});

test("silence log pairs starts and ends, and closes a trailing start", () => {
  const log = `
[silencedetect] silence_start: 1.0
[silencedetect] silence_end: 1.8 | silence_duration: 0.8
[silencedetect] silence_start: 3.5
`;
  assert.deepEqual(silencesFromFfmpegLog(log, 4000), [
    { t0: 1000, t1: 1800 },
    { t0: 3500, t1: 4000 },
  ]);
});

test("captions follow the story clips and break on a pause", () => {
  const project = projectOf(`
assets:
  talk:
    src: media/talk.mp4
tracks:
  - id: story
    kind: video
    clips:
      - id: c1
        asset: talk
        srcInMs: 2000
        srcOutMs: 4000
`);
  const index: WordIndex = {
    assetId: "talk",
    durationMs: 5000,
    words: [
      { t0: 2100, t1: 2400, w: "one" },
      { t0: 2500, t1: 2800, w: "two" },
      { t0: 3400, t1: 3700, w: "three" },
    ],
    silences: [],
  };
  const next = withCaptions(project, { talk: index });
  const captions = next.tracks.find((track) => track.kind === "caption");
  assert.equal(captions?.kind, "caption");
  if (captions?.kind !== "caption") return;
  assert.equal(captions.lines.length, 2);
  assert.equal(captions.lines[0]?.words[0]?.t0, 100);
  assert.equal(captions.lines[1]?.words[0]?.w, "three");
  assert.equal(timelineDurationMs(next), 2000);
});

test("captions land at half the source time when the clip plays at double speed", () => {
  const project = projectOf(`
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
        speed: 2
`);
  const index: WordIndex = {
    assetId: "talk",
    durationMs: 2000,
    words: [{ t0: 1000, t1: 1200, w: "fast" }],
    silences: [],
  };
  const next = withCaptions(project, { talk: index });
  const captions = next.tracks.find((track) => track.kind === "caption");
  if (captions?.kind !== "caption") throw new Error("missing captions");
  assert.equal(captions.lines[0]?.words[0]?.t0, 500);
  assert.equal(captions.lines[0]?.words[0]?.t1, 600);
  assert.equal(timelineDurationMs(next), 1000);
});

test("tighten drops a long silence and a filler, then captions skip that span", () => {
  const project = projectOf(talk);
  const index: WordIndex = {
    assetId: "talk",
    durationMs: 3000,
    words: [
      { t0: 200, t1: 500, w: "hello" },
      { t0: 1400, t1: 1600, w: "um" },
      { t0: 2200, t1: 2600, w: "there" },
    ],
    silences: [{ t0: 700, t1: 1300 }],
  };
  const tightened = tightenProject(project, { talk: index });
  const story = tightened.tracks.find((track) => track.kind === "video");
  assert.equal(story?.kind, "video");
  if (story?.kind !== "video") return;
  assert.equal(story.clips.length, 3);
  assert.ok(story.clips[0]!.srcOutMs <= 780);
  assert.ok(story.clips[2]!.srcInMs >= 1600);
  const captioned = withCaptions(tightened, { talk: index });
  const text = captioned.tracks
    .filter((track) => track.kind === "caption")
    .flatMap((track) => (track.kind === "caption" ? track.lines.flatMap((line) => line.words.map((word) => word.w)) : []))
    .join(" ");
  assert.equal(text.includes("um"), false);
  assert.match(text, /hello/);
  assert.match(text, /there/);
});

test("karaoke script uses centisecond tags and the render plan burns it", () => {
  const project = withCaptions(projectOf(talk), {
    talk: {
      assetId: "talk",
      durationMs: 3000,
      words: [
        { t0: 0, t1: 400, w: "hello" },
        { t0: 400, t1: 900, w: "there" },
      ],
      silences: [],
    },
  });
  const ass = renderAss(project);
  assert.match(ass, /\\k40\}hello/);
  assert.match(ass, /PlayResY: 1920/);
  assert.match(ass, /Style: Karaoke,Arial,/);
  assert.match(ass, /,2,80,80,/);
  const plan = planRender({
    project,
    projectDir: "/tmp/reel",
    hasAudio: { talk: true },
    profile: "preview",
    outputPath: "renders/preview.mp4",
    videoEncoder: "libx264",
    assPath: "/tmp/reel/.clip/captions.ass",
  });
  const filter = plan.args[plan.args.indexOf("-filter_complex") + 1] ?? "";
  assert.match(filter, /\[v\]ass=filename='/);
  assert.ok(plan.args.includes("[vc]"));
});
