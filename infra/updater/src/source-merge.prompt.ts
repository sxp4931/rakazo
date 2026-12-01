import type { ConflictSegment } from "./source-conflicts.js";

const WINDOW_LINES = 80;
const WHOLE_FILE_LIMIT = 90_000;

export function conflictPrompt(input: {
  file: string;
  segments: ConflictSegment[];
  customSubjects: string[];
  officialSubjects: string[];
}): string {
  const whole = renderFile(input.segments, Number.POSITIVE_INFINITY);
  const body = whole.length <= WHOLE_FILE_LIMIT ? whole : renderFile(input.segments, WINDOW_LINES);
  const count = input.segments.filter((segment) => "hunk" in segment).length;
  return [
    `File: ${input.file}`,
    subjectList("Commits from this fork that touch it:", input.customSubjects),
    subjectList("Official commits that touch it:", input.officialSubjects),
    `Resolve all ${count} numbered conflicts. Reply with one block per conflict:`,
    "@@RESOLVED 1@@\n<replacement lines for conflict 1>\n@@END 1@@",
    "",
    body,
  ]
    .filter((line) => line !== "")
    .join("\n");
}

export function repairPrompt(input: {
  failure: string;
  files: Array<{ file: string; content: string }>;
}): string {
  return [
    "The merged update failed validation:",
    input.failure,
    "",
    "Fix it by rewriting only the files that need to change. Reply with each changed file in full:",
    "@@FILE path/to/file@@\n<complete new contents>\n@@END FILE@@",
    "",
    ...input.files.map(({ file, content }) => `===== ${file} =====\n${content}`),
  ].join("\n");
}

function subjectList(title: string, subjects: string[]): string {
  return subjects.length ? [title, ...subjects.map((subject) => `- ${subject}`)].join("\n") : "";
}

function renderFile(segments: ConflictSegment[], windowLines: number): string {
  let index = 0;
  return segments
    .map((segment, position) => {
      if ("hunk" in segment) {
        index += 1;
        const { ours, base, theirs } = segment.hunk;
        return [
          `===== CONFLICT ${index}: THIS FORK =====`,
          ours,
          "===== COMMON ANCESTOR =====",
          base,
          "===== OFFICIAL =====",
          theirs,
          `===== END CONFLICT ${index} =====`,
        ].join("\n");
      }
      const lines = segment.text.split("\n");
      if (lines.length <= windowLines * 2) return segment.text;
      const head = position === 0 ? [] : lines.slice(0, windowLines);
      const tail = position === segments.length - 1 ? [] : lines.slice(-windowLines);
      return [...head, "===== UNCHANGED LINES OMITTED =====", ...tail].join("\n");
    })
    .join("\n");
}
