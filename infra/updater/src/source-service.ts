import path from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { SourceUpdateScheduleSchema } from "@rakazo/contracts";
import { abortableDelay } from "@rakazo/core";
import { hasValidBearerToken, resolveUpdaterToken } from "@rakazo/core/node/secrets-guard";
import { getLogger } from "@rakazo/logging";
import { Hono } from "hono";
import { createSourceApiClient } from "./source-model-client.js";
import { createSourceUpdater, createSourceUpdaterCommandRunner } from "./source-updater.js";

const SOURCE_UPDATER_HOST = "127.0.0.1";
const SOURCE_UPDATER_PORT = 7093;
const SCHEDULE_TICK_MS = 60_000;
/** On disk, unlike `/tmp` on distributions that keep it in memory. A full install needs room. */
const DEFAULT_WORK_DIR = "/var/tmp";

export interface SourceUpdaterServiceConfig {
  deployDir: string;
  statePath: string;
  backupDir: string;
  token: string;
  forkBranch?: string;
  apiUrl?: string;
}

export function resolveSourceUpdaterServiceConfig(
  env: NodeJS.ProcessEnv,
): SourceUpdaterServiceConfig {
  const deployDir = env.RAKAZO_DEPLOY_DIR?.trim() ?? "";
  if (!deployDir.startsWith("/")) {
    throw new Error("RAKAZO_DEPLOY_DIR must be an absolute checkout path.");
  }
  return {
    deployDir,
    statePath:
      env.RAKAZO_SOURCE_UPDATER_STATE ?? path.join(deployDir, ".state", "source-update-state.json"),
    backupDir: env.RAKAZO_SOURCE_UPDATER_BACKUP_DIR ?? "/var/lib/rakazo/source-update-backups",
    token: resolveUpdaterToken(env),
    apiUrl: `http://127.0.0.1:${env.API_PORT?.trim() || "3100"}`,
    ...(env.RAKAZO_SOURCE_UPDATE_FORK_BRANCH?.trim()
      ? { forkBranch: env.RAKAZO_SOURCE_UPDATE_FORK_BRANCH.trim() }
      : {}),
  };
}

function createServiceUpdater(config: SourceUpdaterServiceConfig) {
  const api = createSourceApiClient({
    baseUrl: config.apiUrl ?? "http://127.0.0.1:3100",
    token: config.token,
  });
  return createSourceUpdater({
    deployDir: config.deployDir,
    statePath: config.statePath,
    backupDir: config.backupDir,
    forkBranch: config.forkBranch,
    workDir: DEFAULT_WORK_DIR,
    model: api,
    onChange: () => void api.changed(),
    run: createSourceUpdaterCommandRunner(process.env),
  });
}

/** Checks once a minute, so a changed clock or a resumed machine is noticed. */
async function followSchedule(
  updater: ReturnType<typeof createSourceUpdater>,
  signal: AbortSignal,
) {
  while (!signal.aborted) {
    await abortableDelay(SCHEDULE_TICK_MS, signal);
    if (signal.aborted) return;
    try {
      await updater.runDueSchedule();
    } catch (error) {
      getLogger().error("scheduled source update failed", error);
    }
  }
}

export function createSourceUpdaterApp(
  config: SourceUpdaterServiceConfig,
  options: { updater?: ReturnType<typeof createSourceUpdater> } = {},
) {
  const updater = options.updater ?? createServiceUpdater(config);
  const app = new Hono();
  app.get("/health", (c) => c.json({ ok: true, service: "source-updater" }));
  app.use("*", async (c, next) => {
    if (c.req.path === "/health") {
      await next();
      return;
    }
    if (!hasValidBearerToken(c.req.header("authorization"), config.token)) {
      return c.json({ error: "unauthorized" }, 401);
    }
    await next();
  });
  app.get("/source/state", (c) => c.json(updater.state()));
  app.post("/source/check", async (c) => c.json(await updater.check()));
  app.post("/source/apply", async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "The update request must contain valid JSON." }, 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json({ error: "The reviewed source revision is invalid." }, 400);
    }
    const input = body as Record<string, unknown>;
    const currentCommit = input.currentCommit;
    const targetCommit = input.targetCommit;
    const forkCommit = input.forkCommit;
    if (
      typeof currentCommit !== "string" ||
      typeof targetCommit !== "string" ||
      !/^[0-9a-f]{40}$/i.test(currentCommit) ||
      !/^[0-9a-f]{40}$/i.test(targetCommit) ||
      (Object.hasOwn(input, "forkCommit") &&
        (typeof forkCommit !== "string" || !/^[0-9a-f]{40}$/i.test(forkCommit)))
    ) {
      return c.json({ error: "The reviewed source revision is invalid." }, 400);
    }
    try {
      return c.json(
        updater.start({
          currentCommit,
          targetCommit,
          ...(typeof forkCommit === "string" ? { forkCommit } : {}),
        }),
      );
    } catch (error) {
      return c.json(
        { error: error instanceof Error ? error.message : "The source update could not start." },
        409,
      );
    }
  });
  app.post("/source/schedule", async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "The update schedule must contain valid JSON." }, 400);
    }
    const schedule = SourceUpdateScheduleSchema.safeParse(body);
    if (!schedule.success) return c.json({ error: "The update schedule is invalid." }, 400);
    return c.json(await updater.setSchedule(schedule.data));
  });
  return { app, updater };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const config = resolveSourceUpdaterServiceConfig(process.env);
  const { app, updater } = createSourceUpdaterApp(config);
  await updater.loadState();
  const server = serve({
    fetch: app.fetch,
    hostname: SOURCE_UPDATER_HOST,
    port: SOURCE_UPDATER_PORT,
  });
  const schedule = new AbortController();
  void followSchedule(updater, schedule.signal);
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    schedule.abort();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1_000).unref();
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}
