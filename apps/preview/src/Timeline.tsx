import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { clock, faceSpans, type PreviewClip, type PreviewFace, type PreviewLine, type Selection } from "./types.ts";

/** Closest the timeline will zoom: about a couple of seconds across the strip, enough to read a word. */
const MIN_SPAN_MS = 2000;

export function clampSpan(spanMs: number, durationMs: number): number {
  const min = Math.min(durationMs, MIN_SPAN_MS);
  return Math.min(durationMs, Math.max(min, spanMs));
}

export function clampStart(startMs: number, spanMs: number, durationMs: number): number {
  return Math.min(Math.max(0, startMs), Math.max(0, durationMs - spanMs));
}

const LABEL_PAD_PX = 16;
const LABEL_CHAR_PX = 7;
/** Once a phrase is this wide, the next caption line starts a new one. */
const MIN_PHRASE_PX = 120;
const TARGET_PHRASE_PX = 200;
const PHRASE_PAUSE_MS = 400;

/** A line opens into words when each word is wide enough to hold its letters. */
export function lineReadsAsWords(words: { t0: number; t1: number; w: string }[], pxPerMs: number): boolean {
  if (words.length === 0 || pxPerMs <= 0) return false;
  return words.every((word) => (word.t1 - word.t0) * pxPerMs >= LABEL_PAD_PX + word.w.length * LABEL_CHAR_PX);
}

function endsSentence(word: string): boolean {
  return /[.!?]["')\]]*$/.test(word);
}

type TaggedWord = { t0: number; t1: number; w: string; lineId: string; lineStart: boolean };

/**
 * Phrases follow the zoom. Zoomed out, words join through a sentence.
 * Zoomed in, the next caption line breaks off once the phrase is wide enough to read, then into words.
 */
export function phraseGroups(lines: PreviewLine[], pxPerMs: number): PreviewLine[] {
  if (pxPerMs <= 0) return lines;
  const words: TaggedWord[] = lines.flatMap((line) =>
    line.words.map((word, index) => ({ ...word, lineId: line.id, lineStart: index === 0 })),
  );
  const groups: PreviewLine[] = [];
  let current: TaggedWord[] = [];
  const flush = () => {
    const first = current[0];
    const last = current[current.length - 1];
    if (!first || !last) return;
    const ids = [...new Set(current.map((word) => word.lineId))];
    groups.push({
      id: `${ids.join("+")}:${first.t0}`,
      t0: first.t0,
      t1: last.t1,
      words: current.map(({ t0, t1, w }) => ({ t0, t1, w })),
    });
    current = [];
  };
  for (const word of words) {
    const first = current[0];
    const prev = current[current.length - 1];
    if (first && prev) {
      const width = (prev.t1 - first.t0) * pxPerMs;
      const pause = word.t0 - prev.t1;
      const sentence = endsSentence(prev.w) && width >= MIN_PHRASE_PX;
      const room = word.lineStart && width >= TARGET_PHRASE_PX;
      if (pause >= PHRASE_PAUSE_MS || sentence || room) flush();
    }
    current.push(word);
  }
  flush();
  return groups;
}

export function Timeline(props: {
  durationMs: number;
  playheadMs: number;
  clips: PreviewClip[];
  lines: PreviewLine[];
  faces: PreviewFace[];
  selection: Selection | null;
  onSeek: (ms: number) => void;
  onRange: (t0: number, t1: number, playheadMs: number) => void;
  onWord: (lineId: string, word: string, t0: number, t1: number) => void;
  onFace: (face: PreviewFace, t0: number, t1: number) => void;
}) {
  const drag = useRef<{ startMs: number; startX: number; dragged: boolean } | null>(null);
  const suppressClick = useRef(false);
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const duration = Math.max(props.durationMs, 1);
  const viewRef = useRef({ span: duration, start: 0 });
  const pendingStart = useRef<number | null>(null);
  const [spanMs, setSpanMs] = useState(duration);
  const [viewportPx, setViewportPx] = useState(0);
  const seenDuration = useRef(duration);
  if (seenDuration.current !== duration) {
    const previous = seenDuration.current;
    seenDuration.current = duration;
    const wasFit = viewRef.current.span >= previous - 1;
    const span = wasFit ? duration : clampSpan(viewRef.current.span, duration);
    const start = clampStart(viewRef.current.start, span, duration);
    viewRef.current = { span, start };
    pendingStart.current = start;
    if (span !== spanMs) setSpanMs(span);
  }
  const fitted = spanMs >= duration - 1;

  function show(span: number, start: number) {
    const nextSpan = clampSpan(span, duration);
    const nextStart = clampStart(start, nextSpan, duration);
    viewRef.current = { span: nextSpan, start: nextStart };
    pendingStart.current = nextStart;
    setSpanMs(nextSpan);
  }

  function fit() {
    show(duration, 0);
  }

  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      const rect = el.getBoundingClientRect();
      if (rect.width === 0) return;
      let deltaX = event.deltaX;
      let deltaY = event.deltaY;
      if (event.deltaMode === 1) {
        deltaX *= 16;
        deltaY *= 16;
      } else if (event.deltaMode === 2) {
        deltaX *= rect.width;
        deltaY *= rect.height;
      }
      const pinch = event.ctrlKey || event.metaKey;
      const pan = !pinch && (event.shiftKey || Math.abs(deltaX) > Math.abs(deltaY));
      event.preventDefault();
      const view = viewRef.current;
      if (pan) {
        const delta = (event.shiftKey ? deltaY : deltaX);
        const start = clampStart(view.start + (delta / rect.width) * view.span, view.span, duration);
        viewRef.current = { ...view, start };
        el.scrollLeft = (start / duration) * el.scrollWidth;
        return;
      }
      const anchor = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
      const time = view.start + anchor * view.span;
      const span = clampSpan(view.span * Math.exp(deltaY * 0.002), duration);
      show(span, time - anchor * span);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [duration]);

  function msFrom(event: ReactPointerEvent<HTMLDivElement>): number {
    const bounds = event.currentTarget.getBoundingClientRect();
    const ratio = bounds.width === 0 ? 0 : (event.clientX - bounds.left) / bounds.width;
    return Math.round(Math.min(1, Math.max(0, ratio)) * props.durationMs);
  }

  function place(startMs: number, endMs: number): { left: string; width: string } {
    const left = (startMs / duration) * 100;
    const width = (Math.max(0, endMs - startMs) / duration) * 100;
    return {
      left: `calc(${left}% + 2px)`,
      width: `max(4px, calc(${width}% - 4px))`,
    };
  }

  useLayoutEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const measure = () => setViewportPx(el.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const el = scrollerRef.current;
    const start = pendingStart.current;
    if (!el || start == null) return;
    pendingStart.current = null;
    el.scrollLeft = (start / duration) * el.scrollWidth;
  }, [spanMs, duration]);

  return (
    <div className="track">
    <div className="track-tools">
      <button type="button" className="fit" onClick={fit} disabled={fitted}>Fit</button>
    </div>
    <div
      className="scroller"
      ref={scrollerRef}
      onScroll={(event) => {
        const el = event.currentTarget;
        if (pendingStart.current != null) return;
        const start = (el.scrollLeft / Math.max(el.scrollWidth, 1)) * duration;
        viewRef.current = { ...viewRef.current, start };
      }}
    >
    <div
      style={{ width: fitted ? "100%" : `${(duration / spanMs) * 100}%` }}
      className="strip"
      role="slider"
      tabIndex={0}
      aria-label="Playhead"
      aria-valuemin={0}
      aria-valuemax={props.durationMs}
      aria-valuenow={Math.round(props.playheadMs)}
      aria-valuetext={clock(props.playheadMs)}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        const ms = msFrom(event);
        drag.current = { startMs: ms, startX: event.clientX, dragged: false };
      }}
      onPointerMove={(event) => {
        const state = drag.current;
        if (!state) return;
        if (Math.abs(event.clientX - state.startX) > 3) state.dragged = true;
        if (!state.dragged) return;
        const ms = msFrom(event);
        if (event.shiftKey) props.onRange(Math.min(state.startMs, ms), Math.max(state.startMs, ms), ms);
        else props.onSeek(ms);
      }}
      onDoubleClick={(event) => {
        if ((event.target as HTMLElement).closest("button")) return;
        fit();
      }}
      onPointerUp={(event) => {
        const state = drag.current;
        drag.current = null;
        if (!state?.dragged) {
          const hit = (event.target as HTMLElement).closest("button");
          if (!hit) props.onSeek(msFrom(event));
          return;
        }
        suppressClick.current = true;
      }}
      onKeyDown={(event) => {
        const step = event.shiftKey ? 1000 : 100;
        if (event.key === "ArrowRight") props.onSeek(Math.min(props.durationMs, props.playheadMs + step));
        if (event.key === "ArrowLeft") props.onSeek(Math.max(0, props.playheadMs - step));
      }}
    >
      <div className="lane clips">
        {props.clips.map((clip) => (
          <button
            key={clip.id}
            type="button"
            className="segment"
            style={place(clip.timelineInMs, clip.timelineOutMs)}
            onClick={() => {
              if (suppressClick.current) {
                suppressClick.current = false;
                return;
              }
              props.onRange(clip.contentInMs, clip.timelineOutMs, clip.contentInMs);
            }}
          >
            {clip.id}
          </button>
        ))}
        {props.selection?.kind === "range" && props.selection.t0 != null && props.selection.t1 != null ? (
          <div className="range" style={place(props.selection.t0, props.selection.t1)} />
        ) : null}
      </div>
      {props.lines.some((line) => line.words.length > 0) ? (
      <div className="lane words">
        {phraseGroups(props.lines, viewportPx / Math.max(spanMs, 1)).flatMap((line) => {
          const pxPerMs = viewportPx / Math.max(spanMs, 1);
          if (!lineReadsAsWords(line.words, pxPerMs)) {
            const phrase = line.words.map((word) => word.w).join(" ");
            const on = props.playheadMs >= line.t0 && props.playheadMs < line.t1;
            const selected = props.selection?.kind === "word" && props.selection.lineId === line.id;
            return (
              <button
                key={line.id}
                type="button"
                className={on || selected ? "phrase on" : "phrase"}
                style={place(line.t0, line.t1)}
                aria-pressed={selected}
                onClick={() => {
                  if (suppressClick.current) {
                    suppressClick.current = false;
                    return;
                  }
                  const first = line.words[0];
                  if (!first) return;
                  props.onWord(line.id, phrase, line.t0, line.t1);
                }}
              >
                {phrase}
              </button>
            );
          }
          return line.words.map((word) => {
            const on = props.playheadMs >= word.t0 && props.playheadMs < word.t1;
            const selected = props.selection?.kind === "word" && props.selection.lineId === line.id && props.selection.t0 === word.t0;
            return (
              <button
                key={`${line.id}-${word.t0}`}
                type="button"
                className={on || selected ? "tick on" : "tick"}
                style={place(word.t0, word.t1)}
                aria-pressed={selected}
                onClick={() => {
                  if (suppressClick.current) {
                    suppressClick.current = false;
                    return;
                  }
                  props.onWord(line.id, word.w, word.t0, word.t1);
                }}
              >
                {word.w}
              </button>
            );
          });
        })}
      </div>
      ) : null}
      {props.faces.length > 0 ? (
        <div className="lane faces">
          {props.faces.flatMap((face) =>
            faceSpans(face, props.clips, props.durationMs).map((span) => {
              const selected = props.selection?.kind === "face" && props.selection.face === face.id && props.selection.t0 === span.t0;
              return (
                <button
                  key={`${face.assetId}-${face.id}-${span.t0}`}
                  type="button"
                  className={selected ? `face-span ${face.role} on` : `face-span ${face.role}`}
                  style={place(span.t0, span.t1)}
                  aria-pressed={selected}
                  onClick={() => {
                    if (suppressClick.current) {
                      suppressClick.current = false;
                      return;
                    }
                    props.onFace(face, span.t0, span.t1);
                  }}
                >
                  {face.stillUrl ? <img src={face.stillUrl} alt="" /> : null}
                  <span>{face.id}</span>
                </button>
              );
            }),
          )}
        </div>
      ) : null}
      <div className="playhead" style={{ left: `${(props.playheadMs / duration) * 100}%` }} />
    </div>
    </div>
    </div>
  );
}
