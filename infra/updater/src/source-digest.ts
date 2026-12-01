import type { SourceUpdateDigest } from "@rakazo/contracts";
import { isGitCommit } from "@rakazo/core";
import type { Git } from "./source-git.js";

const WINDOW = "--since=7.days.ago";
const LISTED_LIMIT = 100;
const SUMMARIZED_LIMIT = 500;

/** The official changes of the past week, marked by whether this installation has them. */
export async function collectDigest(
  git: Git,
  input: { head: string; installed: string; previous: SourceUpdateDigest | null; now: Date },
): Promise<{ digest: SourceUpdateDigest; subjects: string[] } | null> {
  const [log, pending] = await Promise.all([
    git(["log", "--first-parent", WINDOW, "--no-decorate", "--format=%H%x1f%cI%x1f%s", input.head]),
    git(["rev-list", "--first-parent", WINDOW, `${input.installed}..${input.head}`]),
  ]);
  if (!log.ok || !pending.ok) return null;
  const missing = new Set(pending.stdout.split("\n").filter(Boolean));
  const commits = log.stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [commit = "", date = "", ...subject] = line.split("\x1f");
      return {
        commit,
        date,
        subject: subject.join("\x1f").slice(0, 300),
        installed: !missing.has(commit),
      };
    })
    .filter((entry) => isGitCommit(entry.commit));
  return {
    digest: {
      generatedAt: input.now.toISOString(),
      headCommit: input.head,
      summary: input.previous?.headCommit === input.head ? input.previous.summary : null,
      commitCount: commits.length,
      pendingCount: commits.filter((entry) => !entry.installed).length,
      commits: commits.slice(0, LISTED_LIMIT),
    },
    subjects: commits.slice(0, SUMMARIZED_LIMIT).map((entry) => entry.subject),
  };
}
