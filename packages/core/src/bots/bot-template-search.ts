import type { BotTemplateListing } from "@rakazo/contracts";

/** Where a search found a template. Name and summary are already on the card. */
export type BotTemplateSearchField =
  | "name"
  | "summary"
  | "description"
  | "instructions"
  | "skill"
  | "routine";

export type BotTemplateSearchHit = {
  template: BotTemplateListing;
  field: BotTemplateSearchField;
  /** The skill or routine that matched, when `field` is one of those. */
  title: string | null;
  /** Plain text around the first match, collapsed to one paragraph. */
  snippet: string;
};

export type BotTemplateTextPart = { text: string; match: boolean };

/** More terms than this only make the query impossible to satisfy by accident. */
const MAX_TERMS = 8;
const SNIPPET_LENGTH = 140;

/** The words of a query, lower-cased and without repeats, in the order typed. */
export function botTemplateSearchTerms(query: string): string[] {
  const terms: string[] = [];
  for (const term of query.toLocaleLowerCase().split(/\s+/)) {
    if (!term || terms.includes(term)) continue;
    terms.push(term);
    if (terms.length === MAX_TERMS) break;
  }
  return terms;
}

type SearchableField = { field: BotTemplateSearchField; title: string | null; text: string };

/** Everything a search reads, in the order that decides which match to show first. */
function searchableFields(template: BotTemplateListing): SearchableField[] {
  const fields: SearchableField[] = [
    { field: "name", title: null, text: template.name },
    { field: "summary", title: null, text: template.summary },
    { field: "description", title: null, text: template.description },
    { field: "instructions", title: null, text: template.instructions },
  ];
  for (const skill of template.skills) {
    fields.push({
      field: "skill",
      title: skill.name,
      text: `${skill.description}\n${skill.body}`,
    });
  }
  for (const routine of template.routines) {
    fields.push({ field: "routine", title: routine.name, text: routine.prompt });
  }
  return fields;
}

function contains(haystack: string, term: string): boolean {
  return haystack.toLocaleLowerCase().includes(term);
}

/** One plain-text paragraph around the first matched word, never markup. */
export function botTemplateSnippet(text: string, terms: string[], length = SNIPPET_LENGTH): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (!flat) return "";
  const lower = flat.toLocaleLowerCase();
  let index = -1;
  for (const term of terms) {
    const at = lower.indexOf(term);
    if (at !== -1 && (index === -1 || at < index)) index = at;
  }
  if (index === -1) return flat.slice(0, length).trimEnd();
  const start = Math.max(0, index - Math.floor(length / 3));
  const end = Math.min(flat.length, start + length);
  const slice = flat.slice(start, end).trim();
  return `${start > 0 ? "…" : ""}${slice}${end < flat.length ? "…" : ""}`;
}

/**
 * The template's text split into plain and matched parts. Text is returned as data for React to
 * escape; a query never becomes a regular expression or markup.
 */
export function highlightBotTemplateText(text: string, terms: string[]): BotTemplateTextPart[] {
  if (!text) return [];
  const lower = text.toLocaleLowerCase();
  const ranges: [number, number][] = [];
  for (const term of terms) {
    if (!term) continue;
    let from = 0;
    for (let guard = 0; guard < 100; guard += 1) {
      const at = lower.indexOf(term, from);
      if (at === -1) break;
      ranges.push([at, at + term.length]);
      from = at + Math.max(term.length, 1);
    }
  }
  if (ranges.length === 0) return [{ text, match: false }];
  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged: [number, number][] = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
    else merged.push([...range]);
  }
  const parts: BotTemplateTextPart[] = [];
  let cursor = 0;
  for (const [start, end] of merged) {
    if (start > cursor) parts.push({ text: text.slice(cursor, start), match: false });
    parts.push({ text: text.slice(start, end), match: true });
    cursor = end;
  }
  if (cursor < text.length) parts.push({ text: text.slice(cursor), match: false });
  return parts;
}

/** The templates matching every word of the query, in the order they were given. */
export function searchBotTemplates(
  templates: BotTemplateListing[],
  query: string,
): BotTemplateSearchHit[] {
  const terms = botTemplateSearchTerms(query);
  if (terms.length === 0) {
    return templates.map((template) => ({
      template,
      field: "name",
      title: null,
      snippet: "",
    }));
  }
  const hits: BotTemplateSearchHit[] = [];
  for (const template of templates) {
    const fields = searchableFields(template);
    const all = fields.map((field) => field.text.toLocaleLowerCase()).join("\n");
    if (!terms.every((term) => all.includes(term))) continue;
    const found =
      fields.find((field) => terms.some((term) => contains(field.text, term))) ?? fields[0]!;
    hits.push({
      template,
      field: found.field,
      title: found.title,
      snippet: botTemplateSnippet(found.text, terms),
    });
  }
  return hits;
}
