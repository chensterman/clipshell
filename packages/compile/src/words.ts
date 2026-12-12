import { z } from "zod";

export type IndexedWord = { t0: number; t1: number; w: string };
export type Silence = { t0: number; t1: number };

const wordSchema = z.object({
  t0: z.number().int().nonnegative(),
  t1: z.number().int().positive(),
  w: z.string().min(1),
});

const silenceSchema = z.object({
  t0: z.number().int().nonnegative(),
  t1: z.number().int().positive(),
});

export const wordIndexSchema = z.object({
  assetId: z.string().min(1),
  durationMs: z.number().int().nonnegative(),
  sourceMtimeMs: z.number().int().nonnegative().optional(),
  sourceSize: z.number().int().nonnegative().optional(),
  words: z.array(wordSchema),
  silences: z.array(silenceSchema),
});

export type WordIndex = z.infer<typeof wordIndexSchema>;

type Token = { text: string; from: number; to: number };

const SKIP_TOKEN = /^<\|.*\|>$|^\[[A-Z0-9_ ]+\]$/;

/**
 * Whisper tokens are subwords. A leading space, newline, or ▁ starts a new word.
 * The word keeps the first token's start and the last token's end.
 */
export function tokensToWords(tokens: Token[]): IndexedWord[] {
  const words: IndexedWord[] = [];
  let current: IndexedWord | undefined;
  for (const token of tokens) {
    const raw = token.text.replaceAll("▁", " ");
    if (!raw.trim() || SKIP_TOKEN.test(raw.trim())) continue;
    const boundary = raw.startsWith(" ") || raw.startsWith("\n") || current === undefined;
    const piece = raw.trim();
    if (!piece) continue;
    if (boundary) {
      if (current && current.t1 > current.t0) words.push(current);
      current = { t0: Math.round(token.from), t1: Math.max(Math.round(token.to), Math.round(token.from) + 1), w: piece };
    } else if (current) {
      current.w += piece;
      current.t1 = Math.max(current.t1, Math.round(token.to));
    }
  }
  if (current && current.t1 > current.t0) words.push(current);
  return words;
}

export function wordsFromSegment(text: string, from: number, to: number): IndexedWord[] {
  const parts = text.trim().split(/\s+/).filter((part) => part.length > 0 && !SKIP_TOKEN.test(part));
  if (parts.length === 0 || to <= from) return [];
  const weights = parts.map((part) => part.length);
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  let cursor = Math.round(from);
  const end = Math.round(to);
  return parts.map((word, index) => {
    const duration =
      index === parts.length - 1 ? end - cursor : Math.max(1, Math.round(((end - Math.round(from)) * weights[index]!) / total));
    const next = { t0: cursor, t1: cursor + duration, w: word };
    cursor += duration;
    return next;
  });
}

type JsonToken = { text?: string; offsets?: { from?: number; to?: number } };
type JsonSegment = {
  text?: string;
  offsets?: { from?: number; to?: number };
  tokens?: JsonToken[];
};

export function wordsFromWhisperJson(raw: unknown): IndexedWord[] {
  if (!raw || typeof raw !== "object") return [];
  const record = raw as { transcription?: JsonSegment[]; segments?: JsonSegment[] };
  const segments = record.transcription ?? record.segments ?? [];
  const words: IndexedWord[] = [];
  for (const segment of segments) {
    const tokens = (segment.tokens ?? [])
      .map((token) => ({
        text: token.text ?? "",
        from: token.offsets?.from ?? 0,
        to: token.offsets?.to ?? 0,
      }))
      .filter((token) => token.text.length > 0);
    if (tokens.length > 0) {
      words.push(...tokensToWords(tokens));
      continue;
    }
    const from = segment.offsets?.from ?? 0;
    const to = segment.offsets?.to ?? from;
    words.push(...wordsFromSegment(segment.text ?? "", from, to));
  }
  return words;
}

export function silencesFromFfmpegLog(log: string, durationMs: number): Silence[] {
  const silences: Silence[] = [];
  let open: number | undefined;
  for (const line of log.split("\n")) {
    const start = /silence_start:\s*([0-9.]+)/.exec(line);
    if (start?.[1]) {
      open = Math.round(Number(start[1]) * 1000);
      continue;
    }
    const end = /silence_end:\s*([0-9.]+)/.exec(line);
    if (end?.[1] && open !== undefined) {
      const t1 = Math.round(Number(end[1]) * 1000);
      if (t1 > open) silences.push({ t0: open, t1 });
      open = undefined;
    }
  }
  if (open !== undefined && durationMs > open) silences.push({ t0: open, t1: durationMs });
  return silences;
}
