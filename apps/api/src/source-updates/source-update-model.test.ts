import type { AgentRunRequest, AgentRuntime } from "@rakazo/adapter-kit";
import { ModelAccountError } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { completeSourceUpdateTask } from "./source-update-model.js";

function setup(reply: string, ownerUserId: string | null = "owner-1") {
  let received: AgentRunRequest | undefined;
  const runtime = {
    describe: () => ({ capabilities: { scripted: false, streaming: true } }),
    run: (request: AgentRunRequest) => {
      received = request;
      return (async function* () {
        yield { type: "done" as const, text: reply };
      })();
    },
  } as unknown as AgentRuntime;
  const prisma = {
    deploymentSettings: { findUnique: vi.fn(async () => ({ ownerUserId })) },
    spaceMember: { findFirst: vi.fn(async () => ({ spaceId: "space-1" })) },
  } as unknown as PrismaClient;
  const resolveModel = vi.fn(
    async () => ({ provider: "configured", id: "model" }) as AgentRunRequest["model"],
  );
  return { deps: { runtime, prisma, resolveModel }, received: () => received };
}

describe("source update model", () => {
  it("uses the owner's model with no tools and keeps the reply's whitespace", async () => {
    const { deps, received } = setup("  indented merge\n");
    expect(await completeSourceUpdateTask(deps, "resolve", "conflict")).toEqual({
      ok: true,
      text: "  indented merge\n",
    });
    expect(deps.resolveModel).toHaveBeenCalledWith({ userId: "owner-1", spaceId: "space-1" });
    expect(received()?.tools).toEqual([]);
    expect(received()?.prompt).toBe("conflict");
  });

  it("does not take a runtime failure message as a merge", async () => {
    const { deps } = setup("I hit a problem: rate limited");
    expect(await completeSourceUpdateTask(deps, "resolve", "conflict")).toMatchObject({
      ok: false,
    });
  });

  it("says to check the default model when its provider refuses it", async () => {
    const { deps } = setup("text");
    deps.resolveModel.mockRejectedValue(new ModelAccountError("key rejected"));
    expect(await completeSourceUpdateTask(deps, "resolve", "conflict")).toEqual({
      ok: false,
      reason: expect.stringContaining("Settings, Models"),
    });
  });

  it("answers nothing without a deployment owner", async () => {
    const { deps } = setup("text", null);
    expect(await completeSourceUpdateTask(deps, "digest", "changes")).toMatchObject({
      ok: false,
    });
    expect(deps.resolveModel).not.toHaveBeenCalled();
  });
});
