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
  const blurPx = screenHeight > 0 ? Math.max(1, Math.min(40, Math.round((props.blurStrength * screenHeight) / props.size[1]))) : 8;
  const [openFace, setOpenFace] = useState<string | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const boxes = clip && crop ? boxesFor(props.faces, clip.asset, sourceT, crop, props.selectedFace, blurPx) : [];
  const openBox = boxes.find((box) => box.id === openFace);
  const safe = safeBands(props.size);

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
        {boxes.map((box) => box.blur ? <div key={`${box.id}-blur`} className="faceblur" style={box.blurStyle} /> : null)}
        {boxes.map((box) => (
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
        ))}
        {openBox ? (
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
): { id: string; role: "blur" | "keep" | "open"; selected: boolean; blur: boolean; low: boolean; style: CSSProperties; blurStyle: CSSProperties }[] {
  const drawn: { id: string; role: "blur" | "keep" | "open"; selected: boolean; blur: boolean; low: boolean; style: CSSProperties; blurStyle: CSSProperties }[] = [];
  for (const face of faces) {
    if (face.assetId !== assetId) continue;
    const sample = nearest(face.samples, sourceT);
    if (!sample) continue;
    const left = ((sample.x - crop.x) / crop.w) * 100;
    const top = ((sample.y - crop.y) / crop.h) * 100;
    const width = (sample.w / crop.w) * 100;
    const height = (sample.h / crop.h) * 100;
    drawn.push({
      id: face.id,
      role: face.role,
      selected: face.id === selectedFace,
      blur: face.role === "blur",
      low: top > 55,
      style: { left: `${left}%`, top: `${top}%`, width: `${width}%`, height: `${height}%` },
      blurStyle: {
        left: `${left - width * 0.075}%`,
        top: `${top - height * 0.075}%`,
        width: `${width * 1.15}%`,
        height: `${height * 1.15}%`,
        ["--blur" as string]: `${blurPx}px`,
      },
    });
  }
  return drawn;
}

function nearest(samples: PreviewFace["samples"], t: number): PreviewFace["samples"][number] | undefined {
  let best = samples[0];
  let distance = Number.POSITIVE_INFINITY;
  for (const sample of samples) {
    const next = Math.abs(sample.t - t);
    if (next < distance) {
      best = sample;
      distance = next;
    }
  }
  if (!best || distance > 500) return undefined;
  return best;
}
