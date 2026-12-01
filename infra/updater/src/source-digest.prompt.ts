const SUBJECT_LIMIT = 140;
const CONTEXT_LIMIT = 40_000;

export function digestPrompt(subjects: string[], total: number): string {
  const lines = subjects.map(
    (subject) => `- ${subject.replace(/\s+/g, " ").slice(0, SUBJECT_LIMIT)}`,
  );
  const omitted = total > lines.length ? `\n- …and ${total - lines.length} more changes` : "";
  return `Changes from the past seven days, newest first:\n${lines.join("\n").slice(0, CONTEXT_LIMIT)}${omitted}`;
}
