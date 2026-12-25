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
  indexes: { assetId: string; words: boolean; faces: boolean }[];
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

/** One line the page can show, and a millisecond note the agent can read. */
export function selectionReadout(playheadMs: number, clipId: string | undefined, selection: Selection | null): { label: string; handoff: string } {
  const labelParts = [`Playhead ${clock(playheadMs)}`];
  const handoffParts = [`playheadMs ${Math.round(playheadMs)}`];
  if (clipId) {
    labelParts.push(`clip ${clipId}`);
    handoffParts.push(`clip ${clipId}`);
  }
  if (selection?.kind === "word") {
    labelParts.push(`word “${selection.word ?? ""}”`);
    handoffParts.push(`word ${selection.word ?? ""} t0 ${selection.t0 ?? playheadMs} t1 ${selection.t1 ?? playheadMs}${selection.lineId ? ` line ${selection.lineId}` : ""}`);
  } else if (selection?.kind === "face") {
    labelParts.push(selection.face ?? "face");
    handoffParts.push(`face ${selection.face ?? ""} t0 ${selection.t0 ?? playheadMs} t1 ${selection.t1 ?? playheadMs}`);
  } else if (selection?.kind === "range" && selection.t0 != null && selection.t1 != null) {
    labelParts.push(`range ${clock(selection.t0)}–${clock(selection.t1)}`);
    handoffParts.push(`range t0 ${selection.t0} t1 ${selection.t1}`);
  }
  return { label: labelParts.join(" · "), handoff: handoffParts.join("\n") };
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

/** Source-time samples mapped onto the timeline, split where the face leaves for more than half a second. */
export function facePresence(face: PreviewFace, clips: PreviewClip[], durationMs: number): { t0: number; t1: number; durationMs: number } | null {
  const spans = faceSpans(face, clips, durationMs);
  const first = spans[0];
  const last = spans[spans.length - 1];
  if (!first || !last) return null;
  return {
    t0: first.t0,
    t1: last.t1,
    durationMs: spans.reduce((sum, span) => sum + Math.max(0, span.t1 - span.t0), 0),
  };
}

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
