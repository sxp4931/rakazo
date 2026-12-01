/** One conflicted block of a file merged with `merge.conflictStyle=zdiff3`. */
export interface ConflictHunk {
  ours: string;
  base: string;
  theirs: string;
}

export type ConflictSegment = { text: string } | { hunk: ConflictHunk };

export type ConflictStrategy = "model" | "official" | "lockfile" | "manual";

const MARKER_LINE = /^(?:<{7}|\|{7}|={7}|>{7})(?: |\r?$)/m;

/** Installed and run as root on the server. */
const ROOT_RUN = /^infra\/(?:laptop\/|systemd\/|updater\/src\/host-control\.mjs$)/;
const TEST_SETUP =
  /(?:^|\/)(?:vitest[^/]*\.(?:ts|json)|pin-test-env\.ts)$|\.test-support\.|\/e2e\//;
const TEST_TITLE = /\b(?:it|test)(?:\.\w+)?\(\s*(["'`])((?:\\.|(?!\1)[^\\\n])*)\1/g;

/** Files that decide what a test proves, which a repair must not rewrite. */
export function isTestSetup(file: string): boolean {
  return TEST_SETUP.test(file);
}

/**
 * Test names a merge of this block must keep: every one either side has, except those one side
 * removed on purpose. Stops a merge from passing by dropping a test.
 */
export function droppedTests(hunk: ConflictHunk, resolution: string): string[] {
  const titles = (text: string) =>
    new Set([...text.matchAll(TEST_TITLE)].map((match) => match[2]!));
  const [base, ours, theirs, merged] = [hunk.base, hunk.ours, hunk.theirs, resolution].map(titles);
  return [...new Set([...ours!, ...theirs!])].filter(
    (title) =>
      !(base!.has(title) && !(ours!.has(title) && theirs!.has(title))) && !merged!.has(title),
  );
}

/**
 * How a conflicted path may be merged without a person. Migrations change stored data and some
 * files run as root, so a person decides those. Lockfiles and translation catalogs are
 * generated from other files.
 */
export function conflictStrategy(file: string): ConflictStrategy {
  if (/(?:^|\/)prisma\/migrations\//.test(file) || ROOT_RUN.test(file)) return "manual";
  if (file === "pnpm-lock.yaml") return "lockfile";
  if (/^packages\/i18n\/locales\/.+\.po$/.test(file)) return "official";
  return "model";
}

/** Splits a conflicted file into untouched text and conflict blocks; null if it has none. */
export function parseConflicts(content: string): ConflictSegment[] | null {
  const segments: ConflictSegment[] = [];
  let text = "";
  let hunk: ConflictHunk | null = null;
  let side: keyof ConflictHunk = "ours";
  for (const line of content.split(/(?<=\n)/)) {
    if (!hunk) {
      if (line.startsWith("<<<<<<< ")) {
        if (text) segments.push({ text });
        text = "";
        hunk = { ours: "", base: "", theirs: "" };
        side = "ours";
      } else {
        text += line;
      }
    } else if (side === "ours" && line.startsWith("||||||| ")) {
      side = "base";
    } else if (side !== "theirs" && /^=======\r?\n?$/.test(line)) {
      side = "theirs";
    } else if (side === "theirs" && line.startsWith(">>>>>>> ")) {
      segments.push({ hunk });
      hunk = null;
    } else {
      hunk[side] += line;
    }
  }
  if (hunk) return null;
  if (text) segments.push({ text });
  return segments.some((segment) => "hunk" in segment) ? segments : null;
}

/** Rebuilds the file, so everything outside the conflict blocks stays byte for byte. */
export function joinResolved(segments: ConflictSegment[], resolutions: string[]): string {
  let next = 0;
  return segments
    .map((segment) => ("text" in segment ? segment.text : (resolutions[next++] ?? "")))
    .join("");
}

export function parseResolutions(reply: string, count: number): string[] | null {
  const resolutions: string[] = [];
  for (let index = 1; index <= count; index += 1) {
    const block = readBlock(reply, `@@RESOLVED ${index}@@`, `@@END ${index}@@`);
    if (block === null || MARKER_LINE.test(block)) return null;
    resolutions.push(block);
  }
  return resolutions;
}

/** Whole-file rewrites, limited to the paths the updater offered. */
export function parseFileRewrites(reply: string, allowed: readonly string[]): Map<string, string> {
  const rewrites = new Map<string, string>();
  for (const file of allowed) {
    const block = readBlock(reply, `@@FILE ${file}@@`, "@@END FILE@@");
    if (block?.trim() && !MARKER_LINE.test(block)) rewrites.set(file, block);
  }
  return rewrites;
}

/** The lines between two marker lines, found by scanning so a long reply stays linear. */
function readBlock(reply: string, open: string, close: string): string | null {
  const lines = reply.split(/(?<=\n)/);
  const start = lines.findIndex((line) => line.trim() === open);
  if (start < 0) return null;
  const length = lines.slice(start + 1).findIndex((line) => line.trim() === close);
  return length < 0 ? null : lines.slice(start + 1, start + 1 + length).join("");
}
