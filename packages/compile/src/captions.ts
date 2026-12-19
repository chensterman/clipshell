import {
  captionStyleSchema,
  isCaptionTrack,
  isVideoTrack,
  type CaptionLine,
  type CaptionWord,
  type Project,
} from "@clipshell/schema";
import type { WordIndex } from "./words.ts";

const MAX_WORDS = 4;
const MAX_CHARS = 28;
const PAUSE_MS = 350;

export function mapWordsToTimeline(project: Project, indexes: Record<string, WordIndex>): CaptionWord[] {
  const story = project.tracks.find(isVideoTrack);
  if (!story) return [];
  let cursor = 0;
  const mapped: CaptionWord[] = [];
  for (const clip of story.clips) {
    const start = cursor + clip.gapBeforeMs;
    const span = Math.max(1, Math.round((clip.srcOutMs - clip.srcInMs) / clip.speed));
    cursor += clip.gapBeforeMs + span;
    const index = indexes[clip.asset];
    if (!index) continue;
    for (const word of index.words) {
      const mid = (word.t0 + word.t1) / 2;
      if (mid < clip.srcInMs || mid >= clip.srcOutMs) continue;
      const t0 = start + Math.max(0, (word.t0 - clip.srcInMs) / clip.speed);
      const t1 = start + Math.min(span, (word.t1 - clip.srcInMs) / clip.speed);
      if (t1 <= t0) continue;
      mapped.push({ t0: Math.round(t0), t1: Math.round(t1), w: word.w });
    }
  }
  return mapped;
}

export function groupCaptionLines(words: CaptionWord[]): CaptionLine[] {
  const lines: CaptionLine[] = [];
  let current: CaptionWord[] = [];
  const flush = () => {
    if (current.length === 0) return;
    lines.push({ id: `l${lines.length + 1}`, words: current });
    current = [];
  };
  for (const word of words) {
    const previous = current[current.length - 1];
    const text = [...current.map((item) => item.w), word.w].join(" ");
    const pause = previous ? word.t0 - previous.t1 : 0;
    if (current.length > 0 && (current.length >= MAX_WORDS || text.length > MAX_CHARS || pause >= PAUSE_MS)) flush();
    current.push(word);
  }
  flush();
  return lines;
}

export function withCaptions(project: Project, indexes: Record<string, WordIndex>): Project {
  const lines = groupCaptionLines(mapWordsToTimeline(project, indexes));
  const previous = project.tracks.find(isCaptionTrack);
  return {
    ...project,
    tracks: [
      ...project.tracks.filter((track) => !isCaptionTrack(track)),
      { id: previous?.id ?? "captions", kind: "caption", style: previous?.style ?? captionStyleSchema.parse({}), lines },
    ],
  };
}
