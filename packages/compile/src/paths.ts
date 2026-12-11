import path from "node:path";
import type { Issue } from "@clipshell/schema";

/** Resolve a project-relative path and refuse anything that leaves the project. */
export function resolveInside(root: string, rel: string): string | null {
  if (path.isAbsolute(rel)) return null;
  const rootAbs = path.resolve(root);
  const abs = path.resolve(rootAbs, rel);
  const fromRoot = path.relative(rootAbs, abs);
  if (fromRoot === "" || fromRoot.startsWith("..") || path.isAbsolute(fromRoot)) return null;
  return abs;
}

export function resolveOutput(
  projectDir: string,
  outputPath: string,
): { abs: string; rel: string } | { issue: Issue } {
  const abs = resolveInside(projectDir, outputPath);
  if (!abs) {
    return {
      issue: {
        code: "output_escapes_project",
        message: `Refusing to write outside the project: ${outputPath}`,
      },
    };
  }
  const rel = path.relative(projectDir, abs);
  if (rel.split(path.sep)[0] === "media") {
    return {
      issue: {
        code: "output_in_media",
        message: "Refusing to write into media/. Renders go in renders/.",
      },
    };
  }
  return { abs, rel };
}
