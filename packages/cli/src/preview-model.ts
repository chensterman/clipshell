import {
  checkProject,
  coverCrop,
  facePolicy,
  followPlan,
  type AssetFacts,
  type FaceIndex,
} from "@clipshell/compile";
import {
  captionFonts,
  clipContentMs,
  isAudioTrack,
  isCaptionTrack,
  isVideoTrack,
  timelineDurationMs,
  type CaptionStyle,
  type Clip,
  type Issue,
  type Project,
} from "@clipshell/schema";

export type PreviewCrop = {
  w: number;
  h: number;
  keys: { tMs: number; x: number; y: number }[];
};

export type PreviewClip = {
  id: string;
  asset: string;
  timelineInMs: number;
  contentInMs: number;
  timelineOutMs: number;
  srcInMs: number;
  srcOutMs: number;
  gain: number;
  speed: number;
  sourceDurationMs: number;
  mediaUrl: string;
  sourceWidth: number;
  sourceHeight: number;
  crop: PreviewCrop | null;
};

export type PreviewFace = {
  id: string;
  assetId: string;
  stillUrl: string | null;
  role: "blur" | "keep" | "open";
  following: boolean;
  samples: { t: number; x: number; y: number; w: number; h: number; contour?: { x: number; y: number }[] }[];
};

export type PreviewModel = {
  file: string;
  durationMs: number;
  fps: number;
  size: [number, number];
  issues: Issue[];
  indexes: { assetId: string; words: boolean; faces: boolean }[];
  clips: PreviewClip[];
  audio: PreviewClip[];
  lines: { id: string; t0: number; t1: number; words: { t0: number; t1: number; w: string }[] }[];
  faces: PreviewFace[];
  caption: CaptionStyle | null;
  captionFonts: readonly string[];
  blurStrength: number;
};

export function buildPreviewModel(input: {
  file: string;
  project: Project;
  projectDir: string;
  faces: Record<string, FaceIndex>;
  sources: Record<string, { width: number; height: number }>;
  facts: Record<string, AssetFacts>;
}): PreviewModel {
  const story = input.project.tracks.find(isVideoTrack);
  const policy = facePolicy(input.project);
  const followed = new Set<string>();
  const clips = placeClips(input, story?.clips ?? [], followed);
  const audio = placeClips(input, input.project.tracks.find(isAudioTrack)?.clips ?? [], followed);

  const captions = input.project.tracks.find(isCaptionTrack);
  const lines = (captions?.lines ?? []).map((line) => ({
    id: line.id,
    t0: line.words[0]?.t0 ?? 0,
    t1: line.words[line.words.length - 1]?.t1 ?? 0,
    words: line.words.map((word) => ({ t0: word.t0, t1: word.t1, w: word.w })),
  }));

  const faces: PreviewFace[] = [];
  for (const [assetId, index] of Object.entries(input.faces)) {
    for (const track of index.tracks) {
      const ref = `face:${track.id}`;
      faces.push({
        id: ref,
        assetId,
        stillUrl: track.still ? `/stills/${encodeURIComponent(assetId)}/${encodeURIComponent(track.id)}` : null,
        role: policy.blur.has(track.id) ? "blur" : policy.keep.has(track.id) ? "keep" : "open",
        following: followed.has(`${assetId}:${track.id}`),
        samples: track.samples,
      });
    }
  }

  return {
    file: input.file,
    durationMs: timelineDurationMs(input.project),
    fps: input.project.fps,
    size: input.project.size,
    issues: checkProject(input.project, { projectDir: input.projectDir, facts: input.facts, faces: input.faces }),
    indexes: [],
    clips,
    audio,
    lines,
    faces,
    caption: captions?.style ?? null,
    captionFonts,
    blurStrength: policy.strength,
  };
}

function placeClips(
  input: {
    project: Project;
    faces: Record<string, FaceIndex>;
    sources: Record<string, { width: number; height: number }>;
    facts: Record<string, AssetFacts>;
  },
  clips: Clip[],
  followed: Set<string>,
): PreviewClip[] {
  const placed: PreviewClip[] = [];
  let cursor = 0;
  for (const clip of clips) {
    const timelineInMs = cursor;
    cursor += clip.gapBeforeMs;
    const contentInMs = cursor;
    cursor += clipContentMs(clip);
    const source = sourceSize(input, clip.asset);
    if (clip.reframe) {
      const id = clip.reframe.follow.replace(/^face:/, "");
      followed.add(`${clip.asset}:${id}`);
    }
    placed.push({
      id: clip.id,
      asset: clip.asset,
      timelineInMs,
      contentInMs,
      timelineOutMs: cursor,
      srcInMs: clip.srcInMs,
      srcOutMs: clip.srcOutMs,
      gain: clip.gain,
      speed: clip.speed,
      sourceDurationMs: input.facts[clip.asset]?.durationMs ?? clip.srcOutMs,
      mediaUrl: `/media/${encodeURIComponent(clip.asset)}`,
      sourceWidth: source?.width ?? 0,
      sourceHeight: source?.height ?? 0,
      crop: source ? cropFor(input, clip.asset, clip, source) : null,
    });
  }
  return placed;
}

function sourceSize(
  input: { faces: Record<string, FaceIndex>; sources: Record<string, { width: number; height: number }> },
  assetId: string,
): { width: number; height: number } | undefined {
  const indexed = input.faces[assetId];
  if (indexed) return { width: indexed.width, height: indexed.height };
  const probed = input.sources[assetId];
  if (!probed?.width || !probed.height) return undefined;
  return probed;
}

function cropFor(
  input: { project: Project; faces: Record<string, FaceIndex> },
  assetId: string,
  clip: { id: string; srcInMs: number; srcOutMs: number; reframe?: { follow: string; padding: number } },
  source: { width: number; height: number },
): PreviewCrop {
  const output = { width: input.project.size[0], height: input.project.size[1] };
  const index = input.faces[assetId];
  const followId = clip.reframe?.follow.replace(/^face:/, "");
  const track = followId ? index?.tracks.find((item) => item.id === followId) : undefined;
  if (clip.reframe && track) {
    const plan = followPlan({
      source,
      samples: track.samples,
      srcInMs: clip.srcInMs,
      srcOutMs: clip.srcOutMs,
      output,
      padding: clip.reframe.padding,
    });
    if (plan) return { w: plan.w, h: plan.h, keys: plan.keys };
  }
  const cover = coverCrop(source, output);
  return { w: cover.w, h: cover.h, keys: [{ tMs: 0, x: cover.x, y: cover.y }] };
}
