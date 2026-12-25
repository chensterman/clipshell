import { parse as parseYaml, stringify } from "yaml";
import { z } from "zod";
import { captionStyleField, type CaptionStyle } from "./caption.ts";

export { captionFonts, captionStyleSchema, snapCaption, type CaptionStyle } from "./caption.ts";

const faceRefSchema = z.string().regex(/^face:[A-Za-z0-9_-]+$/);

export const reframeSchema = z.object({
  follow: faceRefSchema,
  padding: z.number().positive().max(8).default(1.4),
});

export const clipSchema = z.object({
  id: z.string().min(1),
  asset: z.string().min(1),
  srcInMs: z.number().int().nonnegative(),
  srcOutMs: z.number().int().positive(),
  gapBeforeMs: z.number().int().nonnegative().default(0),
  gain: z.number().min(0).max(4).default(1),
  speed: z.number().min(0.5).max(2).default(1),
  reframe: reframeSchema.optional(),
});

export const captionWordSchema = z.object({
  t0: z.number().int().nonnegative(),
  t1: z.number().int().positive(),
  w: z.string().min(1),
});

export const captionLineSchema = z.object({
  id: z.string().min(1),
  words: z.array(captionWordSchema).min(1),
});

export const videoTrackSchema = z.object({
  id: z.string().min(1),
  kind: z.literal("video"),
  clips: z.array(clipSchema).min(1),
});

export const captionTrackSchema = z.object({
  id: z.string().min(1),
  kind: z.literal("caption"),
  style: captionStyleField,
  lines: z.array(captionLineSchema),
});

export const audioTrackSchema = z.object({
  id: z.string().min(1),
  kind: z.literal("audio"),
  clips: z.array(clipSchema),
});

export const trackSchema = z.discriminatedUnion("kind", [videoTrackSchema, captionTrackSchema, audioTrackSchema]);

export const blurFacesEffectSchema = z.object({
  kind: z.literal("blur_faces"),
  tracks: z.array(faceRefSchema),
  strength: z.number().int().min(1).max(96).default(56),
});

export const keepFacesEffectSchema = z.object({
  kind: z.literal("keep_faces"),
  tracks: z.array(faceRefSchema).min(1),
});

export const effectSchema = z.discriminatedUnion("kind", [blurFacesEffectSchema, keepFacesEffectSchema]);

export const assetSchema = z.object({
  src: z.string().min(1),
});

export const framePresets = {
  reel: [1080, 1920],
  portrait: [1080, 1350],
  square: [1080, 1080],
  landscape: [1920, 1080],
} as const;

export const framePresetSchema = z.enum(["reel", "portrait", "square", "landscape"]);

const sizeSchema = z.tuple([z.number().int().positive(), z.number().int().positive()]);

export const projectSchema = z
  .object({
    version: z.literal(1).default(1),
    preset: framePresetSchema.default("reel"),
    fps: z.number().int().positive().default(30),
    size: sizeSchema.optional(),
    maxMs: z.number().int().positive().optional(),
    assets: z.record(assetSchema),
    tracks: z.array(trackSchema).min(1),
    effects: z.array(effectSchema).default([]),
  })
  .strict()
  .transform((project) => {
    const presetSize = framePresets[project.preset];
    return {
      ...project,
      size: project.size ?? [presetSize[0], presetSize[1]],
    };
  });

export type Project = z.infer<typeof projectSchema>;
export type Clip = z.infer<typeof clipSchema>;
export type CaptionWord = z.infer<typeof captionWordSchema>;
export type CaptionLine = z.infer<typeof captionLineSchema>;
export type VideoTrack = z.infer<typeof videoTrackSchema>;
export type CaptionTrack = z.infer<typeof captionTrackSchema>;
export type AudioTrack = z.infer<typeof audioTrackSchema>;
export type Track = z.infer<typeof trackSchema>;
export type Reframe = z.infer<typeof reframeSchema>;
export type Effect = z.infer<typeof effectSchema>;

export function isVideoTrack(track: Track): track is VideoTrack {
  return track.kind === "video";
}

export function isCaptionTrack(track: Track): track is CaptionTrack {
  return track.kind === "caption";
}

export function isAudioTrack(track: Track): track is AudioTrack {
  return track.kind === "audio";
}

export function videoTrack(project: Project): VideoTrack | undefined {
  return project.tracks.find(isVideoTrack);
}

export type Issue = {
  code: string;
  message: string;
  clipId?: string;
  assetId?: string;
  trackId?: string;
};

export type ParseResult = { ok: true; project: Project } | { ok: false; issues: Issue[] };

export function clipSpanMs(clip: Clip): number {
  return clip.srcOutMs - clip.srcInMs;
}

/** How long the clip lasts on the timeline. Speed 2 plays the source in half the time. */
export function clipContentMs(clip: Clip): number {
  return Math.max(1, Math.round(clipSpanMs(clip) / clip.speed));
}

/** Story length, including gaps. Caption and audio tracks sit on top and do not add time. */
export function timelineDurationMs(project: Project): number {
  const story = videoTrack(project);
  if (!story) return 0;
  return story.clips.reduce((sum, clip) => sum + clip.gapBeforeMs + clipContentMs(clip), 0);
}

export function writeProject(project: Project): string {
  return stringify(project);
}

/** Move one face between blur and keep. A face is never left in both lists. */
export function setFaceRole(project: Project, face: string, role: "blur" | "keep"): Project | undefined {
  if (!/^face:[A-Za-z0-9_-]+$/.test(face)) return undefined;
  let strength = 56;
  const blur: string[] = [];
  const keep: string[] = [];
  for (const effect of project.effects) {
    const list = effect.kind === "blur_faces" ? blur : keep;
    if (effect.kind === "blur_faces") strength = effect.strength;
    for (const track of effect.tracks) {
      if (track !== face && !list.includes(track)) list.push(track);
    }
  }
  (role === "blur" ? blur : keep).push(face);
  const effects: Effect[] = [];
  if (blur.length > 0 || strength !== 56) effects.push({ kind: "blur_faces", tracks: blur, strength });
  if (keep.length > 0) effects.push({ kind: "keep_faces", tracks: keep });
  return { ...project, effects };
}

/** Set the face-blur radius. Creates a blur effect when the reel does not have one yet. */
export function applyBlurStrength(project: Project, strength: number): Project {
  const next = Math.min(96, Math.max(1, Math.round(strength)));
  const current = project.effects.find((effect) => effect.kind === "blur_faces");
  if (current?.kind === "blur_faces") {
    return {
      ...project,
      effects: project.effects.map((effect) => (effect.kind === "blur_faces" ? { ...effect, strength: next } : effect)),
    };
  }
  return { ...project, effects: [...project.effects, { kind: "blur_faces", tracks: [], strength: next }] };
}

const MIN_CLIP_MS = 100;

export type ClipPatch = {
  id: string;
  srcInMs?: number;
  srcOutMs?: number;
  gapBeforeMs?: number;
  gain?: number;
  speed?: number;
  sourceDurationMs?: number;
};

/** Split a clip at a timeline time. Returns undefined when the cut is too close to either edge. */
export function splitClip(project: Project, clipId: string, playheadMs: number): Project | undefined {
  let cursor = 0;
  let changed = false;
  const tracks = project.tracks.map((track) => {
    if (track.kind !== "video") return track;
    const clips: Clip[] = [];
    for (const clip of track.clips) {
      cursor += clip.gapBeforeMs;
      const contentIn = cursor;
      const content = clipContentMs(clip);
      cursor += content;
      if (clip.id !== clipId) {
        clips.push(clip);
        continue;
      }
      const local = playheadMs - contentIn;
      if (local < MIN_CLIP_MS || content - local < MIN_CLIP_MS) return track;
      const srcSplit = Math.round(clip.srcInMs + local * clip.speed);
      if (srcSplit - clip.srcInMs < MIN_CLIP_MS || clip.srcOutMs - srcSplit < MIN_CLIP_MS) return track;
      const rightId = nextClipId(project, clip.id);
      clips.push({ ...clip, srcOutMs: srcSplit });
      clips.push({ ...clip, id: rightId, srcInMs: srcSplit, gapBeforeMs: 0 });
      changed = true;
    }
    return { ...track, clips };
  });
  return changed ? { ...project, tracks } : undefined;
}

function nextClipId(project: Project, base: string): string {
  const used = new Set(project.tracks.flatMap((track) => (track.kind === "caption" ? track.lines.map((line) => line.id) : track.clips.map((clip) => clip.id))));
  let index = 2;
  let id = `${base}b`;
  while (used.has(id)) {
    id = `${base}b${index}`;
    index += 1;
  }
  return id;
}

/** Trim a clip or set its gain and speed. Returns undefined when the id is missing or the range is empty. */
export function applyClipPatch(project: Project, patch: ClipPatch): Project | undefined {
  let found = false;
  const tracks = project.tracks.map((track) => {
    if (track.kind === "caption") return track;
    return {
      ...track,
      clips: track.clips.map((clip) => {
        if (clip.id !== patch.id) return clip;
        found = true;
        const next = trimmed(clip, patch);
        const gapBeforeMs = patch.gapBeforeMs == null ? clip.gapBeforeMs : Math.max(0, Math.round(patch.gapBeforeMs));
        return { ...clip, ...next, gapBeforeMs };
      }),
    };
  });
  if (!found) return undefined;
  const next = { ...project, tracks };
  const clip = next.tracks.flatMap((track) => (track.kind === "caption" ? [] : track.clips)).find((item) => item.id === patch.id);
  if (!clip || clip.srcOutMs - clip.srcInMs < MIN_CLIP_MS) return undefined;
  return next;
}

function trimmed(clip: Clip, patch: ClipPatch): Pick<Clip, "srcInMs" | "srcOutMs" | "gain" | "speed"> {
  let srcIn = patch.srcInMs ?? clip.srcInMs;
  let srcOut = patch.srcOutMs ?? clip.srcOutMs;
  const limit = patch.sourceDurationMs;
  srcIn = Math.max(0, Math.round(srcIn));
  srcOut = Math.max(srcIn + MIN_CLIP_MS, Math.round(srcOut));
  if (limit != null) {
    const duration = Math.max(MIN_CLIP_MS, Math.round(limit));
    srcOut = Math.min(srcOut, duration);
    srcIn = Math.min(srcIn, srcOut - MIN_CLIP_MS);
    srcIn = Math.max(0, srcIn);
  }
  const gain = patch.gain == null ? clip.gain : Math.min(4, Math.max(0, patch.gain));
  const speed = patch.speed == null ? clip.speed : Math.min(2, Math.max(0.5, patch.speed));
  return { srcInMs: srcIn, srcOutMs: srcOut, gain, speed };
}

/** Rewrite one caption word. Returns undefined when the line or time does not match. */
export function applyCaptionWord(project: Project, lineId: string, t0: number, word: string): Project | undefined {
  const text = word.trim();
  if (!text) return undefined;
  let found = false;
  const tracks = project.tracks.map((track) => {
    if (!isCaptionTrack(track)) return track;
    return {
      ...track,
      lines: track.lines.map((line) => {
        if (line.id !== lineId) return line;
        return {
          ...line,
          words: line.words.map((item) => {
            if (item.t0 !== t0) return item;
            found = true;
            return { ...item, w: text };
          }),
        };
      }),
    };
  });
  return found ? { ...project, tracks } : undefined;
}

/** Replace the caption look. Returns undefined when the reel has no caption track. */
export function applyCaptionStyle(project: Project, style: CaptionStyle): Project | undefined {
  if (!project.tracks.some(isCaptionTrack)) return undefined;
  return {
    ...project,
    tracks: project.tracks.map((track) => (isCaptionTrack(track) ? { ...track, style } : track)),
  };
}

export function parseProject(text: string): ParseResult {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Invalid YAML";
    return { ok: false, issues: [{ code: "yaml", message }] };
  }

  const parsed = projectSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      issues: parsed.error.issues.map((issue) => ({
        code: "schema",
        message: `${issue.path.join(".") || "(root)"}: ${issue.message}`,
      })),
    };
  }

  return { ok: true, project: parsed.data };
}
