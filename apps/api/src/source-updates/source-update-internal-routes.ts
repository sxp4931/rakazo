import { hasValidBearerToken } from "@rakazo/core/node/secrets-guard";
import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import * as z from "zod";
import type { SourceUpdateModelReply, SourceUpdateModelTask } from "./source-update-model.js";

const BODY_LIMIT = 1024 * 1024;

const ModelRequest = z.object({
  task: z.enum(["resolve", "repair", "digest"]),
  prompt: z.string().min(1).max(400_000),
});

export interface SourceUpdateInternalHandlers {
  complete(task: SourceUpdateModelTask, prompt: string): Promise<SourceUpdateModelReply>;
  changed(): Promise<void>;
}

/**
 * Called only by the source updater on this host, with the token the two share. They refuse
 * everyone while source updates are off.
 */
export function mountSourceUpdateInternalRoutes(
  app: Hono,
  options: { token: string | undefined; handlers: SourceUpdateInternalHandlers | undefined },
) {
  const authorized = (header: string | undefined) =>
    Boolean(options.token) && hasValidBearerToken(header, options.token!);
  app.post(
    "/internal/source-update/model",
    async (c, next) => {
      if (!authorized(c.req.header("authorization"))) return c.json({ error: "unauthorized" }, 401);
      await next();
    },
    bodyLimit({ maxSize: BODY_LIMIT }),
    async (c) => {
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: "invalid request" }, 400);
      }
      const input = ModelRequest.safeParse(body);
      if (!input.success || !options.handlers) return c.json({ error: "invalid request" }, 400);
      const reply = await options.handlers.complete(input.data.task, input.data.prompt);
      return reply.ok ? c.json({ text: reply.text }) : c.json({ error: reply.reason }, 503);
    },
  );
  app.post("/internal/source-update/changed", async (c) => {
    if (!authorized(c.req.header("authorization"))) return c.json({ error: "unauthorized" }, 401);
    await options.handlers?.changed();
    return c.body(null, 204);
  });
}
