import { parse as parseYaml, stringify } from "yaml";
import { z } from "zod";

export const clipSchema = z.object({
  id: z.string().min(1),
  asset: z.string().min(1),
  srcInMs: z.number().int().nonnegative(),
  srcOutMs: z.number().int().positive(),
  gapBeforeMs: z.number().int().nonnegative().default(0),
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
  style: z.literal("karaoke").default("karaoke"),
  lines: z.array(captionLineSchema),
});

export const trackSchema = z.discriminatedUnion("kind", [videoTrackSchema, captionTrackSchema]);

export const assetSchema = z.object({
  src: z.string().min(1),
});

export const projectSchema = z
  .object({
    version: z.literal(1).default(1),
    preset: z.literal("reel").default("reel"),
    fps: z.number().int().positive().default(30),
    size: z
      .tuple([z.number().int().positive(), z.number().int().positive()])
      .default([1080, 1920]),
    maxMs: z.number().int().positive().optional(),
    assets: z.record(assetSchema),
    tracks: z.array(trackSchema).min(1),
  })
  .strict();

export type Project = z.infer<typeof projectSchema>;
export type Clip = z.infer<typeof clipSchema>;
export type CaptionWord = z.infer<typeof captionWordSchema>;
export type CaptionLine = z.infer<typeof captionLineSchema>;
export type VideoTrack = z.infer<typeof videoTrackSchema>;
export type CaptionTrack = z.infer<typeof captionTrackSchema>;
export type Track = z.infer<typeof trackSchema>;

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
