import type { CSSProperties, RefObject } from "react";
import { cropAt, type PreviewClip, type PreviewFace, type PreviewLine } from "./types.ts";

export function Frame(props: {
  videoRef: RefObject<HTMLVideoElement | null>;
  size: [number, number];
  clip: PreviewClip | undefined;
  playheadMs: number;
  line: PreviewLine | undefined;
  faces: PreviewFace[];
  selectedFace: string | null;
  hasCaptions: boolean;
}) {
  const { clip, playheadMs } = props;
  const inGap = clip ? playheadMs < clip.contentInMs : true;
  const crop = clip && !inGap ? cropAt(clip, playheadMs) : null;
  const sourceT = clip && !inGap ? clip.srcInMs + (playheadMs - clip.contentInMs) : 0;
  const boxes = clip && crop ? boxesFor(props.faces, clip.asset, sourceT, crop, props.selectedFace) : [];

  return (
    <div className="phone" style={frameStyle(props.size)}>
      <div className="screen">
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
        <div className="band top"><span>Platform</span></div>
        <div className="band bottom">{props.hasCaptions ? <span>Caption</span> : null}</div>
        {boxes.map((box) => (
          <div key={box.id} className={box.selected ? "facebox on" : "facebox"} style={box.style}>
            <span>{box.id}</span>
          </div>
        ))}
        {props.line ? (
          <p className="caption">
            {props.line.words.map((word) => (
              <span key={`${word.t0}-${word.w}`} className={playheadMs >= word.t0 && playheadMs < word.t1 ? "word on" : "word"}>
                {word.w}{" "}
              </span>
            ))}
          </p>
        ) : null}
      </div>
    </div>
  );
}

function frameStyle(size: [number, number]): CSSProperties {
  const ratio = size[0] / size[1];
  const bands = ratio <= 0.7 ? [12, 18] : ratio <= 0.95 ? [8, 14] : ratio <= 1.1 ? [6, 12] : [8, 12];
  return {
    "--frame": `${size[0]} / ${size[1]}`,
    "--frame-ratio": String(ratio),
    "--safe-top": `${bands[0]}%`,
    "--safe-bottom": `${bands[1]}%`,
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
): { id: string; selected: boolean; style: CSSProperties }[] {
  const drawn: { id: string; selected: boolean; style: CSSProperties }[] = [];
  for (const face of faces) {
    if (face.assetId !== assetId) continue;
    const show = face.following || face.id === selectedFace;
    if (!show) continue;
    const sample = nearest(face.samples, sourceT);
    if (!sample) continue;
    drawn.push({
      id: face.id,
      selected: face.id === selectedFace,
      style: {
        left: `${((sample.x - crop.x) / crop.w) * 100}%`,
        top: `${((sample.y - crop.y) / crop.h) * 100}%`,
        width: `${(sample.w / crop.w) * 100}%`,
        height: `${(sample.h / crop.h) * 100}%`,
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
