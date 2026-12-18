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

export const trackSchema = z.discriminatedUnion("kind", [videoTrackSchema, captionTrackSchema]);

export const blurFacesEffectSchema = z.object({
  kind: z.literal("blur_faces"),
  tracks: z.array(faceRefSchema).min(1),
  strength: z.number().int().min(1).max(40).default(24),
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
export type Track = z.infer<typeof trackSchema>;
export type Reframe = z.infer<typeof reframeSchema>;
export type Effect = z.infer<typeof effectSchema>;

export function isVideoTrack(track: Track): track is VideoTrack {
  return track.kind === "video";
}

export function isCaptionTrack(track: Track): track is CaptionTrack {
  return track.kind === "caption";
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

/** Story length, including gaps. Caption tracks sit on top and do not add time. */
export function timelineDurationMs(project: Project): number {
  const story = videoTrack(project);
  if (!story) return 0;
  return story.clips.reduce((sum, clip) => sum + clip.gapBeforeMs + clipSpanMs(clip), 0);
}

export function writeProject(project: Project): string {
  return stringify(project);
}

/** Move one face between blur and keep. A face is never left in both lists. */
export function setFaceRole(project: Project, face: string, role: "blur" | "keep"): Project | undefined {
  if (!/^face:[A-Za-z0-9_-]+$/.test(face)) return undefined;
  let strength = 24;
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
  if (blur.length > 0) effects.push({ kind: "blur_faces", tracks: blur, strength });
  if (keep.length > 0) effects.push({ kind: "keep_faces", tracks: keep });
  return { ...project, effects };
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
