export type PreviewCrop = {
  w: number;
  h: number;
  keys: { tMs: number; x: number; y: number }[];
};

export type PreviewClip = {
  id: string;
  asset: string;
  timelineInMs: number;
  contentInMs: number;
  timelineOutMs: number;
  srcInMs: number;
  srcOutMs: number;
  gain: number;
  speed: number;
  sourceDurationMs: number;
  mediaUrl: string;
  sourceWidth: number;
  sourceHeight: number;
  crop: PreviewCrop | null;
};

export type PreviewFace = {
  id: string;
  assetId: string;
  stillUrl: string | null;
  role: "blur" | "keep" | "open";
  following: boolean;
  samples: { t: number; x: number; y: number; w: number; h: number; contour?: { x: number; y: number }[] }[];
};

export type CaptionStyle = {
  mode: "karaoke";
  font: string;
  size: number;
  color: string;
  highlight: string;
  outline: string;
  align: "top" | "middle" | "bottom";
  margin: number;
};

export type PreviewLine = {
  id: string;
  t0: number;
  t1: number;
  words: { t0: number; t1: number; w: string }[];
};

export type PreviewModel = {
  file: string;
  durationMs: number;
  fps: number;
  size: [number, number];
  issues: { code: string; message: string }[];
  clips: PreviewClip[];
  audio: PreviewClip[];
  lines: PreviewLine[];
  faces: PreviewFace[];
  caption: CaptionStyle | null;
  captionFonts: string[];
  blurStrength: number;
};

export type Selection = {
  kind: "range" | "word" | "face";
  t0?: number;
  t1?: number;
  clipId?: string;
  lineId?: string;
  word?: string;
  face?: string;
  assetId?: string;
};

export type Session = {
  playheadMs: number;
  selection?: Selection | null;
};

export function clock(ms: number): string {
  const clamped = Math.max(0, Math.round(ms));
  const minutes = Math.floor(clamped / 60000);
  const seconds = Math.floor((clamped % 60000) / 1000);
  const tenths = Math.floor((clamped % 1000) / 100);
  return `${minutes}:${String(seconds).padStart(2, "0")}.${tenths}`;
}

export function clipAt(clips: PreviewClip[], ms: number): PreviewClip | undefined {
  return clips.find((clip) => ms >= clip.timelineInMs && ms < clip.timelineOutMs) ?? clips[clips.length - 1];
}

/** Timeline position to a source second. Speed 2 covers twice as much source per second of timeline. */
export function sourceSeconds(clip: PreviewClip, playheadMs: number): number {
  const speed = clip.speed || 1;
  return (clip.srcInMs + Math.max(0, playheadMs - clip.contentInMs) * speed) / 1000;
}

export function timelineFromSource(clip: PreviewClip, currentTimeSec: number): number {
  const speed = clip.speed || 1;
  return clip.contentInMs + (currentTimeSec * 1000 - clip.srcInMs) / speed;
}

/** A face is on screen only when the project names it. An index alone does not. */
export function engagedFaces(faces: PreviewFace[]): PreviewFace[] {
  return faces.filter((face) => face.role !== "open" || face.following);
}

/** Source-time samples mapped onto the timeline, split where the face leaves for more than half a second. */
export function faceSpans(face: PreviewFace, clips: PreviewClip[], durationMs: number): { t0: number; t1: number }[] {
  const points: number[] = [];
  for (const sample of face.samples) {
    for (const clip of clips) {
      if (clip.asset !== face.assetId || sample.t < clip.srcInMs || sample.t >= clip.srcOutMs) continue;
      points.push(clip.contentInMs + (sample.t - clip.srcInMs) / (clip.speed || 1));
    }
  }
  points.sort((a, b) => a - b);
  const spans: { t0: number; t1: number }[] = [];
  let start = points[0];
  let previous = points[0];
  for (const time of points.slice(1)) {
    if (time - previous > 500) {
      spans.push({ t0: start, t1: Math.min(durationMs, previous + 200) });
      start = time;
    }
    previous = time;
  }
  if (start != null && previous != null) spans.push({ t0: start, t1: Math.min(durationMs, previous + 200) });
  return spans;
}

export function cropAt(clip: PreviewClip, playheadMs: number): { x: number; y: number; w: number; h: number } | null {
  const crop = clip.crop;
  const first = crop?.keys[0];
  if (!crop || !first) return null;
  const local = (playheadMs - clip.contentInMs) * (clip.speed || 1);
  let chosen = first;
  for (const key of crop.keys) {
    if (key.tMs <= local) chosen = key;
    else break;
  }
  return { x: chosen.x, y: chosen.y, w: crop.w, h: crop.h };
}
