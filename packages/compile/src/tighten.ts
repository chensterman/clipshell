import { clipSpanMs, isVideoTrack, type Clip, type Project } from "@clipshell/schema";
import type { Silence, WordIndex } from "./words.ts";

const FILLER = /^(u+h+|u+m+|e+r+|a+h+|h+m+|m+)$/i;
const MIN_PIECE_MS = 120;

export type TightenOptions = {
  minSilenceMs?: number;
  padMs?: number;
};

type Span = { t0: number; t1: number };

export function tightenProject(
  project: Project,
  indexes: Record<string, WordIndex>,
  options: TightenOptions = {},
): Project {
  const minSilenceMs = options.minSilenceMs ?? 400;
  const padMs = options.padMs ?? 80;
  const story = project.tracks.find(isVideoTrack);
  if (!story) return project;

  const clips: Clip[] = [];
  for (const clip of story.clips) {
    const index = indexes[clip.asset];
    const drops = mergeSpans([
      ...(index?.silences ?? []).flatMap((silence) => silenceDrop(silence, clip, minSilenceMs, padMs)),
      ...(index?.words ?? []).flatMap((word) => fillerDrop(word, clip)),
    ]);
    let regions: Span[] = [{ t0: clip.srcInMs, t1: clip.srcOutMs }];
    for (const drop of drops) regions = regions.flatMap((region) => subtractSpan(region, drop));
    const pieces = regions.filter((region) => region.t1 - region.t0 >= MIN_PIECE_MS);
    pieces.forEach((piece, indexNumber) => {
      const unchanged = pieces.length === 1 && piece.t0 === clip.srcInMs && piece.t1 === clip.srcOutMs;
      clips.push({
        id: unchanged ? clip.id : `${clip.id}-${indexNumber + 1}`,
        asset: clip.asset,
        srcInMs: piece.t0,
        srcOutMs: piece.t1,
        gapBeforeMs: clips.length === 0 ? clip.gapBeforeMs : 0,
        gain: clip.gain,
        speed: clip.speed,
        ...(clip.reframe ? { reframe: clip.reframe } : {}),
      });
    });
  }

  return {
    ...project,
    tracks: project.tracks.map((track) => (track.kind === "video" ? { ...track, clips } : track)),
  };
}

function silenceDrop(silence: Silence, clip: Clip, minSilenceMs: number, padMs: number): Span[] {
  const t0 = Math.max(silence.t0, clip.srcInMs);
  const t1 = Math.min(silence.t1, clip.srcOutMs);
  if (t1 - t0 < minSilenceMs) return [];
  const innerT0 = t0 + padMs;
  const innerT1 = t1 - padMs;
  if (innerT1 - innerT0 < 40) return [{ t0, t1 }];
  return [{ t0: innerT0, t1: innerT1 }];
}

function fillerDrop(word: { t0: number; t1: number; w: string }, clip: Clip): Span[] {
  const bare = word.w.replace(/[^a-z]/gi, "");
  if (!FILLER.test(bare)) return [];
  const t0 = Math.max(word.t0, clip.srcInMs);
  const t1 = Math.min(word.t1, clip.srcOutMs);
  if (t1 <= t0) return [];
  return [{ t0, t1 }];
}

function mergeSpans(spans: Span[]): Span[] {
  const sorted = [...spans].sort((a, b) => a.t0 - b.t0);
  const merged: Span[] = [];
  for (const span of sorted) {
    const last = merged[merged.length - 1];
    if (last && span.t0 <= last.t1) last.t1 = Math.max(last.t1, span.t1);
    else merged.push({ ...span });
  }
  return merged;
}

function subtractSpan(region: Span, cut: Span): Span[] {
  if (cut.t1 <= region.t0 || cut.t0 >= region.t1) return [region];
  const parts: Span[] = [];
  if (cut.t0 > region.t0) parts.push({ t0: region.t0, t1: Math.min(cut.t0, region.t1) });
  if (cut.t1 < region.t1) parts.push({ t0: Math.max(cut.t1, region.t0), t1: region.t1 });
  return parts;
}

export function clipKeptMs(clips: Clip[]): number {
  return clips.reduce((sum, clip) => sum + clipSpanMs(clip), 0);
}
