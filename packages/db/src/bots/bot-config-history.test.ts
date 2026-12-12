import { describe, expect, it, vi } from "vitest";
import {
  BotConfigConflictError,
  botConfigRevision,
  botConfigSnapshot,
  restoreBotConfigVersion,
  writeBotConfigVersion,
} from "./bot-config-history.js";

function fixture() {
  const bot = {
    id: "bot-1",
    name: "Original",
    description: "",
    notifyOnFinish: true,
    autoSpeak: false,
    configHistory: [] as Array<{
      id: string;
      config: {
        name: string;
        description: string;
        notifyOnFinish: boolean;
        autoSpeak: boolean;
      };
      reason: string;
      createdAt: string;
    }>,
    disabledBuiltinTools: ["shell"],
    modelCredentialId: "cred-1",
    conversationMode: "private",
    dailyCheckIns: true,
    color: "#000000",
    memoryScope: "isolated" as string | null,
  };
  const tx = {
    $queryRaw: vi.fn(async () => []),
    bot: {
      findUniqueOrThrow: vi.fn(async () => bot),
      update: vi.fn(async ({ data }: { data: Partial<typeof bot> }) => Object.assign(bot, data)),
    },
  };
  return { bot, tx };
}

describe("bot configuration history", () => {
  it("records only the four safe profile fields, skipping unchanged saves", async () => {
    const { bot, tx } = fixture();
    expect(
      await writeBotConfigVersion(tx as never, {
        botId: bot.id,
        reason: "Manual edit",
        data: { name: bot.name, description: bot.description },
      }),
    ).toBeNull();
    expect(bot.configHistory).toEqual([]);

    await writeBotConfigVersion(tx as never, {
      botId: bot.id,
      reason: "Manual edit",
      data: { name: "Renamed", description: "New description" },
    });
    expect(bot.configHistory).toHaveLength(1);
    expect(bot.configHistory[0]?.config).toEqual({
      name: "Original",
      description: "",
      notifyOnFinish: true,
      autoSpeak: false,
    });
    expect(Object.keys(bot.configHistory[0]!.config)).toEqual([
      "name",
      "description",
      "notifyOnFinish",
      "autoSpeak",
    ]);
    expect(bot.configHistory[0]?.reason).toBe("Manual edit");
  });

  it("never records or restores credentials, tools, chat mode, or other settings", async () => {
    const { bot, tx } = fixture();
    expect(
      await writeBotConfigVersion(tx as never, {
        botId: bot.id,
        reason: "Manual edit",
        data: { description: "Only a profile change" },
      }),
    ).not.toBeNull();
    await writeBotConfigVersion(tx as never, {
      botId: bot.id,
      reason: "Manual edit",
      data: { dailyCheckIns: false, color: "#123456", memoryScope: "shared" },
    });
    expect(bot.configHistory).toHaveLength(1);
    expect(bot.dailyCheckIns).toBe(true);
    expect(bot.color).toBe("#000000");
    expect(bot.memoryScope).toBe("isolated");
    expect(bot.conversationMode).toBe("private");
    expect(bot.disabledBuiltinTools).toEqual(["shell"]);
    expect(bot.modelCredentialId).toBe("cred-1");
  });

  it("keeps the newest 20 versions", async () => {
    const { bot, tx } = fixture();
    for (let index = 0; index < 25; index++) {
      await writeBotConfigVersion(tx as never, {
        botId: bot.id,
        reason: "Manual edit",
        data: { name: `Bot ${index}` },
      });
      bot.name = `Bot ${index}`;
    }
    expect(bot.configHistory).toHaveLength(20);
    expect(bot.name).toBe("Bot 24");
    expect(bot.configHistory[0]?.config.name).toBe("Bot 23");
  });

  it("restores a stored profile only when the revision is current, then keeps the replaced one", async () => {
    const { bot, tx } = fixture();
    await writeBotConfigVersion(tx as never, {
      botId: bot.id,
      reason: "Manual edit",
      data: { name: "Changed", description: "New description" },
    });
    bot.name = "Changed";
    bot.description = "New description";
    const versionId = bot.configHistory[0]!.id;
    const revision = botConfigRevision(botConfigSnapshot(bot));

    await restoreBotConfigVersion(tx as never, {
      botId: bot.id,
      versionId,
      expectedConfigRevision: revision,
      reason: "Restore",
    });

    expect(bot.name).toBe("Original");
    expect(bot.description).toBe("");
    expect(bot.notifyOnFinish).toBe(true);
    expect(bot.autoSpeak).toBe(false);
    expect(bot.configHistory[0]?.config.name).toBe("Changed");
    expect(bot.configHistory[0]?.reason).toBe("Restore");
    expect(bot.conversationMode).toBe("private");
    expect(bot.disabledBuiltinTools).toEqual(["shell"]);
    expect(bot.modelCredentialId).toBe("cred-1");
  });

  it("refuses a stale revision and leaves the bot unchanged", async () => {
    const { bot, tx } = fixture();
    await writeBotConfigVersion(tx as never, {
      botId: bot.id,
      reason: "Manual edit",
      data: { name: "Changed" },
    });
    bot.name = "Changed";
    await expect(
      restoreBotConfigVersion(tx as never, {
        botId: bot.id,
        versionId: bot.configHistory[0]!.id,
        expectedConfigRevision: "0".repeat(64),
      }),
    ).rejects.toBeInstanceOf(BotConfigConflictError);
    expect(bot.name).toBe("Changed");
    expect(bot.configHistory).toHaveLength(1);
  });

  it("refuses a version that is no longer in the bounded history", async () => {
    const { bot, tx } = fixture();
    await expect(
      restoreBotConfigVersion(tx as never, {
        botId: bot.id,
        versionId: "expired",
        expectedConfigRevision: botConfigRevision(botConfigSnapshot(bot)),
      }),
    ).rejects.toThrow("unavailable");
    expect(bot.configHistory).toEqual([]);
  });

  it("refuses a version carrying fields outside the allowlist", async () => {
    const { bot, tx } = fixture();
    bot.configHistory.push({
      id: "version-1",
      config: {
        name: "Original",
        description: "",
        notifyOnFinish: true,
        autoSpeak: false,
        disabledBuiltinTools: ["shell"],
      } as never,
      reason: "Manual edit",
      createdAt: new Date().toISOString(),
    } as never);
    await expect(
      restoreBotConfigVersion(tx as never, {
        botId: bot.id,
        versionId: "version-1",
        expectedConfigRevision: botConfigRevision(botConfigSnapshot(bot)),
      }),
    ).rejects.toThrow();
    expect(bot.disabledBuiltinTools).toEqual(["shell"]);
  });

  it("hashes the safe profile deterministically", () => {
    const { bot } = fixture();
    const before = botConfigRevision(botConfigSnapshot(bot));
    expect(before).toMatch(/^[a-f0-9]{64}$/);
    expect(botConfigRevision(botConfigSnapshot(bot))).toBe(before);
    expect(botConfigRevision(botConfigSnapshot({ ...bot, name: "Other" }))).not.toBe(before);
  });
});
