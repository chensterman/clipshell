import { useRef, type PointerEvent as ReactPointerEvent } from "react";
import { clock, faceSpans, type PreviewClip, type PreviewFace, type PreviewLine, type Selection } from "./types.ts";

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
  const duration = Math.max(props.durationMs, 1);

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

  return (
    <div className="track">
    <div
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
        {props.lines.flatMap((line) =>
          line.words.map((word) => {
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
          }),
        )}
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
  );
}
