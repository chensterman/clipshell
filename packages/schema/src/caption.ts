import { z } from "zod";

/** Faces both the browser and a typical ffmpeg/libass build can draw. */
export const captionFonts = ["Arial", "Georgia", "Courier New", "Trebuchet MS", "Verdana", "Times New Roman"] as const;

const hexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/);

export const captionStyleSchema = z.object({
  mode: z.literal("karaoke").default("karaoke"),
  font: z.enum(captionFonts).default("Arial"),
  size: z.number().gt(0).max(0.16).default(0.042),
  color: hexColor.default("#ffffff"),
  highlight: hexColor.default("#ffe3c8"),
  outline: hexColor.default("#000000"),
  align: z.enum(["top", "middle", "bottom"]).default("bottom"),
  margin: z.number().min(0).max(0.45).default(0.18),
});

export type CaptionStyle = z.infer<typeof captionStyleSchema>;

/** `style: karaoke` keeps working. Anything else is the look written by the preview. */
export const captionStyleField = z
  .union([z.literal("karaoke"), captionStyleSchema])
  .default("karaoke")
  .transform((value): CaptionStyle => (typeof value === "string" ? captionStyleSchema.parse({}) : value));

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Drop a dragged caption onto the nearest of the top safe line, the middle, or the bottom safe line.
 * `top` and `height` are fractions of the frame.
 */
export function snapCaption(input: { top: number; height: number; safeTop: number; safeBottom: number }): {
  align: CaptionStyle["align"];
  margin: number;
} {
  const center = input.top + input.height / 2;
  const choices = [
    { align: "top" as const, at: input.safeTop + input.height / 2, margin: input.safeTop },
    { align: "middle" as const, at: 0.5, margin: 0 },
    { align: "bottom" as const, at: 1 - input.safeBottom - input.height / 2, margin: input.safeBottom },
  ];
  const nearest = choices.reduce((best, item) => (Math.abs(center - item.at) < Math.abs(center - best.at) ? item : best));
  return { align: nearest.align, margin: Math.round(clamp(nearest.margin, 0, 0.45) * 1000) / 1000 };
}
