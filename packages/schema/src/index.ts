import { parse as parseYaml } from "yaml";
import { z } from "zod";

export const clipSchema = z.object({
  id: z.string().min(1),
  asset: z.string().min(1),
  srcInMs: z.number().int().nonnegative(),
  srcOutMs: z.number().int().positive(),
  gapBeforeMs: z.number().int().nonnegative().default(0),
});

export const trackSchema = z.object({
  id: z.string().min(1),
  kind: z.literal("video"),
  clips: z.array(clipSchema).min(1),
});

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
export type Track = z.infer<typeof trackSchema>;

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

/** Story length, including gaps. One video track is a sequence, so this is a sum. */
export function timelineDurationMs(project: Project): number {
  return project.tracks.reduce(
    (total, track) =>
      total + track.clips.reduce((sum, clip) => sum + clip.gapBeforeMs + clipSpanMs(clip), 0),
    0,
  );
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
