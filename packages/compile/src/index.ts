export { renderAss } from "./ass.ts";
export { mapWordsToTimeline, withCaptions } from "./captions.ts";
export {
  blurRadius,
  coverCrop,
  dilateMask,
  featherMask,
  faceDetectionSchema,
  faceIndexSchema,
  facePolicy,
  followPlan,
  linkDetections,
  mapBox,
  maskLayout,
  paintMask,
  parseFaceRef,
  sampleBox,
  trackOverlaps,
  windowAt,
  type FaceDetection,
  type FaceIndex,
  type FaceTrack,
  type FollowPlan,
} from "./faces.ts";
export { checkProject, type AssetFacts } from "./check.ts";
export { resolveInside, resolveOutput } from "./paths.ts";
export { outputSize, planRender, type PlanInput, type RenderPlan, type RenderProfile, type VideoEncoder } from "./plan.ts";
export { tightenProject, type TightenOptions } from "./tighten.ts";
export {
  silencesFromFfmpegLog,
  tokensToWords,
  wordIndexSchema,
  wordsFromSegment,
  wordsFromWhisperJson,
  type WordIndex,
} from "./words.ts";
