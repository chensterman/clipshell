import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { parseProject, type Project } from "@clipshell/schema";
import { checkProject } from "./check.ts";
import { resolveOutput } from "./paths.ts";
import { planRender } from "./plan.ts";

const root = "/tmp/reel";

function project(yaml: string): Project {
  const parsed = parseProject(yaml);
  if (!parsed.ok) throw new Error(parsed.issues.map((issue) => issue.message).join("\n"));
  return parsed.project;
}

const base = `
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
`;

function filterOf(args: string[]): string {
  const index = args.indexOf("-filter_complex");
  return args[index + 1] ?? "";
}

test("check accepts an in-range portrait reel", () => {
  const reel = project(`${base}maxMs: 5000`);
  const issues = checkProject(reel, {
    projectDir: root,
    facts: { talk: { exists: true, durationMs: 4000, hasVideo: true, hasAudio: true } },
  });
  assert.deepEqual(issues, []);
});

test("check accepts square, portrait, and landscape frames", () => {
  const facts = { talk: { exists: true, durationMs: 4000, hasVideo: true, hasAudio: true } };
  for (const header of ["preset: square", "preset: portrait", "preset: landscape", "size: [1280, 720]"]) {
    const frame = project(`${header}\n${base}`);
    assert.deepEqual(checkProject(frame, { projectDir: root, facts }), []);
  }
});

test("check reports a duplicate id, an escaped path, and a blown budget", () => {
  const reel = project(`
maxMs: 1000
assets:
  talk:
    src: media/talk.mp4
  other:
    src: ../outside.mp4
tracks:
  - id: story
    kind: video
    clips:
      - id: c1
        asset: talk
        srcInMs: 0
        srcOutMs: 1000
      - id: c1
        asset: missing
        srcInMs: 0
        srcOutMs: 500
      - id: c2
        asset: other
        srcInMs: 0
        srcOutMs: 9000
`);
  const issues = checkProject(reel, {
    projectDir: root,
    facts: {
      talk: { exists: true, durationMs: 4000, hasVideo: true, hasAudio: true },
      other: { exists: true, durationMs: 1000, hasVideo: true, hasAudio: false },
    },
  });
  const codes = issues.map((issue) => issue.code);
  assert.ok(codes.includes("duplicate_clip_id"));
  assert.ok(codes.includes("unknown_asset"));
  assert.ok(codes.includes("asset_escapes_project"));
  assert.ok(codes.includes("src_out_of_range"));
  assert.ok(codes.includes("over_duration"));
});

test("check reports a missing file once", () => {
  const reel = project(base);
  const issues = checkProject(reel, {
    projectDir: root,
    facts: { talk: { exists: false } },
  });
  assert.equal(issues.filter((issue) => issue.code === "asset_missing").length, 1);
});

test("render plan splits one source into two hard cuts and center-crops to 9:16", () => {
  const reel = project(base);
  const plan = planRender({
    project: reel,
    projectDir: root,
    hasAudio: { talk: true },
    profile: "final",
    outputPath: "renders/final.mp4",
    videoEncoder: "libx264",
  });
  const filter = filterOf(plan.args);
  assert.match(filter, /\[0:v\]split=2\[i0v0\]\[i0v1\]/);
  assert.match(filter, /trim=start=0\.000:end=1\.000/);
  assert.match(filter, /trim=start=2\.000:end=3\.500/);
  assert.match(filter, /crop=1080:1920/);
  assert.match(filter, /concat=n=2:v=1:a=1/);
  assert.equal(plan.width, 1080);
  assert.equal(plan.height, 1920);
  assert.ok(plan.args.includes(path.join(root, "media/talk.mp4")));
  assert.equal(plan.args.filter((arg) => arg === "-i").length, 1);
});

test("speed and gain change the filters, and an audio track mixes under the picture", () => {
  const reel = project(`
assets:
  talk:
    src: media/talk.mp4
  song:
    src: media/song.wav
tracks:
  - id: story
    kind: video
    clips:
      - id: c1
        asset: talk
        srcInMs: 0
        srcOutMs: 2000
        speed: 2
        gain: 1.5
  - id: bed
    kind: audio
    clips:
      - id: music
        asset: song
        srcInMs: 0
        srcOutMs: 4000
        gain: 0.5
`);
  const issues = checkProject(reel, {
    projectDir: root,
    facts: {
      talk: { exists: true, durationMs: 4000, hasVideo: true, hasAudio: true },
      song: { exists: true, durationMs: 8000, hasVideo: false, hasAudio: true },
    },
  });
  assert.deepEqual(issues, []);
  const plan = planRender({
    project: reel,
    projectDir: root,
    hasAudio: { talk: true, song: true },
    profile: "final",
    outputPath: "renders/final.mp4",
    videoEncoder: "libx264",
  });
  const filter = filterOf(plan.args);
  assert.match(filter, /setpts=PTS\/2/);
  assert.match(filter, /atempo=2/);
  assert.match(filter, /volume=1\.5/);
  assert.match(filter, /volume=0\.5/);
  assert.match(filter, /amix=inputs=2:duration=first:normalize=0/);
  assert.equal(plan.durationMs, 1000);
});

test("an audio-only file is rejected on the video track", () => {
  const reel = project(`
assets:
  song:
    src: media/song.wav
tracks:
  - id: story
    kind: video
    clips:
      - id: c1
        asset: song
        srcInMs: 0
        srcOutMs: 1000
`);
  const issues = checkProject(reel, {
    projectDir: root,
    facts: { song: { exists: true, durationMs: 8000, hasVideo: false, hasAudio: true } },
  });
  assert.equal(issues.some((issue) => issue.code === "asset_no_video"), true);
});

test("preview is half resolution and a second asset is a second input", () => {
  const reel = project(`
assets:
  a:
    src: media/a.mp4
  b:
    src: media/b.mp4
tracks:
  - id: story
    kind: video
    clips:
      - id: c1
        asset: a
        srcInMs: 0
        srcOutMs: 500
      - id: c2
        asset: b
        srcInMs: 100
        srcOutMs: 400
        gapBeforeMs: 200
`);
  const plan = planRender({
    project: reel,
    projectDir: root,
    hasAudio: { a: true, b: false },
    profile: "preview",
    outputPath: "renders/preview.mp4",
    videoEncoder: "libx264",
  });
  const filter = filterOf(plan.args);
  assert.equal(plan.width, 540);
  assert.equal(plan.height, 960);
  assert.equal(filter.includes("split="), false);
  assert.match(filter, /tpad=start_mode=add:start_duration=0\.200/);
  assert.match(filter, /anullsrc=/);
  assert.deepEqual(
    plan.args.filter((_, index) => plan.args[index - 1] === "-i"),
    [path.join(root, "media/a.mp4"), path.join(root, "media/b.mp4")],
  );
});

test("output paths stay out of media and inside the project", () => {
  assert.equal("issue" in resolveOutput(root, "../nope.mp4"), true);
  assert.equal("issue" in resolveOutput(root, "media/talk.mp4"), true);
  const ok = resolveOutput(root, "renders/preview.mp4");
  assert.equal("abs" in ok, true);
});
