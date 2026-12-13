import { useRef, type PointerEvent as ReactPointerEvent } from "react";
import { clock, type PreviewClip, type PreviewLine, type Selection } from "./types.ts";

export function Timeline(props: {
  durationMs: number;
  playheadMs: number;
  clips: PreviewClip[];
  lines: PreviewLine[];
  selection: Selection | null;
  onSeek: (ms: number) => void;
  onRange: (t0: number, t1: number, playheadMs: number) => void;
  onWord: (lineId: string, word: string, t0: number, t1: number) => void;
}) {
  const drag = useRef<{ startMs: number; startX: number; dragged: boolean } | null>(null);
  const duration = Math.max(props.durationMs, 1);

  function msFrom(event: ReactPointerEvent<HTMLDivElement>): number {
    const bounds = event.currentTarget.getBoundingClientRect();
    const ratio = bounds.width === 0 ? 0 : (event.clientX - bounds.left) / bounds.width;
    return Math.round(Math.min(1, Math.max(0, ratio)) * props.durationMs);
  }

  return (
    <div className="transport">
      <div className="ruler">
        {props.clips.map((clip) => (
          <button
            key={clip.id}
            type="button"
            className="segment"
            style={{
              left: `${(clip.timelineInMs / duration) * 100}%`,
              width: `${((clip.timelineOutMs - clip.timelineInMs) / duration) * 100}%`,
            }}
            onClick={() => props.onRange(clip.contentInMs, clip.timelineOutMs, clip.contentInMs)}
          >
            {clip.id}
          </button>
        ))}
        {props.selection?.kind === "range" && props.selection.t0 != null && props.selection.t1 != null ? (
          <div
            className="range"
            style={{
              left: `${(props.selection.t0 / duration) * 100}%`,
              width: `${((props.selection.t1 - props.selection.t0) / duration) * 100}%`,
            }}
          />
        ) : null}
        <div
          className="scrub"
          role="slider"
          tabIndex={0}
          aria-label="Playhead"
          aria-valuemin={0}
          aria-valuemax={props.durationMs}
          aria-valuenow={Math.round(props.playheadMs)}
          aria-valuetext={clock(props.playheadMs)}
          onPointerDown={(event) => {
            event.currentTarget.setPointerCapture(event.pointerId);
            const ms = msFrom(event);
            drag.current = { startMs: ms, startX: event.clientX, dragged: false };
            props.onSeek(ms);
          }}
          onPointerMove={(event) => {
            const state = drag.current;
            if (!state) return;
            if (Math.abs(event.clientX - state.startX) > 4) state.dragged = true;
            const ms = msFrom(event);
            if (state.dragged) props.onRange(Math.min(state.startMs, ms), Math.max(state.startMs, ms), ms);
            else props.onSeek(ms);
          }}
          onPointerUp={() => {
            drag.current = null;
          }}
          onKeyDown={(event) => {
            const step = event.shiftKey ? 1000 : 100;
            if (event.key === "ArrowRight") props.onSeek(Math.min(props.durationMs, props.playheadMs + step));
            if (event.key === "ArrowLeft") props.onSeek(Math.max(0, props.playheadMs - step));
          }}
        >
          <div className="playhead" style={{ left: `${(props.playheadMs / duration) * 100}%` }} />
        </div>
      </div>
      <div className="words">
        {props.lines.flatMap((line) =>
          line.words.map((word) => (
            <button
              key={`${line.id}-${word.t0}`}
              type="button"
              className={props.playheadMs >= word.t0 && props.playheadMs < word.t1 ? "tick on" : "tick"}
              style={{ left: `${(word.t0 / duration) * 100}%` }}
              aria-pressed={props.selection?.kind === "word" && props.selection.lineId === line.id && props.selection.t0 === word.t0}
              onClick={() => props.onWord(line.id, word.w, word.t0, word.t1)}
            >
              {word.w}
            </button>
          )),
        )}
      </div>
    </div>
  );
}
