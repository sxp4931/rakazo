import { chown, lstat, mkdtemp, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { isGitCommit, parseGitStatusPorcelain } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import { conflictStrategy } from "./source-conflicts.js";
import type { Git } from "./source-git.js";
import {
  findUntrackedConflicts,
  isPreservedRuntimePath,
  parseNulList,
  UPDATER_GIT_CONFIG,
  withDetail,
} from "./source-git.js";
import type { SourceUpdateCandidate } from "./source-updater.js";

const COMMIT_LIMIT = 100;
const LIST_LIMIT = 300;
const SHALLOW_HISTORY =
  "The source checkout has a shallow history, so the official source cannot be compared. Ask an administrator to verify the checkout's origin, then run git fetch --unshallow as the service account that runs the updater and check again.";
const SHALLOW_BACKUP =
  "The source checkout has a shallow history, so its backup would not contain the full repository. Ask an administrator to verify the checkout's origin, then run git fetch --unshallow as the service account that runs the updater and check again.";
const UNREADABLE_DEPTH =
  "The source checkout's history depth could not be verified, so the update cannot be backed up safely. Check that the service account can read the checkout, then check again.";

export interface MergeSource {
  commit: string;
  fork: boolean;
}

export interface UpdatePlan {
  preview: SourceUpdateCandidate;
  sources: MergeSource[];
  officialHead: string | null;
  forkUrl?: string;
}

export type CheckoutInspection =
  | { ok: true; currentCommit: string; branch: string; untracked: string[] }
  | { ok: false; preview: SourceUpdateCandidate };

export function unavailable(
  reason: string | null,
  values: Partial<SourceUpdateCandidate> = {},
): SourceUpdateCandidate {
  return {
    status: "unavailable",
    reason: reason === null ? null : reason.slice(0, 500),
    currentCommit: null,
    targetCommit: null,
    branch: null,
    changedPaths: [],
    conflictingPaths: [],
    commits: [],
    commitCount: 0,
    changedFiles: [],
    fileCount: 0,
    ...values,
  };
}

/** Only exit 0 and exit 1 answer `--is-ancestor`; a timeout or other failure must not look negative. */
type AncestryAnswer = { known: true; answer: boolean } | { known: false; reason: string };

function historyReadFailure(operation: string, exitCode: number | null): string {
  return `The source history could not be read (${operation} exited ${exitCode ?? "without a code"}).`;
}

async function isAncestor(git: Git, ancestor: string, commit: string): Promise<AncestryAnswer> {
  const result = await git(["merge-base", "--is-ancestor", ancestor, commit]);
  if (result.ok) return { known: true, answer: true };
  if (result.exitCode === 1) return { known: true, answer: false };
  return { known: false, reason: historyReadFailure("merge-base --is-ancestor", result.exitCode) };
}

async function shallowHistory(
  git: Git,
): Promise<{ ok: true; shallow: boolean } | { ok: false; reason: string }> {
  const result = await git(["rev-parse", "--is-shallow-repository"]);
  if (!result.ok) {
    return {
      ok: false,
      reason: historyReadFailure("rev-parse --is-shallow-repository", result.exitCode),
    };
  }
  const depth = result.stdout.trim();
  if (depth !== "true" && depth !== "false") return { ok: false, reason: UNREADABLE_DEPTH };
  return { ok: true, shallow: depth === "true" };
}

/** Local edits in the live checkout, apart from the service's own runtime folders. */
export async function localChanges(git: Git): Promise<string[] | null> {
  const [tracked, untracked] = await Promise.all([
    git(["status", "--porcelain", "--untracked-files=no"]),
    git(["ls-files", "--others", "--exclude-standard", "-z"]),
  ]);
  if (!tracked.ok || !untracked.ok) return null;
  return [
    ...new Set([
      ...parseGitStatusPorcelain(tracked.stdout).changed,
      ...parseNulList(untracked.stdout).filter((file) => !isPreservedRuntimePath(file)),
    ]),
  ];
}

export async function inspectCheckout(deployDir: string, git: Git): Promise<CheckoutInspection> {
  const fail = (reason: string, values?: Partial<SourceUpdateCandidate>) =>
    ({ ok: false, preview: unavailable(reason, values) }) as const;
  if (!path.isAbsolute(deployDir)) return fail("The source checkout is unavailable.");
  const [top, head, branch, untracked, mergeHead] = await Promise.all([
    git(["rev-parse", "--show-toplevel"]),
    git(["rev-parse", "HEAD"]),
    git(["rev-parse", "--abbrev-ref", "HEAD"]),
    git(["ls-files", "--others", "--exclude-standard", "-z"]),
    git(["rev-parse", "--verify", "MERGE_HEAD"]),
  ]);
  const checkoutPath = await realpath(deployDir).catch(() => "");
  if (!top.ok || path.resolve(top.stdout.trim()) !== path.resolve(checkoutPath)) {
    return fail(withDetail("The source checkout could not be verified.", top.ok ? "" : top.output));
  }
  const currentCommit = head.ok ? head.stdout.trim() : "";
  const changes = await localChanges(git);
  if (!isGitCommit(currentCommit) || !branch.ok || !untracked.ok || changes === null) {
    return fail(
      "The source checkout could not be read. Check that the service account can read the checkout and its Git index, then check again.",
    );
  }
  const checkout = { currentCommit, branch: branch.stdout.trim() };
  if (mergeHead.ok) {
    return fail("Finish the Git operation already in progress before checking updates.", checkout);
  }
  if (changes.length > 0) {
    return fail(`Commit or move these local changes first: ${changes.slice(0, 3).join(", ")}`, {
      ...checkout,
      status: "dirty",
      changedPaths: changes.slice(0, LIST_LIMIT),
    });
  }
  return { ok: true, ...checkout, untracked: parseNulList(untracked.stdout) };
}

/** Runs `work` in a throwaway clone of the live checkout, so nothing live is touched. */
export async function withCandidate<T>(
  input: {
    deployDir: string;
    workDir: string;
    git: (cwd: string, args: string[]) => ReturnType<Git>;
  },
  work: (directory: string, git: Git) => Promise<T>,
): Promise<T> {
  const tempRoot = await mkdtemp(path.join(input.workDir, "rakazo-source-update-"));
  try {
    const owner = await lstat(input.deployDir);
    if (!owner.isDirectory() || owner.isSymbolicLink()) {
      throw new Error("The source checkout could not be verified.");
    }
    if (process.getuid?.() === 0) await chown(tempRoot, owner.uid, owner.gid);
    const directory = path.join(tempRoot, "candidate");
    const cloned = await input.git(tempRoot, [
      "clone",
      "--shared",
      "--no-hardlinks",
      "--no-checkout",
      "--",
      input.deployDir,
      directory,
    ]);
    if (!cloned.ok) {
      throw new Error(
        withDetail("A temporary review checkout could not be created.", cloned.output),
      );
    }
    return await work(directory, (args) => input.git(directory, args));
  } finally {
    // A leftover folder is harmless; failing here would roll back a healthy update.
    await bestEffort(
      "remove the temporary update checkout",
      rm(tempRoot, { recursive: true, force: true, maxRetries: 3 }),
    );
  }
}

/** Works out what an update would merge: the official branch and, if configured, the fork's. */
export async function planUpdate(input: {
  git: Git;
  liveGit: Git;
  checkout: Extract<CheckoutInspection, { ok: true }>;
  repoUrl: string;
  branch: string;
  forkRef: string | undefined;
  pinned?: { targetCommit: string; forkCommit?: string };
}): Promise<UpdatePlan> {
  const { git, checkout, pinned } = input;
  const current = checkout.currentCommit;
  const base = { currentCommit: current, branch: checkout.branch };
  const stop = (reason: string, values: Partial<SourceUpdateCandidate> = {}): UpdatePlan => ({
    preview: unavailable(reason, { ...base, ...values }),
    sources: [],
    officialHead: null,
  });
  const contains = async (ancestor: string, commit: string) => isAncestor(git, ancestor, commit);
  const fetchHead = async (url: string, ref: string) => {
    const fetched = await git(["fetch", "--no-tags", "--no-recurse-submodules", "--", url, ref]);
    if (!fetched.ok) return { commit: null, output: fetched.output };
    const resolved = await git(["rev-parse", "FETCH_HEAD^{commit}"]);
    const commit = resolved.stdout.trim();
    return { commit: resolved.ok && isGitCommit(commit) ? commit : null, output: resolved.output };
  };

  const official = await fetchHead(input.repoUrl, `refs/heads/${input.branch}`);
  if (!official.commit) {
    return stop(withDetail("Could not reach the official source repository.", official.output));
  }
  const officialTip = official.commit;
  let targetCommit = officialTip;
  if (pinned) {
    if (!isGitCommit(pinned.targetCommit)) return stop("The reviewed commit is invalid.");
    const reviewed = await contains(pinned.targetCommit, officialTip);
    if (!reviewed.known) return stop(reviewed.reason, { targetCommit: officialTip });
    if (!reviewed.answer) {
      return stop("The reviewed commit is no longer on the official branch. Check again.", {
        targetCommit: officialTip,
      });
    }
    targetCommit = pinned.targetCommit;
  }
  const common = await git(["merge-base", current, targetCommit]);
  if (!common.ok) {
    if (common.exitCode !== 1) {
      return stop(historyReadFailure("merge-base", common.exitCode), { targetCommit });
    }
    // Exit 1 also means "no common commit" when the live checkout's history stops early.
    const shallow = await shallowHistory(input.liveGit);
    if (!shallow.ok) return stop(shallow.reason, { targetCommit });
    if (shallow.shallow) return stop(SHALLOW_HISTORY, { targetCommit });
    return stop("The checkout and official source have no common commit.", { targetCommit });
  }

  let forkHead: string | undefined;
  let forkUrl: string | undefined;
  if (input.forkRef) {
    if (!(await git(["check-ref-format", input.forkRef])).ok) {
      return stop("The configured update branch is invalid.");
    }
    forkUrl = await forkRemote(input.liveGit, input.repoUrl);
    if (!forkUrl) return stop("The update branch needs a separate fork remote.");
    const fork = await fetchHead(forkUrl, input.forkRef);
    if (!fork.commit) return stop(withDetail("Could not read your update branch.", fork.output));
    forkHead = fork.commit;
  }
  let forkCommit: string | undefined;
  if (forkHead) {
    const contained = await contains(forkHead, current);
    if (!contained.known) return stop(contained.reason, { targetCommit });
    if (!contained.answer) forkCommit = forkHead;
  }
  if (pinned && forkCommit !== pinned.forkCommit) {
    return stop("Your update branch changed after review. Check again.", { targetCommit });
  }
  const sources: MergeSource[] = [];
  if (forkCommit) sources.push({ commit: forkCommit, fork: true });
  let inFork = false;
  if (forkCommit) {
    const answer = await contains(targetCommit, forkCommit);
    if (!answer.known) return stop(answer.reason, { targetCommit });
    inFork = answer.answer;
  }
  if (!inFork) {
    const answer = await contains(targetCommit, current);
    if (!answer.known) return stop(answer.reason, { targetCommit });
    if (!answer.answer) sources.push({ commit: targetCommit, fork: false });
  }
  const identity = { ...base, targetCommit, ...(forkCommit ? { forkCommit } : {}) };
  if (sources.length === 0) {
    return {
      preview: unavailable(null, { ...identity, status: "up-to-date" }),
      sources,
      officialHead: officialTip,
      forkUrl,
    };
  }

  const incoming = sources.map((source) => source.commit);
  const [log, count, ...diffs] = await Promise.all([
    git([
      "log",
      "--no-decorate",
      "--format=%H%x1f%s",
      `--max-count=${COMMIT_LIMIT}`,
      ...incoming,
      "--not",
      current,
    ]),
    git(["rev-list", "--count", ...incoming, "--not", current]),
    ...incoming.map((commit) =>
      git(["diff", "--name-only", "--no-renames", "-z", `${current}...${commit}`]),
    ),
  ]);
  if (!log.ok || !count.ok || diffs.some((diff) => !diff.ok)) {
    return stop("The incoming changes could not be summarized.", { targetCommit });
  }
  const changedFiles = [...new Set(diffs.flatMap((diff) => parseNulList(diff.stdout)))];
  const commits = log.stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [commit = "", ...subject] = line.split("\x1f");
      return { commit, subject: subject.join("\x1f").slice(0, 300) };
    })
    .filter((entry) => isGitCommit(entry.commit));
  const proven = {
    ...identity,
    commits,
    commitCount: Number(count.stdout.trim()) || commits.length,
    changedFiles: changedFiles.slice(0, LIST_LIMIT),
    fileCount: changedFiles.length,
  };
  // A shallow backup can pass `git bundle verify` but lacks the history a blank restore needs.
  const depth = await shallowHistory(input.liveGit);
  if (!depth.ok) {
    return {
      preview: unavailable(depth.reason, proven),
      sources: [],
      officialHead: officialTip,
      forkUrl,
    };
  }
  if (depth.shallow) {
    return {
      preview: unavailable(SHALLOW_BACKUP, proven),
      sources: [],
      officialHead: officialTip,
      forkUrl,
    };
  }
  const overwritten = await findUntrackedConflicts(input.liveGit, checkout.untracked, changedFiles);
  if (overwritten.length > 0) {
    return {
      preview: unavailable(null, {
        ...proven,
        status: "conflict",
        reason: "An incoming file would overwrite a local ignored or runtime file.",
        conflictingPaths: overwritten.slice(0, LIST_LIMIT),
      }),
      sources: [],
      officialHead: officialTip,
      forkUrl,
    };
  }
  return {
    preview: unavailable(null, { ...proven, status: "available" }),
    sources,
    officialHead: officialTip,
    forkUrl,
  };
}

/** Dry-runs the merge without a working tree and says which files would need merging. */
export async function previewConflicts(
  git: Git,
  plan: UpdatePlan,
  canResolve: boolean,
): Promise<SourceUpdateCandidate> {
  const { preview } = plan;
  let head = preview.currentCommit!;
  for (const [index, source] of plan.sources.entries()) {
    const merge = await git([
      "merge-tree",
      "--write-tree",
      "--name-only",
      "-z",
      head,
      source.commit,
    ]);
    if (merge.ok) {
      if (index === plan.sources.length - 1) break;
      const tree = merge.stdout.split("\0")[0]!;
      const joined = await git([
        ...UPDATER_GIT_CONFIG,
        "commit-tree",
        tree,
        "-p",
        head,
        "-p",
        source.commit,
        "-m",
        "preview",
      ]);
      if (!joined.ok) break;
      head = joined.stdout.trim();
      continue;
    }
    if (merge.exitCode !== 1) {
      return {
        ...preview,
        status: "unavailable",
        reason: withDetail("Could not verify that the changes merge safely.", merge.output).slice(
          0,
          500,
        ),
      };
    }
    const [, ...entries] = merge.stdout.split("\0");
    const conflicts = entries.slice(0, Math.max(entries.indexOf(""), 0));
    const manual = conflicts.filter((file) => conflictStrategy(file) === "manual");
    const listed = { ...preview, conflictingPaths: conflicts.slice(0, LIST_LIMIT) };
    if (manual.length > 0) {
      return {
        ...listed,
        status: "conflict",
        reason:
          "A database migration or a file that runs as root overlaps your changes. Merge it in your branch to continue.",
      };
    }
    if (!canResolve) {
      return {
        ...listed,
        status: "conflict",
        reason:
          "Official changes overlap your custom changes, and no model is available to merge them.",
      };
    }
    return listed;
  }
  return preview;
}

async function forkRemote(liveGit: Git, repoUrl: string): Promise<string | undefined> {
  const result = await liveGit(["remote", "get-url", "origin"]);
  const url = result.stdout.trim();
  const normalize = (value: string) => {
    const scp = /^(?:[^@/]+@)?([^:/]+):(.+)$/.exec(value);
    const parsed = URL.parse(value.includes("://") || !scp ? value : `ssh://${scp[1]}/${scp[2]}`);
    return (parsed ? `${parsed.hostname}${parsed.pathname}` : value)
      .replace(/\/$/, "")
      .replace(/\.git$/i, "")
      .toLowerCase();
  };
  return result.ok && url && normalize(url) !== normalize(repoUrl) ? url : undefined;
}
