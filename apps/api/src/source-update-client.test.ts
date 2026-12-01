import { describe, expect, it, vi } from "vitest";
import { createSourceUpdatesGateway } from "./source-update-client.js";

const commit = "a".repeat(40);

function gateway(fetch: typeof globalThis.fetch) {
  return createSourceUpdatesGateway({ token: "dedicated-token", fetch });
}

describe("source updater gateway", () => {
  it("says the updater did not answer instead of failing the check", async () => {
    const preview = await gateway(async () => new Response("crashed", { status: 500 })).check();
    expect(preview).toMatchObject({
      status: "unavailable",
      reason: expect.stringContaining("did not answer"),
    });
  });

  it("returns the accepted run without waiting for the install to finish", async () => {
    const request = vi.fn(async () =>
      Response.json({
        startedAt: "2030-01-01T00:00:00.000Z",
        finishedAt: null,
        ok: false,
        currentCommit: commit,
        targetCommit: commit,
        stage: "checking",
        error: null,
        recovery: null,
      }),
    );
    const run = await gateway(request as typeof fetch).apply({
      currentCommit: commit,
      targetCommit: commit,
    });
    expect(run.finishedAt).toBeNull();
  });
});
