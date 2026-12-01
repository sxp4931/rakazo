import { lstat, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  conflictStrategy,
  droppedTests,
  isTestSetup,
  joinResolved,
  parseConflicts,
  parseFileRewrites,
  parseResolutions,
} from "./source-conflicts.js";
import type { Git } from "./source-git.js";
import { parseNulList, UPDATER_GIT_CONFIG, withDetail } from "./source-git.js";
import { conflictPrompt, repairPrompt } from "./source-merge.prompt.js";
import type { SourceModel } from "./source-model-client.js";

const PROMPT_LIMIT = 180_000;
const REPAIR_FILE_LIMIT = 4;
const REPAIR_FILE_SIZE = 60_000;

const MANIFEST = /(?:^|\/)package\.json$|^pnpm-workspace\.yaml$/;
export const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;

export class MergeBlockedError extends Error {
  constructor(
    message: string,
    readonly paths: string[] = [],
  ) {
    super(message);
  }
}

export interface MergeContext {
  directory: string;
  git: Git;
  model: SourceModel | undefined;
  /** Rebuilds the lockfile after a lockfile conflict. */
  refreshLockfile: () => Promise<{ ok: boolean; output: string }>;
  officialCommit: string;
}

/**
 * Merges each source into the temporary checkout. Git does the whole merge; the model only
 * writes the replacement for blocks Git could not combine.
 */
export async function mergeSources(
  context: MergeContext,
  sources: Array<{ commit: string; fork: boolean }>,
): Promise<{ mergeCommit: string; resolvedPaths: string[] }> {
  const resolvedPaths: string[] = [];
  for (const source of sources) {
    const merged = await context.git([
      ...UPDATER_GIT_CONFIG,
      "-c",
      "merge.conflictStyle=zdiff3",
      "merge",
      // The fork's history is kept exactly when it already contains the installed commit.
      source.fork ? "--ff" : "--no-ff",
      "--no-edit",
      source.commit,
    ]);
    if (merged.ok) continue;
    resolvedPaths.push(...(await resolveConflicts(context, source.commit, merged.output)));
  }
  const head = await context.git(["rev-parse", "HEAD"]);
  if (!head.ok) throw new MergeBlockedError("The merged revision could not be read.");
  return { mergeCommit: head.stdout.trim(), resolvedPaths: [...new Set(resolvedPaths)] };
}

async function resolveConflicts(
  context: MergeContext,
  source: string,
  mergeOutput: string,
): Promise<string[]> {
  const unmerged = await context.git(["diff", "--name-only", "--diff-filter=U", "-z"]);
  const files = unmerged.ok ? parseNulList(unmerged.stdout) : [];
  if (files.length === 0) {
    throw new MergeBlockedError(withDetail("Git could not merge the update.", mergeOutput));
  }
  const manual = files.filter((file) => conflictStrategy(file) === "manual");
  if (manual.length > 0) {
    throw blocked(manual, "migrations and files that run as root need a manual merge");
  }

  let lockfile = false;
  for (const file of files) {
    const strategy = conflictStrategy(file);
    if (strategy === "lockfile" || strategy === "official") {
      const taken = await context.git(["checkout", "--theirs", "--", file]);
      if (!taken.ok) throw blocked([file], "it was removed on one side");
      lockfile ||= strategy === "lockfile";
    } else {
      await resolveWithModel(context, source, file);
    }
    if (strategy !== "lockfile") await stage(context, [file]);
  }
  if (lockfile || files.some((file) => MANIFEST.test(file))) {
    await rebuildLockfile(context);
    await stage(context, ["pnpm-lock.yaml"]);
  }
  await commit(
    context,
    [
      "merge: integrate official updates",
      "",
      "Resolved automatically:",
      ...files.map((f) => `- ${f}`),
    ].join("\n"),
  );
  return files;
}

async function rebuildLockfile(context: MergeContext) {
  const refreshed = await context.refreshLockfile();
  if (!refreshed.ok) {
    throw new MergeBlockedError(
      withDetail("The dependency lockfile could not be rebuilt.", refreshed.output),
      ["pnpm-lock.yaml"],
    );
  }
}

/** For a lockfile that merged cleanly but no longer matches the merged manifests. */
export async function repairLockfile(context: MergeContext): Promise<boolean> {
  await rebuildLockfile(context);
  const changed = await context.git(["diff", "--quiet", "--", "pnpm-lock.yaml"]);
  if (changed.ok) return false;
  await stage(context, ["pnpm-lock.yaml"]);
  await commit(context, "merge: rebuild the dependency lockfile");
  return true;
}

async function resolveWithModel(context: MergeContext, source: string, file: string) {
  if (!context.model) throw blocked([file], "no model is available to merge it");
  // Both sides must be regular files: a delete, symlink or submodule is a person's decision.
  const stages = await context.git(["ls-files", "--unmerged", "-z", "--", file]);
  const entries = parseNulList(stages.stdout).map((entry) => entry.split(/\s+/));
  const sides = entries.filter(([, , number]) => number === "2" || number === "3");
  if (sides.length !== 2 || sides.some(([mode]) => !mode?.startsWith("100"))) {
    throw blocked([file], "one side deleted or replaced it");
  }
  const target = path.join(context.directory, file);
  if (!(await lstat(target)).isFile()) throw blocked([file], "it is not a regular file");
  const content = await readFile(target, "utf8");
  const segments = content.includes("\0") ? null : parseConflicts(content);
  if (!segments) throw blocked([file], "it cannot be merged as text");

  const [customSubjects, officialSubjects] = await Promise.all([
    subjects(context, `${context.officialCommit}..HEAD`, file),
    subjects(context, `HEAD..${source}`, file),
  ]);
  const prompt = conflictPrompt({
    file,
    segments,
    customSubjects,
    officialSubjects,
  });
  if (prompt.length > PROMPT_LIMIT) throw blocked([file], "the conflict is too large");
  const count = segments.filter((segment) => "hunk" in segment).length;
  const model = context.model;
  const ask = async () => {
    const reply = await model.complete("resolve", prompt);
    if (!reply.ok) throw blocked([file], reply.reason);
    const parsed = parseResolutions(reply.text, count);
    const hunks = segments.flatMap((segment) => ("hunk" in segment ? [segment.hunk] : []));
    const weakens =
      TEST_FILE.test(file) &&
      parsed?.some((resolution, index) => droppedTests(hunks[index]!, resolution).length > 0);
    return weakens ? null : parsed;
  };
  // A model sometimes ignores the reply format once, so it is asked a second time.
  const resolutions = (await ask()) ?? (await ask());
  if (!resolutions) throw blocked([file], "the model did not return a usable merge");
  await writeFile(target, joinResolved(segments, resolutions));
}

/**
 * Lets the model fix code that merged cleanly but no longer fits, such as a custom caller of a
 * renamed function. Only this fork's own files are offered, and never tests, so a repair
 * cannot pass by weakening the checks.
 */
export async function repairMerge(context: MergeContext, failure: string): Promise<string[]> {
  if (!context.model) return [];
  const touched = await context.git([
    "diff",
    "--name-only",
    "--no-renames",
    "--diff-filter=AM",
    "-z",
    context.officialCommit,
    "HEAD",
  ]);
  if (!touched.ok) return [];
  const files: Array<{ file: string; content: string }> = [];
  for (const file of parseNulList(touched.stdout)) {
    if (files.length === REPAIR_FILE_LIMIT) break;
    // Tools run from the package folder, so errors name files relative to it.
    const packagePath = file.replace(/^(?:apps|packages|infra)\/[^/]+\//, "");
    if (!/\.[cm]?[jt]sx?$/.test(file) || TEST_FILE.test(file)) continue;
    if (conflictStrategy(file) !== "model" || isTestSetup(file)) continue;
    if (!failure.includes(packagePath)) continue;
    const target = path.join(context.directory, file);
    if (!(await lstat(target)).isFile()) continue;
    const content = await readFile(target, "utf8");
    if (content.length <= REPAIR_FILE_SIZE) files.push({ file, content });
  }
  if (files.length === 0) return [];
  const reply = await context.model.complete("repair", repairPrompt({ failure, files }));
  if (!reply.ok) return [];
  const rewrites = parseFileRewrites(
    reply.text,
    files.map(({ file }) => file),
  );
  for (const { file, content } of files) {
    if (rewrites.get(file) === content) rewrites.delete(file);
  }
  for (const [file, content] of rewrites) {
    await writeFile(path.join(context.directory, file), content);
  }
  if (rewrites.size === 0) return [];
  const paths = [...rewrites.keys()];
  await stage(context, paths);
  await commit(
    context,
    [
      "merge: repair custom code for official updates",
      "",
      ...paths.map((file) => `- ${file}`),
    ].join("\n"),
  );
  return paths;
}

function blocked(files: string[], reason: string): MergeBlockedError {
  return new MergeBlockedError(
    `${files.slice(0, 3).join(", ")} could not be merged: ${reason}.`,
    files,
  );
}

async function subjects(context: MergeContext, range: string, file: string): Promise<string[]> {
  const log = await context.git([
    "log",
    "--no-merges",
    "--format=%s",
    "-n",
    "15",
    range,
    "--",
    file,
  ]);
  return log.ok ? log.stdout.split("\n").filter(Boolean) : [];
}

async function stage(context: MergeContext, files: string[]) {
  const added = await context.git(["add", "--", ...files]);
  if (!added.ok) throw blocked(files, "the result could not be staged");
}

async function commit(context: MergeContext, message: string) {
  const committed = await context.git([...UPDATER_GIT_CONFIG, "commit", "-m", message]);
  if (!committed.ok) {
    throw new MergeBlockedError(withDetail("The merge could not be committed.", committed.output));
  }
}
