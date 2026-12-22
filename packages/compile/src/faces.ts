import { z } from "zod";
import { clipContentMs, videoTrack, type Clip, type Project } from "@clipshell/schema";

const facePointSchema = z.object({
  x: z.number().int().nonnegative(),
  y: z.number().int().nonnegative(),
});

export const faceSampleSchema = z.object({
  t: z.number().int().nonnegative(),
  x: z.number().int().nonnegative(),
  y: z.number().int().nonnegative(),
  w: z.number().int().positive(),
  h: z.number().int().positive(),
  contour: z.array(facePointSchema).min(3).optional(),
});

export const faceTrackSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]+$/),
  still: z.string().min(1).optional(),
  samples: z.array(faceSampleSchema).min(1),
});

export const faceIndexSchema = z.object({
  assetId: z.string().min(1),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  durationMs: z.number().int().nonnegative(),
  sourceMtimeMs: z.number().int().nonnegative().optional(),
  sourceSize: z.number().int().nonnegative().optional(),
  detector: z.number().int().positive().optional(),
  tracks: z.array(faceTrackSchema),
});

export const faceDetectionSchema = z.object({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  durationMs: z.number().int().nonnegative(),
  frames: z.array(
    z.object({
      t: z.number().int().nonnegative(),
      boxes: z.array(
        z.object({
          x: z.number().int().nonnegative(),
          y: z.number().int().nonnegative(),
          w: z.number().int().positive(),
          h: z.number().int().positive(),
          contour: z.array(facePointSchema).min(3).optional(),
        }),
      ),
    }),
  ),
});

export type FaceSample = z.infer<typeof faceSampleSchema>;
export type FaceTrack = z.infer<typeof faceTrackSchema>;
export type FaceIndex = z.infer<typeof faceIndexSchema>;
export type FaceDetection = z.infer<typeof faceDetectionSchema>;

type Point = { x: number; y: number };
type Box = { x: number; y: number; w: number; h: number; contour?: Point[] };

export type MaskShape =
  | { kind: "ellipse"; x: number; y: number; w: number; h: number }
  | { kind: "polygon"; points: Point[] };
type Size = { width: number; height: number };

export type Crop = { x: number; y: number; w: number; h: number };

export type FollowPlan = {
  w: number;
  h: number;
  keys: { tMs: number; x: number; y: number }[];
  xExpr: string;
  yExpr: string;
};

const LINK_IOU = 0.22;
const LINK_GAP_MS = 1200;
const BLUR_HOLD_MS = 800;
const SMOOTH_MS = 180;
const KEY_MS = 100;

export function parseFaceRef(ref: string): string | undefined {
  return /^face:([A-Za-z0-9_-]+)$/.exec(ref)?.[1];
}

export function facePolicy(project: Project): { blur: Set<string>; keep: Set<string>; strength: number } {
  const blur = new Set<string>();
  const keep = new Set<string>();
  let strength = 56;
  for (const effect of project.effects) {
    const ids = effect.tracks.map(parseFaceRef).filter((id): id is string => id != null);
    if (effect.kind === "blur_faces") {
      strength = Math.max(strength, effect.strength);
      for (const id of ids) blur.add(id);
    } else {
      for (const id of ids) keep.add(id);
    }
  }
  return { blur, keep, strength };
}

type OpenTrack = { id: string; samples: FaceSample[] };

/** Join per-frame boxes into stable ids. A new id starts when a box does not overlap a recent one. */
export function linkDetections(frames: { t: number; boxes: Box[] }[]): FaceTrack[] {
  const finished: OpenTrack[] = [];
  let open: OpenTrack[] = [];
  let next = 1;
  for (const frame of [...frames].sort((a, b) => a.t - b.t)) {
    const still: OpenTrack[] = [];
    for (const track of open) {
      const last = track.samples[track.samples.length - 1]!;
      if (frame.t - last.t <= LINK_GAP_MS) still.push(track);
      else finished.push(track);
    }
    const pairs: { track: OpenTrack; box: number; iou: number }[] = [];
    for (const track of still) {
      const last = track.samples[track.samples.length - 1]!;
      frame.boxes.forEach((box, index) => {
        const iou = boxIou(last, box);
        if (iou >= LINK_IOU) pairs.push({ track, box: index, iou });
      });
    }
    pairs.sort((a, b) => b.iou - a.iou);
    const matched = new Set<OpenTrack>();
    const used = new Set<number>();
    for (const pair of pairs) {
      if (matched.has(pair.track) || used.has(pair.box)) continue;
      matched.add(pair.track);
      used.add(pair.box);
      pair.track.samples.push(wholeBox(frame.t, frame.boxes[pair.box]!));
    }
    frame.boxes.forEach((box, index) => {
      if (used.has(index)) return;
      still.push({ id: `f${next}`, samples: [wholeBox(frame.t, box)] });
      next += 1;
    });
    open = still;
  }
  return [...finished, ...open].map((track) => ({ id: track.id, samples: track.samples }));
}

export function trackOverlaps(track: FaceTrack, clip: Clip): boolean {
  const samples = [...track.samples].sort((a, b) => a.t - b.t);
  for (let index = 0; index < samples.length; index += 1) {
    const start = samples[index]!.t;
    const end = samples[index + 1]?.t ?? start + 1;
    if (end > clip.srcInMs && start < clip.srcOutMs) return true;
  }
  return false;
}

export function coverCrop(source: Size, output: Size): Crop {
  const aspect = output.width / output.height;
  let width = source.height * aspect;
  let height = source.height;
  if (width > source.width) {
    width = source.width;
    height = source.width / aspect;
  }
  return placeCrop((source.width - width) / 2, (source.height - height) / 2, width, height, source);
}

export function followPlan(input: {
  source: Size;
  samples: FaceSample[];
  srcInMs: number;
  srcOutMs: number;
  output: Size;
  padding: number;
}): FollowPlan | undefined {
  const inside = input.samples
    .filter((sample) => sample.t >= input.srcInMs && sample.t < input.srcOutMs)
    .sort((a, b) => a.t - b.t);
  if (inside.length === 0) return undefined;

  const aspect = input.output.width / input.output.height;
  const sizes = inside.map((sample) => desiredSize(input.source, sample, aspect, input.padding));
  let width = Math.max(...sizes.map((size) => size.w));
  let height = Math.max(...sizes.map((size) => size.h));
  if (width / height > aspect) height = width / aspect;
  else width = height * aspect;
  if (width > input.source.width) {
    width = input.source.width;
    height = width / aspect;
  }
  if (height > input.source.height) {
    height = input.source.height;
    width = height * aspect;
  }
  const fitted = placeCrop(0, 0, width, height, input.source);

  const rawX = inside.map((sample) => ({ t: sample.t, v: sample.x + sample.w / 2 - fitted.w / 2 }));
  const rawY = inside.map((sample) => ({ t: sample.t, v: sample.y + sample.h / 2 - fitted.h / 2 }));
  const smoothX = smoothSeries(rawX);
  const smoothY = smoothSeries(rawY);
  const span = input.srcOutMs - input.srcInMs;
  const keys: FollowPlan["keys"] = [];
  for (let tMs = 0; tMs < span; tMs += KEY_MS) {
    const sourceT = input.srcInMs + tMs;
    const placed = placeCrop(
      valueAt(smoothX, sourceT),
      valueAt(smoothY, sourceT),
      fitted.w,
      fitted.h,
      input.source,
    );
    keys.push({ tMs, x: placed.x, y: placed.y });
  }
  return {
    w: fitted.w,
    h: fitted.h,
    keys,
    xExpr: holdExpression(keys.map((key) => ({ t: key.tMs / 1000, v: key.x }))),
    yExpr: holdExpression(keys.map((key) => ({ t: key.tMs / 1000, v: key.y }))),
  };
}

export function windowAt(plan: FollowPlan, tMs: number): Crop {
  let chosen = plan.keys[0];
  if (!chosen) return { x: 0, y: 0, w: plan.w, h: plan.h };
  for (const key of plan.keys) {
    if (key.tMs <= tMs) chosen = key;
    else break;
  }
  return { x: chosen.x, y: chosen.y, w: plan.w, h: plan.h };
}

export function sampleBox(samples: FaceSample[], t: number): Box | undefined {
  const ordered = [...samples].sort((a, b) => a.t - b.t);
  const first = ordered[0];
  const last = ordered[ordered.length - 1];
  if (!first || !last) return undefined;
  if (t < first.t - BLUR_HOLD_MS || t > last.t + BLUR_HOLD_MS) return undefined;
  if (t <= first.t) return first;
  if (t >= last.t) return last;
  for (let index = 1; index < ordered.length; index += 1) {
    const right = ordered[index]!;
    const left = ordered[index - 1]!;
    if (t > right.t) continue;
    const span = Math.max(1, right.t - left.t);
    const mix = (t - left.t) / span;
    return {
      x: left.x + (right.x - left.x) * mix,
      y: left.y + (right.y - left.y) * mix,
      w: left.w + (right.w - left.w) * mix,
      h: left.h + (right.h - left.h) * mix,
    };
  }
  return last;
}

/** Contour at time t, interpolated when both neighboring samples have the same point count. */
export function sampleContour(samples: FaceSample[], t: number): Point[] | undefined {
  const ordered = [...samples].sort((a, b) => a.t - b.t);
  const first = ordered[0];
  const last = ordered[ordered.length - 1];
  if (!first || !last) return undefined;
  if (t < first.t - BLUR_HOLD_MS || t > last.t + BLUR_HOLD_MS) return undefined;
  if (t <= first.t) return first.contour ?? nearestContour(ordered, t);
  if (t >= last.t) return last.contour ?? nearestContour(ordered, t);
  for (let index = 1; index < ordered.length; index += 1) {
    const right = ordered[index]!;
    const left = ordered[index - 1]!;
    if (t > right.t) continue;
    const a = left.contour;
    const b = right.contour;
    if (!a || !b || a.length !== b.length) return (t - left.t < right.t - t ? a : b) ?? nearestContour(ordered, t);
    const mix = (t - left.t) / Math.max(1, right.t - left.t);
    return a.map((point, pointIndex) => {
      const other = b[pointIndex]!;
      return {
        x: point.x + (other.x - point.x) * mix,
        y: point.y + (other.y - point.y) * mix,
      };
    });
  }
  return last.contour ?? nearestContour(ordered, t);
}

function nearestContour(samples: FaceSample[], t: number): Point[] | undefined {
  let best: FaceSample | undefined;
  let distance = Number.POSITIVE_INFINITY;
  for (const sample of samples) {
    if (!sample.contour || sample.contour.length < 3) continue;
    const next = Math.abs(sample.t - t);
    if (next < distance) {
      best = sample;
      distance = next;
    }
  }
  if (!best || distance > BLUR_HOLD_MS) return undefined;
  return best.contour;
}

export function mapBox(box: Box, crop: Crop, output: Size): Box {
  const scaleX = output.width / crop.w;
  const scaleY = output.height / crop.h;
  return {
    x: (box.x - crop.x) * scaleX,
    y: (box.y - crop.y) * scaleY,
    w: box.w * scaleX,
    h: box.h * scaleY,
  };
}

export function blurRadius(strength: number, outputHeight: number, projectHeight: number): number {
  return Math.max(1, Math.min(96, Math.round((strength * outputHeight) / projectHeight)));
}

/** Grow a mask so hair, ears, and a missed contour edge stay inside the blur. */
export function dilateMask(pixels: Buffer, width: number, height: number, radius: number): Buffer {
  const span = Math.max(1, Math.round(radius));
  const tmp = Buffer.alloc(pixels.length);
  const out = Buffer.alloc(pixels.length);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let peak = 0;
      for (let dx = -span; dx <= span; dx += 1) {
        const xx = x + dx;
        if (xx < 0 || xx >= width) continue;
        peak = Math.max(peak, pixels[y * width + xx]!);
      }
      tmp[y * width + x] = peak;
    }
  }
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let peak = 0;
      for (let dy = -span; dy <= span; dy += 1) {
        const yy = y + dy;
        if (yy < 0 || yy >= height) continue;
        peak = Math.max(peak, tmp[yy * width + x]!);
      }
      out[y * width + x] = peak;
    }
  }
  return out;
}

/** Soften a hard mask so the blur fades at the edge instead of cutting off. */
export function featherMask(pixels: Buffer, width: number, height: number, radius: number): Buffer {
  const span = Math.max(1, Math.round(radius));
  const tmp = Buffer.alloc(pixels.length);
  const out = Buffer.alloc(pixels.length);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let sum = 0;
      let count = 0;
      for (let dx = -span; dx <= span; dx += 1) {
        const xx = x + dx;
        if (xx < 0 || xx >= width) continue;
        sum += pixels[y * width + xx]!;
        count += 1;
      }
      tmp[y * width + x] = Math.round(sum / count);
    }
  }
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let sum = 0;
      let count = 0;
      for (let dy = -span; dy <= span; dy += 1) {
        const yy = y + dy;
        if (yy < 0 || yy >= height) continue;
        sum += tmp[yy * width + x]!;
        count += 1;
      }
      out[y * width + x] = Math.round(sum / count);
    }
  }
  return out;
}

export function maskLayout(input: {
  project: Project;
  faces: Record<string, FaceIndex>;
  output: Size;
}): { width: number; height: number; frames: MaskShape[][] } {
  const output = input.output;
  const story = videoTrack(input.project);
  const policy = facePolicy(input.project);
  const frames: MaskShape[][] = [];
  if (!story || policy.blur.size === 0) return { width: output.width, height: output.height, frames };

  for (const clip of story.clips) {
    const gap = frameCount(clip.gapBeforeMs, input.project.fps);
    for (let index = 0; index < gap; index += 1) frames.push([]);
    const faceIndex = input.faces[clip.asset];
    const count = frameCount(clipContentMs(clip), input.project.fps);
    const follow = faceIndex && clip.reframe ? planFor(clip, faceIndex, output) : undefined;
    const cover = faceIndex
      ? coverCrop({ width: faceIndex.width, height: faceIndex.height }, output)
      : undefined;
    for (let index = 0; index < count; index += 1) {
      const tMs = ((index * 1000) / input.project.fps) * clip.speed;
      const crop = follow ? windowAt(follow, tMs) : cover;
      if (!faceIndex || !crop) {
        frames.push([]);
        continue;
      }
      const shapes: MaskShape[] = [];
      for (const track of faceIndex.tracks) {
        if (!policy.blur.has(track.id)) continue;
        const sourceT = clip.srcInMs + tMs;
        const contour = sampleContour(track.samples, sourceT);
        const box = sampleBox(track.samples, sourceT);
        if (contour && contour.length >= 3) {
          shapes.push({
            kind: "polygon",
            points: contour.map((point) => ({
              x: ((point.x - crop.x) / crop.w) * output.width,
              y: ((point.y - crop.y) / crop.h) * output.height,
            })),
          });
        }
        if (!box) continue;
        const mapped = mapBox(box, crop, output);
        shapes.push({
          kind: "ellipse",
          x: mapped.x - mapped.w * 0.28,
          y: mapped.y - mapped.h * 0.36,
          w: mapped.w * 1.56,
          h: mapped.h * 1.72,
        });
      }
      frames.push(shapes);
    }
  }
  return { width: output.width, height: output.height, frames };
}

/** Paint, grow, and feather only the face region, then place it on a full frame. */
export function paintBlurFrame(
  width: number,
  height: number,
  shapes: MaskShape[],
  dilate: number,
  feather: number,
  into?: Buffer,
): Buffer {
  const pixels = into ?? Buffer.alloc(width * height);
  pixels.fill(0);
  if (shapes.length === 0) return pixels;
  const pad = Math.max(1, Math.round(dilate)) + 2 * Math.max(1, Math.round(feather)) + 1;
  const box = shapeBounds(shapes, width, height, pad);
  if (!box) return pixels;
  const roiW = box.x1 - box.x0 + 1;
  const roiH = box.y1 - box.y0 + 1;
  const local = shapes.map((shape) => shiftShape(shape, -box.x0, -box.y0));
  const grown = featherMask(dilateMask(paintMask(roiW, roiH, local), roiW, roiH, dilate), roiW, roiH, feather);
  for (let y = 0; y < roiH; y += 1) {
    grown.copy(pixels, (box.y0 + y) * width + box.x0, y * roiW, y * roiW + roiW);
  }
  return pixels;
}

export function paintMask(width: number, height: number, shapes: MaskShape[]): Buffer {
  const pixels = Buffer.alloc(width * height);
  for (const shape of shapes) {
    if (shape.kind === "polygon") {
      paintPolygon(pixels, width, height, shape.points);
      continue;
    }
    const rx = Math.max(1, shape.w / 2);
    const ry = Math.max(1, shape.h / 2);
    const cx = shape.x + shape.w / 2;
    const cy = shape.y + shape.h / 2;
    const x0 = Math.max(0, Math.floor(cx - rx));
    const x1 = Math.min(width - 1, Math.ceil(cx + rx));
    const y0 = Math.max(0, Math.floor(cy - ry));
    const y1 = Math.min(height - 1, Math.ceil(cy + ry));
    for (let y = y0; y <= y1; y += 1) {
      for (let x = x0; x <= x1; x += 1) {
        const nx = (x + 0.5 - cx) / rx;
        const ny = (y + 0.5 - cy) / ry;
        if (nx * nx + ny * ny <= 1) pixels[y * width + x] = 255;
      }
    }
  }
  return pixels;
}

function shapeBounds(
  shapes: MaskShape[],
  width: number,
  height: number,
  pad: number,
): { x0: number; y0: number; x1: number; y1: number } | undefined {
  let x0 = width;
  let y0 = height;
  let x1 = -1;
  let y1 = -1;
  for (const shape of shapes) {
    if (shape.kind === "polygon") {
      for (const point of shape.points) {
        x0 = Math.min(x0, point.x);
        y0 = Math.min(y0, point.y);
        x1 = Math.max(x1, point.x);
        y1 = Math.max(y1, point.y);
      }
      continue;
    }
    x0 = Math.min(x0, shape.x);
    y0 = Math.min(y0, shape.y);
    x1 = Math.max(x1, shape.x + shape.w);
    y1 = Math.max(y1, shape.y + shape.h);
  }
  if (x1 < x0 || y1 < y0) return undefined;
  return {
    x0: Math.max(0, Math.floor(x0) - pad),
    y0: Math.max(0, Math.floor(y0) - pad),
    x1: Math.min(width - 1, Math.ceil(x1) + pad),
    y1: Math.min(height - 1, Math.ceil(y1) + pad),
  };
}

function shiftShape(shape: MaskShape, dx: number, dy: number): MaskShape {
  if (shape.kind === "polygon") {
    return { kind: "polygon", points: shape.points.map((point) => ({ x: point.x + dx, y: point.y + dy })) };
  }
  return { kind: "ellipse", x: shape.x + dx, y: shape.y + dy, w: shape.w, h: shape.h };
}

function paintPolygon(pixels: Buffer, width: number, height: number, points: Point[]): void {
  if (points.length < 3) return;
  const xs = points.map((point) => point.x);
  const ys = points.map((point) => point.y);
  const x0 = Math.max(0, Math.floor(Math.min(...xs)));
  const x1 = Math.min(width - 1, Math.ceil(Math.max(...xs)));
  const y0 = Math.max(0, Math.floor(Math.min(...ys)));
  const y1 = Math.min(height - 1, Math.ceil(Math.max(...ys)));
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      if (inside(points, x + 0.5, y + 0.5)) pixels[y * width + x] = 255;
    }
  }
}

function inside(points: Point[], x: number, y: number): boolean {
  let hit = false;
  for (let index = 0, prev = points.length - 1; index < points.length; prev = index, index += 1) {
    const a = points[index]!;
    const b = points[prev]!;
    const crosses = a.y > y !== b.y > y && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y || 1) + a.x;
    if (crosses) hit = !hit;
  }
  return hit;
}

function planFor(clip: Clip, index: FaceIndex, output: Size): FollowPlan | undefined {
  if (!clip.reframe) return undefined;
  const id = parseFaceRef(clip.reframe.follow);
  const track = index.tracks.find((item) => item.id === id);
  if (!track) return undefined;
  return followPlan({
    source: { width: index.width, height: index.height },
    samples: track.samples,
    srcInMs: clip.srcInMs,
    srcOutMs: clip.srcOutMs,
    output,
    padding: clip.reframe.padding,
  });
}

function frameCount(ms: number, fps: number): number {
  return Math.max(0, Math.round((ms / 1000) * fps));
}

function wholeBox(t: number, box: Box): FaceSample {
  const sample: FaceSample = {
    t,
    x: Math.max(0, Math.round(box.x)),
    y: Math.max(0, Math.round(box.y)),
    w: Math.max(1, Math.round(box.w)),
    h: Math.max(1, Math.round(box.h)),
  };
  if (box.contour && box.contour.length >= 3) {
    sample.contour = box.contour.map((point) => ({
      x: Math.max(0, Math.round(point.x)),
      y: Math.max(0, Math.round(point.y)),
    }));
  }
  return sample;
}

function boxIou(a: Box, b: Box): number {
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.w, b.x + b.w);
  const y1 = Math.min(a.y + a.h, b.y + b.h);
  const overlap = Math.max(0, x1 - x0) * Math.max(0, y1 - y0);
  const union = a.w * a.h + b.w * b.h - overlap;
  return union <= 0 ? 0 : overlap / union;
}

function desiredSize(source: Size, face: Box, aspect: number, padding: number): { w: number; h: number } {
  const needW = Math.max(2, face.w * padding);
  const needH = Math.max(2, face.h * padding);
  let width = needW / Math.max(needH, 1) > aspect ? needW : needH * aspect;
  let height = width / aspect;
  if (width > source.width) {
    width = source.width;
    height = width / aspect;
  }
  if (height > source.height) {
    height = source.height;
    width = height * aspect;
  }
  if (width > source.width) width = source.width;
  return { w: width, h: height };
}

function placeCrop(x: number, y: number, width: number, height: number, source: Size): Crop {
  let w = Math.max(2, Math.round(width / 2) * 2);
  let h = Math.max(2, Math.round(height / 2) * 2);
  const limitW = source.width - (source.width % 2);
  const limitH = source.height - (source.height % 2);
  w = Math.min(w, Math.max(2, limitW));
  h = Math.min(h, Math.max(2, limitH));
  let originX = Math.round(x / 2) * 2;
  let originY = Math.round(y / 2) * 2;
  originX = Math.min(Math.max(0, originX), Math.max(0, limitW - w));
  originY = Math.min(Math.max(0, originY), Math.max(0, limitH - h));
  return { x: originX, y: originY, w, h };
}

function smoothSeries(points: { t: number; v: number }[]): { t: number; v: number }[] {
  const first = points[0];
  if (!first) return [];
  const smoothed = [{ t: first.t, v: first.v }];
  for (let index = 1; index < points.length; index += 1) {
    const prev = smoothed[index - 1]!;
    const next = points[index]!;
    const alpha = 1 - Math.exp(-Math.max(1, next.t - prev.t) / SMOOTH_MS);
    smoothed.push({ t: next.t, v: prev.v + alpha * (next.v - prev.v) });
  }
  return smoothed;
}

function valueAt(points: { t: number; v: number }[], t: number): number {
  const first = points[0];
  const last = points[points.length - 1];
  if (!first || !last) return 0;
  if (t <= first.t) return first.v;
  if (t >= last.t) return last.v;
  for (let index = 1; index < points.length; index += 1) {
    const right = points[index]!;
    const left = points[index - 1]!;
    if (t > right.t) continue;
    const span = right.t - left.t;
    const mix = span === 0 ? 0 : (t - left.t) / span;
    return left.v + (right.v - left.v) * mix;
  }
  return last.v;
}

function holdExpression(keys: { t: number; v: number }[]): string {
  const last = keys[keys.length - 1];
  if (!last) return "0";
  let expr = String(Math.round(last.v));
  for (let index = keys.length - 2; index >= 0; index -= 1) {
    const until = keys[index + 1]!.t;
    expr = `if(lt(t,${until.toFixed(3)}),${Math.round(keys[index]!.v)},${expr})`;
  }
  return expr;
}
