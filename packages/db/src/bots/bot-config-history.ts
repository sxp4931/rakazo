import { createHash, randomUUID } from "node:crypto";
import type { BotConfigSnapshot } from "@rakazo/contracts";
import { BotConfigHistorySchema, BotConfigSnapshotSchema } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { Prisma } from "../database/client.js";

/** A restore or a stale screen is a conflict, not a server fault. */
export class BotConfigConflictError extends ClientError {
  constructor(message: string) {
    super("CONFLICT", message);
    this.name = "BotConfigConflictError";
  }
}

const CONFIG_FIELDS = ["name", "description", "notifyOnFinish", "autoSpeak"] as const;

/** The only columns a profile version may read or write. */
export function botConfigTouched(data: Partial<Record<keyof BotConfigSnapshot, unknown>>): boolean {
  return CONFIG_FIELDS.some((key) => data[key] !== undefined);
}

export function botConfigSnapshot(bot: {
  name: string;
  description: string;
  notifyOnFinish: boolean;
  autoSpeak?: boolean | null;
}): BotConfigSnapshot {
  return BotConfigSnapshotSchema.parse({
    name: bot.name,
    description: bot.description,
    notifyOnFinish: bot.notifyOnFinish,
    autoSpeak: bot.autoSpeak ?? false,
  });
}

/** Stable across reads and writes so a screen can prove the profile it showed is still current. */
export function botConfigRevision(config: BotConfigSnapshot): string {
  const canonical = JSON.stringify({
    name: config.name,
    description: config.description,
    notifyOnFinish: config.notifyOnFinish,
    autoSpeak: config.autoSpeak,
  });
  return createHash("sha256").update(canonical).digest("hex");
}

function configAfter(current: BotConfigSnapshot, data: Record<string, unknown>): BotConfigSnapshot {
  const next: Record<string, unknown> = { ...current };
  for (const key of CONFIG_FIELDS) {
    if (data[key] !== undefined) next[key] = data[key];
  }
  return BotConfigSnapshotSchema.parse(next);
}

function configHistoryOf(bot: { configHistory?: unknown }) {
  return BotConfigHistorySchema.parse(bot.configHistory ?? []);
}

function configRow(tx: Prisma.TransactionClient, botId: string) {
  return tx.bot.findUniqueOrThrow({
    where: { id: botId },
    select: {
      id: true,
      name: true,
      description: true,
      notifyOnFinish: true,
      autoSpeak: true,
      configHistory: true,
    },
  });
}

/**
 * Saves the profile that a change is about to replace. Unchanged saves add nothing, and the
 * history stays bounded like instruction history. Callers pass the same transaction as their
 * write, so a failed update leaves no version behind.
 */
export async function writeBotConfigVersion(
  tx: Prisma.TransactionClient,
  input: {
    botId: string;
    reason: string;
    data: Record<string, unknown>;
  },
): Promise<string | null> {
  if (!botConfigTouched(input.data)) return null;
  await tx.$queryRaw`SELECT id FROM bots WHERE id = ${input.botId} FOR UPDATE`;
  const bot = await configRow(tx, input.botId);
  const current = botConfigSnapshot(bot);
  const next = configAfter(current, input.data);
  if (botConfigRevision(next) === botConfigRevision(current)) return null;
  const version = {
    id: randomUUID(),
    config: current,
    reason: input.reason,
    createdAt: new Date().toISOString(),
  };
  await tx.bot.update({
    where: { id: bot.id },
    data: { configHistory: [version, ...configHistoryOf(bot)].slice(0, 20) },
  });
  return version.id;
}

/**
 * Applies one stored profile snapshot. Only the four allowlisted columns are written, so a
 * version can never restore a credential, tool permission, sandbox, chat mode or model route.
 */
export async function restoreBotConfigVersion(
  tx: Prisma.TransactionClient,
  input: {
    botId: string;
    versionId: string;
    expectedConfigRevision: string;
    reason?: string;
  },
): Promise<string | null> {
  await tx.$queryRaw`SELECT id FROM bots WHERE id = ${input.botId} FOR UPDATE`;
  const bot = await configRow(tx, input.botId);
  const current = botConfigSnapshot(bot);
  if (botConfigRevision(current) !== input.expectedConfigRevision) {
    throw new BotConfigConflictError("Settings changed; review the current settings first.");
  }
  const history = configHistoryOf(bot);
  const version = history.find((entry) => entry.id === input.versionId);
  if (!version) throw new BotConfigConflictError("Configuration version is unavailable.");
  const next = BotConfigSnapshotSchema.parse(version.config);
  if (botConfigRevision(next) === botConfigRevision(current)) return null;
  const recorded = {
    id: randomUUID(),
    config: current,
    reason: input.reason ?? "Restore",
    createdAt: new Date().toISOString(),
  };
  await tx.bot.update({
    where: { id: bot.id },
    data: { ...next, configHistory: [recorded, ...history].slice(0, 20) },
  });
  return recorded.id;
}
