import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from "react";
import { Caption } from "./Caption.tsx";
import { cropAt, type CaptionStyle, type PreviewClip, type PreviewFace, type PreviewLine } from "./types.ts";

export function Frame(props: {
  videoRef: RefObject<HTMLVideoElement | null>;
  clip: PreviewClip | undefined;
  playheadMs: number;
  line: PreviewLine | undefined;
  faces: PreviewFace[];
  selectedFace: string | null;
  size: [number, number];
  blurStrength: number;
  showBoxes: boolean;
  showBlur: boolean;
  showSafe: boolean;
  caption: CaptionStyle | null;
  captionFonts: string[];
  onCaption: (style: CaptionStyle) => void;
  onSelectFace: (face: string) => void;
  onFaceRole: (face: string, role: "blur" | "keep") => void;
}) {
  const { clip, playheadMs } = props;
  const screenRef = useRef<HTMLDivElement>(null);
  const [screenHeight, setScreenHeight] = useState(0);
  useEffect(() => {
    const screen = screenRef.current;
    if (!screen) return;
    const measure = () => setScreenHeight(screen.clientHeight);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(screen);
    return () => observer.disconnect();
  }, []);
  const inGap = clip ? playheadMs < clip.contentInMs : true;
  const crop = clip && !inGap ? cropAt(clip, playheadMs) : null;
  const sourceT = clip && !inGap ? clip.srcInMs + (playheadMs - clip.contentInMs) * (clip.speed || 1) : 0;
  const blurPx = screenHeight > 0 ? Math.max(1, Math.min(96, Math.round((props.blurStrength * screenHeight) / props.size[1]))) : 12;
  const [openFace, setOpenFace] = useState<string | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const boxes = clip && crop ? boxesFor(props.faces, clip.asset, sourceT, crop, props.selectedFace, blurPx) : [];
  const blurBoxes = props.showBlur ? boxes : boxes.map((box) => ({ ...box, blur: false }));
  const openBox = boxes.find((box) => box.id === openFace);
  const safe = safeBands(props.size);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const screen = screenRef.current;
    const video = props.videoRef.current;
    if (!canvas || !screen || !video || !clip || !crop || inGap) {
      if (canvas) canvas.getContext("2d")?.clearRect(0, 0, canvas.width, canvas.height);
      return;
    }
    const paint = () => paintBlur(canvas, screen, video, clip, crop, blurBoxes, blurPx);
    paint();
    video.addEventListener("seeked", paint);
    video.addEventListener("loadeddata", paint);
    const observer = new ResizeObserver(paint);
    observer.observe(screen);
    return () => {
      video.removeEventListener("seeked", paint);
      video.removeEventListener("loadeddata", paint);
      observer.disconnect();
    };
  }, [blurBoxes, blurPx, clip, crop, inGap, playheadMs, props.videoRef]);

  return (
    <div className="phone">
      <div className="screen" ref={screenRef}>
        {clip && clip.sourceWidth > 0 ? (
          <video
            ref={props.videoRef}
            className={inGap ? "picture hidden" : "picture"}
            src={clip.mediaUrl}
            playsInline
            preload="auto"
            style={crop && clip.sourceWidth > 0 ? placed(clip, crop) : undefined}
          />
        ) : null}
        <canvas ref={canvasRef} className="faceblur-canvas" />
        {props.showSafe ? (
          <>
            <div className="guide" style={{ top: `${safe.top * 100}%` }} />
            <div className="guide middle" />
            <div className="guide" style={{ bottom: `${safe.bottom * 100}%` }} />
          </>
        ) : null}
        {props.showBoxes ? boxes.map((box) => (
          <div
            key={box.id}
            ref={openFace === box.id ? boxRef : undefined}
            className={`facebox${box.selected || openFace === box.id ? " on" : ""}`}
            style={box.style}
            onClick={() => {
              props.onSelectFace(box.id);
              setOpenFace((current) => current === box.id ? null : box.id);
            }}
          />
        )) : null}
        {props.showBoxes && openBox ? (
          <FaceRole
            screenRef={screenRef}
            boxRef={boxRef}
            id={openBox.id}
            role={openBox.role}
            onChange={(role) => props.onFaceRole(openBox.id, role)}
          />
        ) : null}
        {props.line && props.caption ? (
          <Caption
            line={props.line}
            playheadMs={playheadMs}
            style={props.caption}
            fonts={props.captionFonts}
            safeTop={safe.top}
            safeBottom={safe.bottom}
            onChange={props.onCaption}
          />
        ) : null}
      </div>
    </div>
  );
}

function FaceRole(props: {
  screenRef: RefObject<HTMLDivElement | null>;
  boxRef: RefObject<HTMLDivElement | null>;
  id: string;
  role: "blur" | "keep" | "open";
  onChange: (role: "blur" | "keep") => void;
}) {
  const menuRef = useRef<HTMLSpanElement>(null);
  const [spot, setSpot] = useState<{ left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const menu = menuRef.current;
    const screen = props.screenRef.current;
    const box = props.boxRef.current;
    if (!menu || !screen || !box) return;
    const pad = 8;
    const gap = 8;
    const menuBox = menu.getBoundingClientRect();
    const screenBox = screen.getBoundingClientRect();
    const faceBox = box.getBoundingClientRect();
    const below = screenBox.bottom - faceBox.bottom >= menuBox.height + gap + pad || screenBox.bottom - faceBox.bottom >= faceBox.top - screenBox.top;
    let top = below ? faceBox.bottom - screenBox.top + gap : faceBox.top - screenBox.top - gap - menuBox.height;
    let left = faceBox.left - screenBox.left;
    if (left + menuBox.width > screenBox.width - pad) left = screenBox.width - pad - menuBox.width;
    if (left < pad) left = pad;
    if (top + menuBox.height > screenBox.height - pad) top = screenBox.height - pad - menuBox.height;
    if (top < pad) top = pad;
    setSpot((current) => current && current.left === left && current.top === top ? current : { left, top });
  });
  return (
    <span
      ref={menuRef}
      className="face-role"
      style={{ left: spot?.left ?? 0, top: spot?.top ?? 0, visibility: spot ? "visible" : "hidden" }}
      onClick={(event) => event.stopPropagation()}
    >
      <span className="face-role-name">{props.id}</span>
      <button type="button" aria-pressed={props.role === "blur"} onClick={() => props.onChange("blur")}>Blur</button>
      <button type="button" aria-pressed={props.role === "keep"} onClick={() => props.onChange("keep")}>Keep</button>
    </span>
  );
}

export function safeBands(size: [number, number]): { top: number; bottom: number } {
  const ratio = size[0] / size[1];
  const bands = ratio <= 0.7 ? [0.12, 0.18] : ratio <= 0.95 ? [0.08, 0.14] : ratio <= 1.1 ? [0.06, 0.12] : [0.08, 0.12];
  return { top: bands[0], bottom: bands[1] };
}

export function frameStyle(size: [number, number]): CSSProperties {
  const ratio = size[0] / size[1];
  const safe = safeBands(size);
  return {
    "--frame": `${size[0]} / ${size[1]}`,
    "--frame-ratio": String(ratio),
    "--safe-top": `${safe.top * 100}%`,
    "--safe-bottom": `${safe.bottom * 100}%`,
  } as CSSProperties;
}

function placed(clip: PreviewClip, crop: { x: number; y: number; w: number; h: number }): CSSProperties {
  return {
    width: `${(clip.sourceWidth / crop.w) * 100}%`,
    height: `${(clip.sourceHeight / crop.h) * 100}%`,
    left: `${(-crop.x / crop.w) * 100}%`,
    top: `${(-crop.y / crop.h) * 100}%`,
  };
}

function boxesFor(
  faces: PreviewFace[],
  assetId: string,
  sourceT: number,
  crop: { x: number; y: number; w: number; h: number },
  selectedFace: string | null,
  blurPx: number,
): { id: string; role: "blur" | "keep" | "open"; selected: boolean; blur: boolean; outline: boolean; low: boolean; style: CSSProperties; blurStyle: CSSProperties }[] {
  const drawn: { id: string; role: "blur" | "keep" | "open"; selected: boolean; blur: boolean; outline: boolean; low: boolean; style: CSSProperties; blurStyle: CSSProperties }[] = [];
  for (const face of faces) {
    if (face.assetId !== assetId) continue;
    const sample = sampleAt(face.samples, sourceT);
    if (!sample) continue;
    const left = ((sample.x - crop.x) / crop.w) * 100;
    const top = ((sample.y - crop.y) / crop.h) * 100;
    const width = (sample.w / crop.w) * 100;
    const height = (sample.h / crop.h) * 100;
    const held = sample.contour ?? nearestContour(face.samples, sourceT);
    const outline = blurOutline(held, crop);
    drawn.push({
      id: face.id,
      role: face.role,
      selected: face.id === selectedFace,
      blur: face.role === "blur",
      outline: outline != null,
      low: top > 55,
      style: { left: `${left}%`, top: `${top}%`, width: `${width}%`, height: `${height}%` },
      blurStyle: {
        left: `${left - width * 0.28}%`,
        top: `${top - height * 0.36}%`,
        width: `${width * 1.56}%`,
        height: `${height * 1.72}%`,
        clipPath: outline && typeof outline.clipPath === "string" ? outline.clipPath : undefined,
        ["--blur" as string]: `${blurPx}px`,
        ["--outlineLeft" as string]: outline?.left,
        ["--outlineTop" as string]: outline?.top,
        ["--outlineWidth" as string]: outline?.width,
        ["--outlineHeight" as string]: outline?.height,
      },
    });
  }
  return drawn;
}

function paintBlur(
  canvas: HTMLCanvasElement,
  screen: HTMLDivElement,
  video: HTMLVideoElement,
  clip: PreviewClip,
  crop: { x: number; y: number; w: number; h: number },
  boxes: { blur: boolean; outline: boolean; style: CSSProperties; blurStyle: CSSProperties }[],
  blurPx: number,
) {
  const width = screen.clientWidth;
  const height = screen.clientHeight;
  if (width < 2 || height < 2 || video.readyState < 2) return;
  const ratio = window.devicePixelRatio || 1;
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, width, height);
  const blurred = boxes.filter((box) => box.blur);
  if (blurred.length === 0) return;

  const soft = document.createElement("canvas");
  soft.width = canvas.width;
  soft.height = canvas.height;
  const softCtx = soft.getContext("2d");
  if (!softCtx) return;
  softCtx.setTransform(ratio, 0, 0, ratio, 0, 0);
  softCtx.filter = `blur(${blurPx}px)`;
  softCtx.drawImage(
    video,
    (-crop.x / crop.w) * width,
    (-crop.y / crop.h) * height,
    (clip.sourceWidth / crop.w) * width,
    (clip.sourceHeight / crop.h) * height,
  );

  for (const box of blurred) {
    ctx.save();
    ctx.beginPath();
    const left = pct(box.blurStyle.left, width);
    const top = pct(box.blurStyle.top, height);
    const boxW = pct(box.blurStyle.width, width);
    const boxH = pct(box.blurStyle.height, height);
    ctx.ellipse(left + boxW / 2, top + boxH / 2, boxW / 2, boxH / 2, 0, 0, Math.PI * 2);
    if (box.outline && typeof box.blurStyle.clipPath === "string") {
      addPolygon(ctx, box.blurStyle, width, height);
    }
    ctx.clip();
    ctx.drawImage(soft, 0, 0, width, height);
    ctx.restore();
  }
}

function addPolygon(ctx: CanvasRenderingContext2D, style: CSSProperties, width: number, height: number) {
  const left = pct((style["--outlineLeft" as keyof CSSProperties] as CSSProperties["left"]) ?? style.left, width);
  const top = pct((style["--outlineTop" as keyof CSSProperties] as CSSProperties["top"]) ?? style.top, height);
  const boxW = pct((style["--outlineWidth" as keyof CSSProperties] as CSSProperties["width"]) ?? style.width, width);
  const boxH = pct((style["--outlineHeight" as keyof CSSProperties] as CSSProperties["height"]) ?? style.height, height);
  const match = typeof style.clipPath === "string" ? style.clipPath.match(/polygon\((.*)\)/) : null;
  const points = match?.[1]?.split(",").map((pair) => pair.trim().split(/\s+/)) ?? [];
  points.forEach((pair, index) => {
    const x = left + (Number.parseFloat(pair[0] ?? "0") / 100) * boxW;
    const y = top + (Number.parseFloat(pair[1] ?? "0") / 100) * boxH;
    if (index === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.closePath();
}

function pct(value: CSSProperties["left"], size: number): number {
  if (typeof value !== "string") return 0;
  return (Number.parseFloat(value) / 100) * size;
}

function blurOutline(
  contour: { x: number; y: number }[] | undefined,
  crop: { x: number; y: number; w: number; h: number },
): CSSProperties | null {
  if (!contour || contour.length < 3) return null;
  const points = contour.map((point) => ({
    x: ((point.x - crop.x) / crop.w) * 100,
    y: ((point.y - crop.y) / crop.h) * 100,
  }));
  const xs = points.map((point) => point.x);
  const ys = points.map((point) => point.y);
  const left = Math.min(...xs);
  const top = Math.min(...ys);
  const width = Math.max(...xs) - left;
  const height = Math.max(...ys) - top;
  if (width < 0.5 || height < 0.5) return null;
  const path = points.map((point) => `${((point.x - left) / width) * 100}% ${((point.y - top) / height) * 100}%`).join(", ");
  return {
    left: `${left}%`,
    top: `${top}%`,
    width: `${width}%`,
    height: `${height}%`,
    clipPath: `polygon(${path})`,
  };
}

const HOLD_MS = 800;

function sampleAt(samples: PreviewFace["samples"], t: number): PreviewFace["samples"][number] | undefined {
  const ordered = [...samples].sort((a, b) => a.t - b.t);
  const first = ordered[0];
  const last = ordered[ordered.length - 1];
  if (!first || !last) return undefined;
  if (t < first.t - HOLD_MS || t > last.t + HOLD_MS) return undefined;
  if (t <= first.t) return first;
  if (t >= last.t) return last;
  for (let index = 1; index < ordered.length; index += 1) {
    const right = ordered[index]!;
    const left = ordered[index - 1]!;
    if (t > right.t) continue;
    const mix = (t - left.t) / Math.max(1, right.t - left.t);
    const contour = mixContour(left.contour, right.contour, mix) ?? nearestContour(ordered, t);
    return {
      t,
      x: left.x + (right.x - left.x) * mix,
      y: left.y + (right.y - left.y) * mix,
      w: left.w + (right.w - left.w) * mix,
      h: left.h + (right.h - left.h) * mix,
      contour,
    };
  }
  return last;
}

function nearestContour(samples: PreviewFace["samples"], t: number): PreviewFace["samples"][number]["contour"] {
  let best: PreviewFace["samples"][number] | undefined;
  let distance = Number.POSITIVE_INFINITY;
  for (const sample of samples) {
    if (!sample.contour || sample.contour.length < 3) continue;
    const next = Math.abs(sample.t - t);
    if (next < distance) {
      best = sample;
      distance = next;
    }
  }
  if (!best || distance > HOLD_MS) return undefined;
  return best.contour;
}

function mixContour(
  left: { x: number; y: number }[] | undefined,
  right: { x: number; y: number }[] | undefined,
  mix: number,
): { x: number; y: number }[] | undefined {
  if (!left || !right || left.length !== right.length) return mix < 0.5 ? left : right;
  return left.map((point, index) => {
    const other = right[index]!;
    return { x: point.x + (other.x - point.x) * mix, y: point.y + (other.y - point.y) * mix };
  });
}
