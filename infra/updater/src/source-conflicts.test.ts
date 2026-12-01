import { describe, expect, it } from "vitest";
import {
  conflictStrategy,
  droppedTests,
  joinResolved,
  parseConflicts,
  parseFileRewrites,
  parseResolutions,
} from "./source-conflicts.js";
import { failureDetail } from "./source-git.js";

// Built here so this file never looks like it has an unresolved conflict itself.
const OPEN = "<".repeat(7);
const BASE = "|".repeat(7);
const SPLIT = "=".repeat(7);
const CLOSE = ">".repeat(7);

describe("source update conflicts", () => {
  const conflicted = `before\n${OPEN} HEAD\nours\n${BASE} base\nold\n${SPLIT}\ntheirs\n${CLOSE} abc\nafter\n`;

  it("replaces only the conflicting block", () => {
    const segments = parseConflicts(conflicted)!;
    expect(segments[1]).toEqual({ hunk: { ours: "ours\n", base: "old\n", theirs: "theirs\n" } });
    expect(joinResolved(segments, ["both\n"])).toBe("before\nboth\nafter\n");
  });

  it("rejects a file whose conflict never closes", () => {
    expect(parseConflicts(`${OPEN} HEAD\nours\n`)).toBeNull();
    expect(parseConflicts("plain\n")).toBeNull();
  });

  it.each([
    [
      "a block per conflict",
      "@@RESOLVED 1@@\na\n@@END 1@@\n@@RESOLVED 2@@\n@@END 2@@",
      ["a\n", ""],
    ],
    ["a missing block", "@@RESOLVED 1@@\na\n@@END 1@@", null],
    [
      "leftover markers",
      `@@RESOLVED 1@@\n${OPEN} HEAD\n@@END 1@@\n@@RESOLVED 2@@\n@@END 2@@`,
      null,
    ],
  ])("reads a reply with %s", (_name, reply, expected) => {
    expect(parseResolutions(reply, 2)).toEqual(expected);
  });

  it.each([
    ["a test one side added", { base: "", ours: 'it("mine")', theirs: "" }, "", ["mine"]],
    ["a test one side removed", { base: 'it("old")', ours: 'it("old")', theirs: "" }, "", []],
    [
      "nothing when all are kept",
      { base: "", ours: 'it("a")', theirs: 'test.each(rows)("b")' },
      'it("a")\ntest.each(rows)("b")',
      [],
    ],
  ])("reports %s when a merge of tests loses one", (_name, hunk, resolution, dropped) => {
    expect(droppedTests(hunk, resolution)).toEqual(dropped);
  });

  it("accepts rewrites only for the files it offered", () => {
    const reply = "@@FILE a.ts@@\nfixed\n@@END FILE@@\n@@FILE b.ts@@\nsneaky\n@@END FILE@@";
    expect([...parseFileRewrites(reply, ["a.ts"])]).toEqual([["a.ts", "fixed\n"]]);
  });

  it.each([
    ["infra/laptop/backup-laptop.sh", "manual"],
    ["infra/updater/src/host-control.mjs", "manual"],
    ["packages/db/prisma/migrations/0002_x/migration.sql", "manual"],
    ["pnpm-lock.yaml", "lockfile"],
    ["packages/i18n/locales/de/messages.po", "official"],
    ["apps/api/src/app.ts", "model"],
  ] as const)("merges %s by the %s strategy", (file, strategy) => {
    expect(conflictStrategy(file)).toBe(strategy);
  });

  it("removes credentials from the failure shown in Settings", () => {
    expect(
      failureDetail("connecting to postgres://app:hunter2@db/x\nPASSWORD=hunter2 rejected"),
    ).toBe("connecting to postgres://***@db/x | PASSWORD=*** rejected");
  });
});
