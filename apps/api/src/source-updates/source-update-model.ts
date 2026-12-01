import { randomUUID } from "node:crypto";
import type { AgentRunRequest, AgentRuntime, AgentRuntimeEvent } from "@rakazo/adapter-kit";
import { ModelAccountError } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { recordUsage, runAsSystem, runAsTenant } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { SOURCE_UPDATE_INSTRUCTIONS } from "./source-update.prompt.js";

export type SourceUpdateModelTask = "resolve" | "repair" | "digest";

export type SourceUpdateModelReply = { ok: true; text: string } | { ok: false; reason: string };

/** Each stays under the time the updater waits for a reply. */
const TIMEOUT_MS: Record<SourceUpdateModelTask, number> = {
  resolve: 250_000,
  repair: 250_000,
  digest: 120_000,
};
const FAILED = /^(?:I hit a problem:|Unknown model )/i;

export interface SourceUpdateModelDeps {
  runtime: AgentRuntime;
  prisma: PrismaClient;
  resolveModel: (scope: { userId: string; spaceId: string }) => Promise<AgentRunRequest["model"]>;
}

export async function sourceUpdateOwnerId(prisma: PrismaClient): Promise<string | null> {
  const settings = await runAsSystem("find the source update owner", () =>
    prisma.deploymentSettings.findUnique({
      where: { id: "default" },
      select: { ownerUserId: true },
    }),
  );
  return settings?.ownerUserId ?? null;
}

/**
 * Answers the updater with the deployment owner's own model, so a scheduled update needs
 * nobody signed in. The model gets no tools: it only returns text.
 */
export async function completeSourceUpdateTask(
  deps: SourceUpdateModelDeps,
  task: SourceUpdateModelTask,
  prompt: string,
): Promise<SourceUpdateModelReply> {
  const { capabilities } = deps.runtime.describe();
  if (capabilities.scripted || !capabilities.streaming) {
    return { ok: false, reason: "no model is connected" };
  }
  const userId = await sourceUpdateOwnerId(deps.prisma);
  const membership = userId
    ? await runAsSystem("find the source update owner's Space", () =>
        deps.prisma.spaceMember.findFirst({
          where: { userId },
          orderBy: { createdAt: "asc" },
          select: { spaceId: true },
        }),
      )
    : null;
  if (!userId || !membership) return { ok: false, reason: "no deployment owner is set up" };
  const scope = { userId, spaceId: membership.spaceId };
  return runAsTenant(scope, () => generate(deps, scope, task, prompt));
}

async function generate(
  deps: SourceUpdateModelDeps,
  scope: { userId: string; spaceId: string },
  task: SourceUpdateModelTask,
  prompt: string,
): Promise<SourceUpdateModelReply> {
  const id = `source-update-${task}:${randomUUID()}`;
  const record = async (event: UsageEvent) => {
    await recordUsage(deps.prisma, event, { ...scope, operationId: id, operationKind: "setup" });
  };
  try {
    const model = await deps.resolveModel(scope);
    if (model.provider === "scripted") return { ok: false, reason: "no model is connected" };
    let text = "";
    for await (const event of deps.runtime.run(
      {
        botId: "source-update",
        threadId: id,
        runId: id,
        usageOperationKind: "setup",
        onUsage: record,
        prompt,
        instructions: SOURCE_UPDATE_INSTRUCTIONS[task],
        history: [],
        tools: [],
        model: task === "digest" ? { ...model, thinkingLevel: "off" } : model,
        allowSilentEmpty: true,
      },
      {
        operationId: id,
        traceId: id,
        ...scope,
        signal: AbortSignal.timeout(TIMEOUT_MS[task]),
      },
    )) {
      if (event.type === "usage" && !event.accounted) await record(event);
      // Merge replies must keep their exact whitespace.
      if (event.type === "done" && event.text && !FAILED.test(event.text.trim())) {
        text = event.text;
      }
    }
    return text.trim() ? { ok: true, text } : { ok: false, reason: "the model gave no answer" };
  } catch (error) {
    getLogger().warn("source update model request failed", {
      task,
      error: error instanceof Error ? error.name : "UnknownError",
    });
    return {
      ok: false,
      reason:
        error instanceof ModelAccountError
          ? "your default model's provider refused the request. Check it in Settings, Models"
          : "the model request failed",
    };
  }
}

type UsageEvent = Extract<AgentRuntimeEvent, { type: "usage" }>;
