import { isCaptionTrack, type Project } from "@clipshell/schema";

export function renderAss(project: Project): string {
  const [width, height] = project.size;
  const captions = project.tracks.find(isCaptionTrack);
  const style = captions?.style;
  const fontSize = Math.max(8, Math.round(height * (style?.size ?? 0.042)));
  const marginV = style?.align === "middle" ? 0 : Math.round(height * (style?.margin ?? 0.18));
  const alignment = style?.align === "top" ? 8 : style?.align === "middle" ? 5 : 2;
  const events = (captions?.lines ?? []).map((line) => dialogue(line.words));
  return `[Script Info]
ScriptType: v4.00+
PlayResX: ${width}
PlayResY: ${height}
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Karaoke,${style?.font ?? "Arial"},${fontSize},${assColor(style?.highlight ?? "#ffe3c8")},${assColor(style?.color ?? "#ffffff")},${assColor(style?.outline ?? "#000000")},&H64000000,-1,0,0,0,100,100,0,0,1,3,0,${alignment},80,80,${marginV},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${events.join("\n")}
`;
}

function dialogue(words: { t0: number; t1: number; w: string }[]): string {
  const start = words[0]?.t0 ?? 0;
  const end = words[words.length - 1]?.t1 ?? start;
  let cursor = start;
  let text = "";
  for (const word of words) {
    if (word.t0 > cursor) {
      text += `{\\k${centiseconds(word.t0 - cursor)}}`;
      cursor = word.t0;
    }
    text += `{\\k${centiseconds(Math.max(word.t1 - cursor, 10))}}${escapeAss(word.w)} `;
    cursor = Math.max(cursor, word.t1);
  }
  return `Dialogue: 0,${assTime(start)},${assTime(end)},Karaoke,,0,0,0,,${text.trim()}`;
}

function centiseconds(ms: number): number {
  return Math.max(1, Math.round(ms / 10));
}

function assTime(ms: number): string {
  const centis = Math.max(0, Math.round(ms / 10));
  const hours = Math.floor(centis / 360000);
  const minutes = Math.floor((centis % 360000) / 6000);
  const seconds = Math.floor((centis % 6000) / 100);
  const fraction = centis % 100;
  return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(fraction).padStart(2, "0")}`;
}

function assColor(hex: string): string {
  const r = hex.slice(1, 3);
  const g = hex.slice(3, 5);
  const b = hex.slice(5, 7);
  return `&H00${b}${g}${r}`.toUpperCase();
}

function escapeAss(text: string): string {
  return text.replaceAll("\\", "\\\\").replaceAll("{", "\\{").replaceAll("}", "\\}").replaceAll("\n", " ");
}
