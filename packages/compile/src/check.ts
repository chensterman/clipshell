import { timelineDurationMs, type Issue, type Project } from "@clipshell/schema";
import { resolveInside } from "./paths.ts";

export type AssetFacts = {
  exists: boolean;
  durationMs?: number;
  hasVideo?: boolean;
  hasAudio?: boolean;
};

export function checkProject(
  project: Project,
  opts: { projectDir: string; facts: Record<string, AssetFacts> },
): Issue[] {
  const issues: Issue[] = [];
  const [width, height] = project.size;
  if (height <= width) {
    issues.push({
      code: "not_portrait",
      message: `Size ${width}×${height} is not portrait. A reel is taller than it is wide.`,
    });
  }
  if (project.tracks.length !== 1) {
    issues.push({
      code: "track_count",
      message: "This stage renders one video track.",
    });
  }

  const seenTracks = new Set<string>();
  const seenClips = new Set<string>();
  const checkedAssets = new Set<string>();

  for (const track of project.tracks) {
    if (seenTracks.has(track.id)) {
      issues.push({
        code: "duplicate_track_id",
        trackId: track.id,
        message: `Duplicate track id ${track.id}.`,
      });
    }
    seenTracks.add(track.id);

    for (const clip of track.clips) {
      if (seenClips.has(clip.id)) {
        issues.push({
          code: "duplicate_clip_id",
          clipId: clip.id,
          message: `Duplicate clip id ${clip.id}.`,
        });
      }
      seenClips.add(clip.id);

      if (clip.srcOutMs <= clip.srcInMs) {
        issues.push({
          code: "src_range_empty",
          clipId: clip.id,
          message: `${clip.id} srcOutMs must be greater than srcInMs.`,
        });
      }

      const asset = project.assets[clip.asset];
      if (!asset) {
        issues.push({
          code: "unknown_asset",
          clipId: clip.id,
          assetId: clip.asset,
          message: `${clip.id} references unknown asset ${clip.asset}.`,
        });
        continue;
      }

      if (!checkedAssets.has(clip.asset)) {
        checkedAssets.add(clip.asset);
        if (!resolveInside(opts.projectDir, asset.src)) {
          issues.push({
            code: "asset_escapes_project",
            assetId: clip.asset,
            message: `${clip.asset} src must stay inside the project: ${asset.src}`,
          });
        } else {
          const facts = opts.facts[clip.asset];
          if (!facts?.exists) {
            issues.push({
              code: "asset_missing",
              assetId: clip.asset,
              message: `Missing media file ${asset.src}.`,
            });
          } else if (facts.hasVideo === false) {
            issues.push({
              code: "asset_no_video",
              assetId: clip.asset,
              message: `${clip.asset} has no video stream.`,
            });
          }
        }
      }

      const facts = opts.facts[clip.asset];
      if (facts?.exists && facts.durationMs != null) {
        if (clip.srcInMs >= facts.durationMs || clip.srcOutMs > facts.durationMs) {
          issues.push({
            code: "src_out_of_range",
            clipId: clip.id,
            assetId: clip.asset,
            message: `${clip.id} uses ${clip.srcInMs}–${clip.srcOutMs}ms, past ${clip.asset} duration ${facts.durationMs}ms.`,
          });
        }
      }
    }
  }

  const durationMs = timelineDurationMs(project);
  if (project.maxMs != null && durationMs > project.maxMs) {
    issues.push({
      code: "over_duration",
      message: `Timeline is ${durationMs}ms, over the ${project.maxMs}ms budget.`,
    });
  }

  return issues;
}
