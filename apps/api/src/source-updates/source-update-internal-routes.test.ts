import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { mountSourceUpdateInternalRoutes } from "./source-update-internal-routes.js";

function setup(token: string | undefined) {
  const handlers = {
    complete: vi.fn(async () => ({ ok: true as const, text: "merged\n" })),
    changed: vi.fn(async () => {}),
  };
  const app = new Hono();
  mountSourceUpdateInternalRoutes(app, { token, handlers });
  const post = (route: string, authorization?: string) =>
    app.request(`/internal/source-update/${route}`, {
      method: "POST",
      headers: authorization ? { authorization } : {},
      body: JSON.stringify({ task: "resolve", prompt: "conflict" }),
    });
  return { handlers, post };
}

describe("source updater internal routes", () => {
  it.each([
    ["without a token", "dedicated-token", undefined],
    ["with a wrong token", "dedicated-token", "Bearer wrong"],
    ["while source updates are off", undefined, "Bearer dedicated-token"],
  ])("refuses a caller %s", async (_name, token, authorization) => {
    const { handlers, post } = setup(token);
    expect((await post("model", authorization)).status).toBe(401);
    expect((await post("changed", authorization)).status).toBe(401);
    expect(handlers.complete).not.toHaveBeenCalled();
    expect(handlers.changed).not.toHaveBeenCalled();
  });

  it("returns the model's text exactly to the updater", async () => {
    const { handlers, post } = setup("dedicated-token");
    const response = await post("model", "Bearer dedicated-token");
    expect(await response.json()).toEqual({ text: "merged\n" });
    expect(handlers.complete).toHaveBeenCalledWith("resolve", "conflict");
  });
});
