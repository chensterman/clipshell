import assert from "node:assert/strict";
import test from "node:test";
import { parseProject, type Project } from "@clipshell/schema";
import { checkProject } from "./check.ts";
import { blurRadius, dilateMask, featherMask, followPlan, linkDetections, paintBlurFrame, paintMask, sampleBox, sampleContour, type FaceIndex } from "./faces.ts";
import { planRender } from "./plan.ts";

function project(yaml: string): Project {
  const parsed = parseProject(yaml);
  if (!parsed.ok) throw new Error(parsed.issues.map((issue) => issue.message).join("\n"));
  return parsed.project;
}

const faces: Record<string, FaceIndex> = {
  talk: {
    assetId: "talk",
    width: 640,
    height: 360,
    durationMs: 2000,
    tracks: [
      {
        id: "f1",
        still: ".clip/faces/talk/f1.jpg",
        samples: [
          { t: 0, x: 40, y: 80, w: 120, h: 160 },
          { t: 900, x: 48, y: 84, w: 120, h: 160 },
        ],
      },
      {
        id: "f2",
        samples: [{ t: 0, x: 400, y: 40, w: 100, h: 120 }],
      },
    ],
  },
};

test("overlapping boxes stay one track and a distant box starts another", () => {
  const tracks = linkDetections([
    { t: 0, boxes: [{ x: 0, y: 0, w: 100, h: 100 }] },
    {
      t: 200,
      boxes: [
        { x: 10, y: 10, w: 100, h: 100 },
        { x: 400, y: 0, w: 80, h: 80 },
      ],
    },
  ]);
  assert.equal(tracks.length, 2);
  assert.equal(tracks[0]?.samples.length, 2);
  assert.equal(tracks[1]?.id, "f2");
});

test("follow crop sits on the face instead of the frame center", () => {
  const plan = followPlan({
    source: { width: 640, height: 360 },
    samples: faces.talk!.tracks[0]!.samples,
    srcInMs: 0,
    srcOutMs: 1000,
    output: { width: 1080, height: 1920 },
    padding: 1.4,
  });
  assert.ok(plan);
  assert.ok(plan.xExpr.length > 0);
  assert.ok(plan.keys[0]!.x < 80);
  assert.ok(plan.w < 640);
});

test("a listed blur paints the mask and an unlisted face does not", () => {
  const mask = paintMask(20, 20, [{ kind: "ellipse", x: 2, y: 2, w: 8, h: 8 }]);
  assert.equal(mask[5 * 20 + 6], 255);
  assert.equal(mask[0], 0);
});

test("a face contour paints the inside of the outline", () => {
  const mask = paintMask(20, 20, [{
    kind: "polygon",
    points: [
      { x: 4, y: 4 },
      { x: 12, y: 4 },
      { x: 12, y: 14 },
      { x: 4, y: 14 },
    ],
  }]);
  assert.equal(mask[8 * 20 + 8], 255);
  assert.equal(mask[1 * 20 + 1], 0);
});

test("a missed sample still holds the last face box", () => {
  const box = sampleBox(
    [
      { t: 0, x: 10, y: 10, w: 40, h: 40 },
      { t: 400, x: 18, y: 12, w: 40, h: 40 },
    ],
    700,
  );
  assert.ok(box);
  assert.equal(box?.x, 18);
});

test("blur radius can go past the old 40px cap", () => {
  assert.equal(blurRadius(56, 1080, 1080), 56);
  assert.ok(blurRadius(96, 1080, 1080) > 40);
});

test("a missed contour still holds the last outline", () => {
  const contour = sampleContour(
    [
      { t: 0, x: 10, y: 10, w: 40, h: 40, contour: [{ x: 12, y: 12 }, { x: 40, y: 12 }, { x: 26, y: 40 }] },
      { t: 200, x: 12, y: 10, w: 40, h: 40 },
    ],
    200,
  );
  assert.equal(contour?.length, 3);
});

test("dilating a mask grows the painted region", () => {
  const hard = paintMask(20, 20, [{ kind: "ellipse", x: 6, y: 6, w: 6, h: 6 }]);
  const grown = dilateMask(hard, 20, 20, 2);
  assert.equal(hard[9 * 20 + 4], 0);
  assert.equal(grown[9 * 20 + 4], 255);
});

test("a face-region blur frame matches the full-frame mask", () => {
  const shapes = [
    { kind: "ellipse" as const, x: 8, y: 10, w: 10, h: 12 },
    { kind: "polygon" as const, points: [{ x: 10, y: 11 }, { x: 16, y: 11 }, { x: 13, y: 20 }] },
  ];
  const full = featherMask(dilateMask(paintMask(40, 40, shapes), 40, 40, 2), 40, 40, 3);
  const roi = paintBlurFrame(40, 40, shapes, 2, 3);
  assert.deepEqual([...roi], [...full]);
});

test("feathering softens the mask edge", () => {
  const hard = paintMask(20, 20, [{ kind: "ellipse", x: 4, y: 4, w: 8, h: 8 }]);
  const soft = featherMask(hard, 20, 20, 2);
  assert.ok(soft[8 * 20 + 8]! > 200);
  assert.ok(soft[8 * 20 + 3]! > 0);
  assert.equal(soft[0], 0);
});

test("linked samples keep the face contour", () => {
  const tracks = linkDetections([
    { t: 0, boxes: [{ x: 0, y: 0, w: 40, h: 40, contour: [{ x: 4, y: 8 }, { x: 20, y: 30 }, { x: 36, y: 8 }] }] },
  ]);
  assert.equal(tracks[0]?.samples[0]?.contour?.length, 3);
});

test("check requires every visible face to be blurred or kept", () => {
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
effects:
  - kind: blur_faces
    tracks: [face:f2]
`;
  const open = checkProject(project(yaml), {
    projectDir: "/tmp/reel",
    facts: { talk: { exists: true, durationMs: 2000, hasVideo: true, hasAudio: false } },
    faces,
  });
  assert.ok(open.some((issue) => issue.code === "face_unhandled" && issue.message.includes("face:f1")));

  const closed = checkProject(
    project(`
${yaml}
  - kind: keep_faces
    tracks: [face:f1]
`),
    {
      projectDir: "/tmp/reel",
      facts: { talk: { exists: true, durationMs: 2000, hasVideo: true, hasAudio: false } },
      faces,
    },
  );
  assert.deepEqual(closed, []);
});

test("render plan follows a face and burns only the blurred track", () => {
  const reel = project(`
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
effects:
  - kind: blur_faces
    tracks: [face:f2]
    strength: 20
  - kind: keep_faces
    tracks: [face:f1]
`);
  const plan = planRender({
    project: reel,
    projectDir: "/tmp/reel",
    hasAudio: { talk: false },
    profile: "preview",
    outputPath: "renders/preview.mp4",
    videoEncoder: "libx264",
    faces,
    maskPath: "/tmp/reel/.clip/work/blur-mask.raw",
  });
  const filter = plan.args[plan.args.indexOf("-filter_complex") + 1] ?? "";
  assert.match(filter, /crop=\d+:\d+:x='/);
  assert.match(filter, /boxblur=/);
  assert.match(filter, /alphamerge/);
  assert.ok(plan.args.includes("-f"));
  assert.equal(plan.args.includes("rawvideo"), true);
});
