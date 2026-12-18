import { useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import { snapCaption } from "@clipshell/schema";
import type { CaptionStyle, PreviewLine } from "./types.ts";

export function Caption(props: {
  line: PreviewLine;
  playheadMs: number;
  style: CaptionStyle;
  fonts: string[];
  safeTop: number;
  safeBottom: number;
  onChange: (style: CaptionStyle) => void;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  const drag = useRef<{ pointerId: number; grab: number; startY: number; moved: boolean } | null>(null);
  const sizing = useRef<{ pointerId: number; startY: number; startSize: number } | null>(null);
  const [open, setOpen] = useState(false);
  const [draftTop, setDraftTop] = useState<number | null>(null);
  const [draftSize, setDraftSize] = useState<number | null>(null);
  const draftTopRef = useRef<number | null>(null);
  const draftSizeRef = useRef<number | null>(null);
  const style = props.style;
  const size = draftSize ?? style.size;

  function place(next: Partial<CaptionStyle>) {
    props.onChange({ ...style, ...next, size: next.size ?? size });
  }

  function onPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if ((event.target as HTMLElement).closest(".caption-size, .caption-panel")) return;
    const screen = event.currentTarget.parentElement;
    if (!screen) return;
    const cap = event.currentTarget.getBoundingClientRect();
    drag.current = { pointerId: event.pointerId, grab: event.clientY - cap.top, startY: event.clientY, moved: false };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function onPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    const sizingDrag = sizing.current;
    const screen = event.currentTarget.parentElement;
    if (!screen) return;
    const bounds = screen.getBoundingClientRect();
    if (sizingDrag && event.pointerId === sizingDrag.pointerId) {
      const next = Math.min(0.16, Math.max(0.02, sizingDrag.startSize + (event.clientY - sizingDrag.startY) / bounds.height));
      const rounded = Math.round(next * 1000) / 1000;
      draftSizeRef.current = rounded;
      setDraftSize(rounded);
      return;
    }
    const current = drag.current;
    if (!current || event.pointerId !== current.pointerId) return;
    if (Math.abs(event.clientY - current.startY) > 3) current.moved = true;
    const height = boxRef.current?.getBoundingClientRect().height ?? 0;
    const top = Math.min(Math.max(0, event.clientY - current.grab - bounds.top), Math.max(0, bounds.height - height));
    const fraction = top / bounds.height;
    draftTopRef.current = fraction;
    setDraftTop(fraction);
  }

  function onPointerUp(event: ReactPointerEvent<HTMLDivElement>) {
    const sizingDrag = sizing.current;
    if (sizingDrag && event.pointerId === sizingDrag.pointerId) {
      sizing.current = null;
      if (draftSizeRef.current != null) place({ size: draftSizeRef.current });
      draftSizeRef.current = null;
      setDraftSize(null);
      return;
    }
    const current = drag.current;
    if (!current || event.pointerId !== current.pointerId) return;
    drag.current = null;
    const screen = event.currentTarget.parentElement;
    const box = boxRef.current;
    const top = draftTopRef.current;
    draftTopRef.current = null;
    setDraftTop(null);
    if (!current.moved) {
      setOpen((value) => !value);
      return;
    }
    if (screen && box && top != null) {
      const height = box.getBoundingClientRect().height / screen.getBoundingClientRect().height;
      place(snapCaption({ top, height, safeTop: props.safeTop, safeBottom: props.safeBottom }));
    }
  }

  function onSizeDown(event: ReactPointerEvent<HTMLButtonElement>) {
    event.stopPropagation();
    sizing.current = { pointerId: event.pointerId, startY: event.clientY, startSize: size };
    boxRef.current?.setPointerCapture(event.pointerId);
  }

  return (
    <>
      {draftTop != null ? (
        <>
          <div className="guide" style={{ top: `${props.safeTop * 100}%` }} />
          <div className="guide middle" />
          <div className="guide" style={{ bottom: `${props.safeBottom * 100}%` }} />
        </>
      ) : null}
      <div
        ref={boxRef}
        className={open ? "caption open" : "caption"}
        style={placed(style, draftTop, size)}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
      >
        <p>
          {props.line.words.map((word) => (
            <span key={`${word.t0}-${word.w}`} className={props.playheadMs >= word.t0 && props.playheadMs < word.t1 ? "word on" : "word"}>
              {word.w}{" "}
            </span>
          ))}
        </p>
        <button type="button" className="caption-size" aria-label="Caption size" onPointerDown={onSizeDown} />
        {open ? (
          <form className={style.align === "top" ? "caption-panel below" : "caption-panel"} onPointerDown={(event) => event.stopPropagation()}>
            <label>
              Font
              <select value={style.font} onChange={(event) => place({ font: event.target.value })}>
                {props.fonts.map((font) => (
                  <option key={font} value={font}>{font}</option>
                ))}
              </select>
            </label>
            <label>
              Color
              <input type="color" value={style.color} aria-label="Caption color" onChange={(event) => place({ color: event.target.value })} />
            </label>
            <label>
              Highlight
              <input type="color" value={style.highlight} aria-label="Spoken word color" onChange={(event) => place({ highlight: event.target.value })} />
            </label>
            <label>
              Outline
              <input type="color" value={style.outline} aria-label="Caption outline" onChange={(event) => place({ outline: event.target.value })} />
            </label>
          </form>
        ) : null}
      </div>
    </>
  );
}

function placed(style: CaptionStyle, draftTop: number | null, size: number): CSSProperties {
  const look: CSSProperties = {
    fontFamily: style.font,
    fontSize: `${size * 100}cqh`,
    color: style.color,
    WebkitTextStroke: `1px ${style.outline}`,
    paintOrder: "stroke fill",
    ["--caption-highlight" as string]: style.highlight,
  };
  if (draftTop != null) return { ...look, top: `${draftTop * 100}%`, bottom: "auto", transform: "translateX(-50%)" };
  if (style.align === "top") return { ...look, top: `${style.margin * 100}%`, bottom: "auto", transform: "translateX(-50%)" };
  if (style.align === "middle") return { ...look, top: "50%", bottom: "auto", transform: "translate(-50%, -50%)" };
  return { ...look, bottom: `${style.margin * 100}%`, top: "auto", transform: "translateX(-50%)" };
}
