import type { BotTemplateListing } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import {
  botTemplateSearchTerms,
  botTemplateSnippet,
  highlightBotTemplateText,
  searchBotTemplates,
} from "./bot-template-search.js";

const template = (overrides: Partial<BotTemplateListing> = {}): BotTemplateListing => ({
  id: "weekly-digest",
  version: 1,
  name: "Weekly digest",
  summary: "A summary every Friday",
  description: "Sends a digest.",
  instructions: "Summarize the week from email and calendar.",
  skills: [],
  routines: [],
  apps: [],
  botId: null,
  ...overrides,
});

describe("botTemplateSearchTerms", () => {
  it("lower-cases, splits and drops repeats while keeping the typed order", () => {
    expect(botTemplateSearchTerms("  Inbox   digest inbox ")).toEqual(["inbox", "digest"]);
  });

  it("keeps a query usable when someone pastes too many words", () => {
    expect(botTemplateSearchTerms("a b c d e f g h i j")).toHaveLength(8);
  });
});

describe("searchBotTemplates", () => {
  it("returns every template, in order, for an empty query", () => {
    const first = template({ id: "first" });
    const second = template({ id: "second" });
    expect(searchBotTemplates([first, second], "  ").map((hit) => hit.template.id)).toEqual([
      "first",
      "second",
    ]);
  });

  it("matches name, summary and description without caring about case", () => {
    const digest = template();
    expect(searchBotTemplates([digest], "WEEKLY")).toHaveLength(1);
    expect(searchBotTemplates([digest], "friday")).toHaveLength(1);
    expect(searchBotTemplates([digest], "sends")).toHaveLength(1);
  });

  it("searches instructions and says which field matched", () => {
    const hit = searchBotTemplates([template()], "calendar")[0]!;
    expect(hit.field).toBe("instructions");
    expect(hit.snippet).toContain("calendar");
  });

  it("searches skill and routine text and keeps the matched name", () => {
    const withSkill = template({
      skills: [{ name: "Digest", description: "Writes the digest.", body: "Use the inbox." }],
    });
    expect(searchBotTemplates([withSkill], "inbox")[0]).toMatchObject({
      field: "skill",
      title: "Digest",
    });
    const withRoutine = template({
      routines: [{ name: "Friday send", prompt: "Send it at noon.", crons: ["0 12 * * 5"] }],
    });
    expect(searchBotTemplates([withRoutine], "noon")[0]).toMatchObject({
      field: "routine",
      title: "Friday send",
    });
  });

  it("needs every word, and only returns what has all of them", () => {
    const digest = template();
    const other = template({ id: "other", name: "Inbox triage", summary: "Sorts email" });
    expect(
      searchBotTemplates([digest, other], "friday email").map((hit) => hit.template.id),
    ).toEqual(["weekly-digest"]);
    expect(searchBotTemplates([digest, other], "friday missing")).toEqual([]);
  });

  it("keeps markup as text, so a template cannot inject a tag into a snippet", () => {
    const hit = searchBotTemplates(
      [template({ instructions: "Never write <img src=x>." })],
      "img",
    )[0]!;
    expect(hit.snippet).toContain("<img src=x>");
  });
});

describe("botTemplateSnippet", () => {
  it("collapses whitespace and shows the words around the match", () => {
    const snippet = botTemplateSnippet("One\n\nTwo   three four", ["three"], 12);
    expect(snippet).toContain("Two three");
    expect(snippet).not.toContain("\n");
    expect(snippet.startsWith("…")).toBe(true);
  });

  it("marks a shortened start and end with an ellipsis", () => {
    const text = `${"before ".repeat(20)}needle${" after".repeat(20)}`;
    const snippet = botTemplateSnippet(text, ["needle"], 40);
    expect(snippet.startsWith("…")).toBe(true);
    expect(snippet.endsWith("…")).toBe(true);
    expect(snippet).toContain("needle");
  });

  it("returns nothing for text that is only whitespace", () => {
    expect(botTemplateSnippet(" \n\t ", ["anything"])).toBe("");
  });
});

describe("highlightBotTemplateText", () => {
  it("splits text into plain and matched parts, keeping every character", () => {
    const parts = highlightBotTemplateText("Inbox inboxes", ["inbox"]);
    expect(parts.map((part) => part.text).join("")).toBe("Inbox inboxes");
    expect(parts.filter((part) => part.match).map((part) => part.text)).toEqual(["Inbox", "inbox"]);
  });

  it("merges overlapping terms and finds every occurrence", () => {
    const parts = highlightBotTemplateText("email mailbox", ["mail", "email"]);
    expect(parts.filter((part) => part.match).map((part) => part.text)).toEqual(["email", "mail"]);
    expect(parts.map((part) => part.text).join("")).toBe("email mailbox");
  });

  it("leaves text alone when nothing matches", () => {
    expect(highlightBotTemplateText("Weekly digest", ["missing"])).toEqual([
      { text: "Weekly digest", match: false },
    ]);
  });
});
