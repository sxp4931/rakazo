import type { CommandResult } from "./index.js";

export type Git = (args: string[]) => Promise<CommandResult>;

/** Git identity and hook settings for commits the updater makes in its temporary checkout. */
export const UPDATER_GIT_CONFIG = [
  "-c",
  "user.name=Rakazo",
  "-c",
  "user.email=updates@rakazo.local",
  "-c",
  "core.hooksPath=/dev/null",
];

const RUNTIME_SUPPORT_ROOTS = new Set([
  ".config",
  ".corepack",
  ".local",
  ".npm",
  ".pnpm",
  ".state",
]);
const DETAIL_LINES = 4;
const DETAIL_LIMIT = 280;

export function isPreservedRuntimePath(file: string): boolean {
  return RUNTIME_SUPPORT_ROOTS.has(file.split("/")[0] ?? "");
}

export function parseNulList(value: string): string[] {
  return value.split("\0").filter(Boolean);
}

function overlapsPath(left: string, right: string): boolean {
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

/** Incoming files that would overwrite something Git does not track in the live checkout. */
export async function findUntrackedConflicts(
  git: Git,
  untracked: string[],
  targetFiles: string[],
): Promise<string[]> {
  const conflicts: string[] = [];
  for (let offset = 0; offset < targetFiles.length; offset += 100) {
    const targets = targetFiles.slice(offset, offset + 100);
    const ignored = await git([
      "ls-files",
      "--others",
      "--ignored",
      "--exclude-standard",
      "-z",
      "--",
      ...targets.map((file) => `:(literal)${file}`),
    ]);
    if (!ignored.ok) return targets;
    const untrackedPaths = [...untracked, ...parseNulList(ignored.stdout)];
    conflicts.push(
      ...targets.filter((target) => untrackedPaths.some((file) => overlapsPath(file, target))),
    );
  }
  return [...new Set(conflicts)];
}

/** The last meaningful lines of a failed command, safe to show in Settings. */
export function failureDetail(output: string): string {
  const lines = output
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strips terminal colors.
    .replace(/\u001b\[[0-9;]*m/g, "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-DETAIL_LINES)
    .join(" | ")
    .replace(/(\w+:\/\/)[^/\s:@]+(?::[^/\s@]+)?@/g, "$1***@")
    .replace(/((?:password|token|secret|api[_-]?key)\w*\s*[=:]\s*)[^\s|]+/gi, "$1***");
  return lines.length > DETAIL_LIMIT ? `…${lines.slice(-DETAIL_LIMIT)}` : lines;
}

export function withDetail(message: string, output: string | undefined): string {
  const detail = output ? failureDetail(output) : "";
  return detail ? `${message} ${detail}` : message;
}
