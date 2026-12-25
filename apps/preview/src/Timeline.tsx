import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { clipAt, clock, faceSpans, type PreviewClip, type PreviewFace, type PreviewLine, type Selection } from "./types.ts";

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

const MIN_CLIP_MS = 100;

type ClipEdit = {
  id: string;
  srcInMs?: number;
  srcOutMs?: number;
  gapBeforeMs?: number;
  gain?: number;
  speed?: number;
};

type Draft = { id: string; srcIn: number; srcOut: number; gapBefore: number };

export function shownClips(clips: PreviewClip[], draft: Draft | null): PreviewClip[] {
  if (!draft) return clips;
  let shift = 0;
  return clips.map((clip) => {
    const timelineInMs = clip.timelineInMs + shift;
    if (clip.id !== draft.id) {
      if (shift === 0) return clip;
      return { ...clip, timelineInMs, contentInMs: clip.contentInMs + shift, timelineOutMs: clip.timelineOutMs + shift };
    }
    const speed = clip.speed || 1;
    const content = Math.max(1, Math.round((draft.srcOut - draft.srcIn) / speed));
    const contentInMs = timelineInMs + draft.gapBefore;
    const timelineOutMs = contentInMs + content;
    shift += timelineOutMs - (clip.timelineOutMs + shift);
    return { ...clip, timelineInMs, contentInMs, timelineOutMs, srcInMs: draft.srcIn, srcOutMs: draft.srcOut };
  });
}

export function Timeline(props: {
  durationMs: number;
  playheadMs: number;
  clips: PreviewClip[];
  audio: PreviewClip[];
  lines: PreviewLine[];
  faces: PreviewFace[];
  selection: Selection | null;
  onSeek: (ms: number) => void;
  onRange: (t0: number, t1: number, playheadMs: number, clipId?: string) => void;
  onWord: (lineId: string, word: string, t0: number, t1: number) => void;
  onFace: (face: PreviewFace, t0: number, t1: number) => void;
  onClip: (patch: ClipEdit) => void;
}) {
  const drag = useRef<{ startMs: number; startX: number; dragged: boolean } | null>(null);
  const suppressClick = useRef(false);
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const duration = Math.max(props.durationMs, 1);
  const viewRef = useRef({ span: duration, start: 0 });
  const pendingStart = useRef<number | null>(null);
  const [spanMs, setSpanMs] = useState(duration);
  const [viewportPx, setViewportPx] = useState(0);
  const [draft, setDraft] = useState<Draft | null>(null);
  const clips = shownClips(props.clips, draft);
  const audio = shownClips(props.audio ?? [], draft);
  const open = clipAt(clips, props.playheadMs) ?? clipAt(audio, props.playheadMs) ?? null;

  useEffect(() => {
    if (!draft) return;
    const clip = [...props.clips, ...(props.audio ?? [])].find((item) => item.id === draft.id);
    if (!clip) return;
    const gap = clip.contentInMs - clip.timelineInMs;
    if (clip.srcInMs === draft.srcIn && clip.srcOutMs === draft.srcOut && gap === draft.gapBefore) setDraft(null);
  }, [props.clips, props.audio, draft]);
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

  useEffect(() => {
    if (fitted) return;
    const view = viewRef.current;
    const margin = view.span * 0.08;
    if (props.playheadMs >= view.start + margin && props.playheadMs <= view.start + view.span - margin) return;
    const nextStart = clampStart(props.playheadMs - view.span * 0.2, view.span, duration);
    if (Math.abs(nextStart - view.start) < 1) return;
    show(view.span, nextStart);
  }, [props.playheadMs, fitted, duration]);

  return (
    <div className="track">
    <div className="track-tools">
      {open ? (
        <ClipMeters clip={open} onClip={props.onClip} />
      ) : <span />}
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
        if ((event.target as HTMLElement).closest(".trim")) return;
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
    >
      <div className="lane clips">
        {clips.map((clip) => (
          <ClipBlock
            key={clip.id}
            clip={clip}
            open={open?.id === clip.id}
            place={place(clip.timelineInMs, clip.timelineOutMs)}
            onTrim={(next) => {
              suppressClick.current = true;
              setDraft(next);
            }}
            onTrimEnd={(next) => {
              setDraft(next);
              props.onClip({ id: next.id, srcInMs: next.srcIn, srcOutMs: next.srcOut, gapBeforeMs: next.gapBefore });
            }}
            spanMs={spanMs}
            viewportPx={viewportPx}
          />
        ))}
        {props.selection?.kind === "range" && props.selection.t0 != null && props.selection.t1 != null ? (
          <div className="range" style={place(props.selection.t0, props.selection.t1)} />
        ) : null}
      </div>
      {audio.length > 0 ? (
        <div className="lane audio">
          {audio.map((clip) => (
            <ClipBlock
              key={clip.id}
              clip={clip}
              open={open?.id === clip.id}
              place={place(clip.timelineInMs, clip.timelineOutMs)}
              onTrim={(next) => {
                suppressClick.current = true;
                setDraft(next);
              }}
              onTrimEnd={(next) => {
                setDraft(next);
                props.onClip({ id: next.id, srcInMs: next.srcIn, srcOutMs: next.srcOut, gapBeforeMs: next.gapBefore });
              }}
              spanMs={spanMs}
              viewportPx={viewportPx}
            />
          ))}
        </div>
      ) : null}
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
            faceSpans(face, clips, props.durationMs).map((span) => {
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

function ClipBlock(props: {
  clip: PreviewClip;
  open: boolean;
  place: { left: string; width: string };
  spanMs: number;
  viewportPx: number;
  onTrim: (draft: Draft) => void;
  onTrimEnd: (draft: Draft) => void;
}) {
  function down(event: ReactPointerEvent<HTMLButtonElement>, edge: "in" | "out") {
    event.stopPropagation();
    event.preventDefault();
    const clip = props.clip;
    const origin = {
      id: clip.id,
      srcIn: clip.srcInMs,
      srcOut: clip.srcOutMs,
      gap: clip.contentInMs - clip.timelineInMs,
      speed: clip.speed || 1,
      limit: Math.max(clip.srcOutMs, clip.sourceDurationMs || clip.srcOutMs),
      timelineIn: clip.timelineInMs,
      contentIn: clip.contentInMs,
      timelineOut: clip.timelineOutMs,
      x: event.clientX,
    };
    const update = (clientX: number) => edgeDraft(edge, origin, clientX - origin.x, props.spanMs, props.viewportPx);
    const move = (ev: PointerEvent) => props.onTrim(update(ev.clientX));
    const up = (ev: PointerEvent) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      props.onTrimEnd(update(ev.clientX));
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }

  return (
    <div className={props.open ? "segment on" : "segment"} style={props.place}>
      <span className="segment-body">{props.clip.id}</span>
      <button type="button" className="trim left" aria-label={`Trim the start of ${props.clip.id}`} onPointerDown={(event) => down(event, "in")} />
      <button type="button" className="trim right" aria-label={`Trim the end of ${props.clip.id}`} onPointerDown={(event) => down(event, "out")} />
    </div>
  );
}

function edgeDraft(
  edge: "in" | "out",
  origin: { id: string; srcIn: number; srcOut: number; gap: number; speed: number; limit: number; timelineIn: number; contentIn: number; timelineOut: number },
  dx: number,
  spanMs: number,
  viewportPx: number,
): Draft {
  const dMs = (dx * spanMs) / Math.max(viewportPx, 1);
  if (edge === "out") {
    let srcOut = Math.round(origin.srcOut + dMs * origin.speed);
    srcOut = Math.min(origin.limit, Math.max(origin.srcIn + MIN_CLIP_MS, srcOut));
    return { id: origin.id, srcIn: origin.srcIn, srcOut, gapBefore: origin.gap };
  }
  const minContent = MIN_CLIP_MS / origin.speed;
  let pointer = origin.contentIn + dMs;
  pointer = Math.min(origin.timelineOut - minContent, Math.max(origin.timelineIn, pointer));
  let srcIn = Math.round(origin.srcOut - (origin.timelineOut - pointer) * origin.speed);
  srcIn = Math.max(0, Math.min(origin.srcOut - MIN_CLIP_MS, srcIn));
  const content = Math.max(1, Math.round((origin.srcOut - srcIn) / origin.speed));
  const gapBefore = Math.max(0, Math.round(origin.timelineOut - content - origin.timelineIn));
  return { id: origin.id, srcIn, srcOut: origin.srcOut, gapBefore };
}

function ClipMeters(props: { clip: PreviewClip; onClip: (patch: ClipEdit) => void }) {
  const [gain, setGain] = useState(props.clip.gain);
  const [speed, setSpeed] = useState(props.clip.speed);
  const timer = useRef(0);
  useEffect(() => {
    setGain(props.clip.gain);
    setSpeed(props.clip.speed);
  }, [props.clip.id, props.clip.gain, props.clip.speed]);

  function send(patch: ClipEdit) {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => props.onClip(patch), 80);
  }

  return (
    <div className="clip-meters">
      <span>{props.clip.id}</span>
      <label>
        Gain
        <input
          type="range"
          min={0}
          max={4}
          step={0.05}
          value={gain}
          aria-label="Gain"
          onChange={(event) => {
            const value = Number(event.target.value);
            setGain(value);
            send({ id: props.clip.id, gain: value });
          }}
        />
        <span>{gain.toFixed(2)}{gain === 1 ? " original" : ""}</span>
      </label>
      <label>
        Speed
        <input
          type="range"
          min={0.5}
          max={2}
          step={0.05}
          value={speed}
          aria-label="Speed"
          onChange={(event) => {
            const value = Number(event.target.value);
            setSpeed(value);
            send({ id: props.clip.id, speed: value });
          }}
        />
        <span>{speed.toFixed(2)}{speed === 1 ? " original" : ""}</span>
      </label>
    </div>
  );
}
