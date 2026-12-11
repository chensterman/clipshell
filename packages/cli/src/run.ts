import { access, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import {
  checkProject,
  planRender,
  resolveInside,
  resolveOutput,
  type AssetFacts,
  type RenderProfile,
  type VideoEncoder,
} from "@clipshell/compile";
import { parseProject, timelineDurationMs, type Issue, type Project } from "@clipshell/schema";
import { detectVideoEncoder, probeMedia, runFfmpeg } from "./media.ts";

export type Io = {
  cwd?: string;
  stdout?: (chunk: string) => void;
  stderr?: (chunk: string) => void;
};

type Flags = {
  json: boolean;
  dryRun: boolean;
  profile: RenderProfile;
  out?: string;
  file?: string;
};

type CommandParse =
  | { command: "check" | "render"; flags: Flags }
  | { help: true }
  | { error: string };

const HELP = `clip check [reel.yaml] [--json]
clip render [reel.yaml] [--profile preview|final] [--out renders/preview.mp4] [--dry-run] [--json]

Check a reel timeline and render hard cuts to a vertical frame.
Wider sources are center-cropped. Face-follow reframing comes later.
`;

export async function run(argv: string[], io: Io = {}): Promise<number> {
  const stdout = io.stdout ?? ((chunk: string) => process.stdout.write(chunk));
  const stderr = io.stderr ?? ((chunk: string) => process.stderr.write(chunk));
  const cwd = io.cwd ?? process.cwd();
  const parsed = parseArgv(argv);

  if ("error" in parsed) {
    stderr(`${parsed.error}${HELP}`);
    return 1;
  }
  if ("help" in parsed) {
    stdout(HELP);
    return 0;
  }

  const file = path.resolve(cwd, parsed.flags.file ?? "reel.yaml");
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch {
    return emit(stdout, stderr, parsed.flags.json, {
      ok: false,
      issues: [{ code: "project_missing", message: `Cannot read ${file}.` }],
    });
  }

  const loaded = parseProject(text);
  if (!loaded.ok) {
    return emit(stdout, stderr, parsed.flags.json, { ok: false, issues: loaded.issues });
  }

  const projectDir = path.dirname(file);
  const { facts, issues: probeIssues } = await loadFacts(loaded.project, projectDir);
  const issues = [...probeIssues, ...checkProject(loaded.project, { projectDir, facts })];
  const clipCount = loaded.project.tracks.reduce((sum, track) => sum + track.clips.length, 0);
  const summary = {
    durationMs: timelineDurationMs(loaded.project),
    width: loaded.project.size[0],
    height: loaded.project.size[1],
    clipCount,
    issues,
  };

  if (parsed.command === "check" || issues.length > 0) {
    return emit(stdout, stderr, parsed.flags.json, { ok: issues.length === 0, ...summary });
  }

  const outputPath = parsed.flags.out ?? `renders/${parsed.flags.profile}.mp4`;
  const output = resolveOutput(projectDir, outputPath);
  if ("issue" in output) {
    return emit(stdout, stderr, parsed.flags.json, { ok: false, issues: [output.issue] });
  }

  const hasAudio = Object.fromEntries(
    Object.entries(facts).map(([id, fact]) => [id, fact.hasAudio === true]),
  );
  let encoder: VideoEncoder = parsed.flags.profile === "final" ? await detectVideoEncoder() : "libx264";
  let plan = planRender({
    project: loaded.project,
    projectDir,
    hasAudio,
    profile: parsed.flags.profile,
    outputPath,
    videoEncoder: encoder,
  });

  if (parsed.flags.dryRun) {
    return emit(stdout, stderr, parsed.flags.json, {
      ok: true,
      dryRun: true,
      output: output.rel,
      durationMs: plan.durationMs,
      width: plan.width,
      height: plan.height,
      profile: parsed.flags.profile,
      encoder,
      args: plan.args,
    });
  }

  await mkdir(path.dirname(output.abs), { recursive: true });
  const log = parsed.flags.json ? undefined : stderr;
  try {
    await runFfmpeg(plan.args, log);
  } catch (error) {
    if (encoder !== "h264_videotoolbox") {
      return emit(stdout, stderr, parsed.flags.json, {
        ok: false,
        issues: [{ code: "render_failed", message: errorText(error) }],
      });
    }
    encoder = "libx264";
    plan = planRender({
      project: loaded.project,
      projectDir,
      hasAudio,
      profile: parsed.flags.profile,
      outputPath,
      videoEncoder: encoder,
    });
    stderr("VideoToolbox encode failed. Retrying with libx264.\n");
    try {
      await runFfmpeg(plan.args, log);
    } catch (fallback) {
      return emit(stdout, stderr, parsed.flags.json, {
        ok: false,
        issues: [{ code: "render_failed", message: errorText(fallback) }],
      });
    }
  }

  return emit(stdout, stderr, parsed.flags.json, {
    ok: true,
    output: output.rel,
    durationMs: plan.durationMs,
    width: plan.width,
    height: plan.height,
    profile: parsed.flags.profile,
    encoder,
  });
}

async function loadFacts(
  project: Project,
  projectDir: string,
): Promise<{ facts: Record<string, AssetFacts>; issues: Issue[] }> {
  const facts: Record<string, AssetFacts> = {};
  const issues: Issue[] = [];
  for (const [id, asset] of Object.entries(project.assets)) {
    const abs = resolveInside(projectDir, asset.src);
    if (!abs) {
      facts[id] = { exists: false };
      continue;
    }
    try {
      await access(abs);
    } catch {
      facts[id] = { exists: false };
      continue;
    }
    try {
      const probe = await probeMedia(abs);
      facts[id] = { exists: true, ...probe };
    } catch (error) {
      facts[id] = { exists: true, hasVideo: false };
      issues.push({
        code: "probe_failed",
        assetId: id,
        message: errorText(error),
      });
    }
  }
  return { facts, issues };
}

function emit(
  stdout: (chunk: string) => void,
  stderr: (chunk: string) => void,
  json: boolean,
  report: { ok: boolean; issues?: Issue[]; [key: string]: unknown },
): number {
  if (json) {
    stdout(`${JSON.stringify(report, null, 2)}\n`);
    return report.ok ? 0 : 1;
  }
  if (!report.ok) {
    const issues = report.issues ?? [];
    stderr(`${issues.length} ${issues.length === 1 ? "issue" : "issues"}\n`);
    for (const issue of issues) stderr(`  ${issue.code}  ${issue.message}\n`);
    return 1;
  }
  const duration = typeof report.durationMs === "number" ? `${(report.durationMs / 1000).toFixed(1)}s` : "";
  const frame = `${report.width}×${report.height}`;
  if (report.dryRun === true) {
    const args = Array.isArray(report.args) ? report.args.map(String) : [];
    stdout(`dry run  ${duration}  ${frame}\nffmpeg ${shellJoin(args)}\n`);
  } else if (typeof report.output === "string") {
    stdout(`wrote ${report.output}  ${duration}  ${frame}\n`);
  } else {
    stdout(`ok  ${duration}  ${report.clipCount} clips  ${frame}\n`);
  }
  return 0;
}

function parseArgv(argv: string[]): CommandParse {
  if (argv.includes("--help") || argv.includes("-h")) return { help: true };
  if (argv.length === 0) return { error: "Missing command.\n" };
  const [command, ...rest] = argv;
  if (command !== "check" && command !== "render") return { error: `Unknown command ${command}.\n` };

  const flags: Flags = { json: false, dryRun: false, profile: "preview" };
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index] ?? "";
    if (arg === "--json") flags.json = true;
    else if (arg === "--dry-run") flags.dryRun = true;
    else if (arg === "--profile") {
      const value = rest[(index += 1)];
      if (value !== "preview" && value !== "final") return { error: "--profile expects preview or final.\n" };
      flags.profile = value;
    } else if (arg === "--out") {
      const value = rest[(index += 1)];
      if (!value) return { error: "--out expects a path.\n" };
      flags.out = value;
    } else if (arg.startsWith("-")) {
      return { error: `Unknown flag ${arg}.\n` };
    } else if (!flags.file) {
      flags.file = arg;
    } else {
      return { error: `Unexpected argument ${arg}.\n` };
    }
  }
  return { command, flags };
}

function shellJoin(args: string[]): string {
  return args
    .map((arg) => (/[^A-Za-z0-9_./:=+-]/.test(arg) ? `'${arg.replaceAll("'", `'\\''`)}'` : arg))
    .join(" ");
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
