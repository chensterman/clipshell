import { isAudioTrack, isVideoTrack, timelineDurationMs, type Issue, type Project } from "@clipshell/schema";
import { facePolicy, parseFaceRef, trackOverlaps, type FaceIndex } from "./faces.ts";
import { resolveInside } from "./paths.ts";

export type AssetFacts = {
  exists: boolean;
  durationMs?: number;
  hasVideo?: boolean;
  hasAudio?: boolean;
};

export function checkProject(
  project: Project,
  opts: { projectDir: string; facts: Record<string, AssetFacts>; faces?: Record<string, FaceIndex> },
): Issue[] {
  const issues: Issue[] = [];
  const videoCount = project.tracks.filter(isVideoTrack).length;
  if (videoCount !== 1) {
    issues.push({
      code: "track_count",
      message: "A reel has one video track.",
    });
  }
  if (project.tracks.filter((track) => track.kind === "caption").length > 1) {
    issues.push({
      code: "track_count",
      message: "A reel has one caption track.",
    });
  }
  if (project.tracks.filter(isAudioTrack).length > 1) {
    issues.push({
      code: "track_count",
      message: "A reel has one audio track.",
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

    if (track.kind === "caption") {
      const durationMs = timelineDurationMs(project);
      for (const line of track.lines) {
        if (seenClips.has(line.id)) {
          issues.push({
            code: "duplicate_clip_id",
            clipId: line.id,
            message: `Duplicate clip id ${line.id}.`,
          });
        }
        seenClips.add(line.id);
        for (const word of line.words) {
          if (word.t1 <= word.t0) {
            issues.push({
              code: "caption_range_empty",
              clipId: line.id,
              message: `${line.id} has a word that ends before it starts.`,
            });
          } else if (word.t1 > durationMs) {
            issues.push({
              code: "caption_out_of_range",
              clipId: line.id,
              message: `${line.id} ends at ${word.t1}ms, past the ${durationMs}ms timeline.`,
            });
          }
        }
      }
      continue;
    }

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
          } else if (track.kind === "video" && facts.hasVideo === false) {
            issues.push({
              code: "asset_no_video",
              assetId: clip.asset,
              message: `${clip.asset} has no video stream.`,
            });
          } else if (track.kind === "audio" && facts.hasAudio === false) {
            issues.push({
              code: "asset_no_audio",
              assetId: clip.asset,
              message: `${clip.asset} has no audio stream.`,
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

  if (opts.faces) issues.push(...faceIssues(project, opts.faces));

  const durationMs = timelineDurationMs(project);
  if (project.maxMs != null && durationMs > project.maxMs) {
    issues.push({
      code: "over_duration",
      message: `Timeline is ${durationMs}ms, over the ${project.maxMs}ms budget.`,
    });
  }

  return issues;
}

function faceIssues(project: Project, faces: Record<string, FaceIndex>): Issue[] {
  const issues: Issue[] = [];
  const story = project.tracks.find(isVideoTrack);
  const policy = facePolicy(project);
  for (const id of policy.blur) {
    if (policy.keep.has(id)) {
      issues.push({
        code: "face_conflict",
        message: `face:${id} is both blurred and kept.`,
      });
    }
  }

  const seen = new Set<string>();
  for (const clip of story?.clips ?? []) {
    if (clip.reframe) {
      const id = parseFaceRef(clip.reframe.follow);
      const index = id ? faces[clip.asset] : undefined;
      if (!id || !index) {
        issues.push({
          code: "face_index_missing",
          clipId: clip.id,
          assetId: clip.asset,
          message: `${clip.id} follows ${clip.reframe.follow}, but ${clip.asset} has no face index. Run clip index.`,
        });
      } else {
        const track = index.tracks.find((item) => item.id === id);
        if (!track) {
          issues.push({
            code: "face_unknown",
            clipId: clip.id,
            assetId: clip.asset,
            message: `${clip.asset} has no track ${clip.reframe.follow}.`,
          });
        } else if (!trackOverlaps(track, clip)) {
          issues.push({
            code: "face_unseen",
            clipId: clip.id,
            assetId: clip.asset,
            message: `${clip.reframe.follow} does not appear during ${clip.id}.`,
          });
        }
      }
    }

    const index = faces[clip.asset];
    if (!index) continue;
    for (const track of index.tracks) {
      const key = `${clip.asset}:${track.id}`;
      if (seen.has(key) || !trackOverlaps(track, clip)) continue;
      seen.add(key);
      if (policy.blur.has(track.id) || policy.keep.has(track.id)) continue;
      const still = track.still ? ` Look at ${track.still}.` : "";
      issues.push({
        code: "face_unhandled",
        assetId: clip.asset,
        message: `face:${track.id} in ${clip.asset} is neither blurred nor kept.${still}`,
      });
    }
  }

  const loaded = Object.keys(faces).length > 0;
  if (!loaded && (policy.blur.size > 0 || policy.keep.size > 0)) {
    issues.push({
      code: "face_index_missing",
      message: "Effects name face tracks, but no face index is loaded. Run clip index.",
    });
  }
  if (loaded) {
    for (const id of new Set([...policy.blur, ...policy.keep])) {
      const found = Object.values(faces).some((index) => index.tracks.some((track) => track.id === id));
      if (!found) {
        issues.push({
          code: "face_unknown",
          message: `No indexed track face:${id}.`,
        });
      }
    }
  }
  return issues;
}
