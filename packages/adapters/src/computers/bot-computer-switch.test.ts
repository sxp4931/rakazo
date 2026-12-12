import type { Actor } from "@rakazo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { switchBotComputer } from "./bot-computer-switch.js";

const actor: Actor = {
  userId: "user-1",
  spaceId: "space-1",
  email: "test@example.com",
  isDeploymentOwner: false,
};

describe("switchBotComputer multiuser profile", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("refuses an explicit Team switch before reading the bot", async () => {
    vi.stubEnv("RAKAZO_MULTIUSER_HOSTING", "true");
    const getBot = vi.fn();
    await expect(
      switchBotComputer({ repos: { getBot } } as never, actor, "bot-1", "team"),
    ).rejects.toThrow("Team computers are disabled");
    expect(getBot).not.toHaveBeenCalled();
  });

  it("leaves the switch path alone while the profile is off", async () => {
    vi.stubEnv("RAKAZO_MULTIUSER_HOSTING", "false");
    const getBot = vi.fn(async () => {
      throw new Error("read attempted");
    });
    await expect(
      switchBotComputer({ repos: { getBot } } as never, actor, "bot-1", "team"),
    ).rejects.toThrow("read attempted");
    expect(getBot).toHaveBeenCalledOnce();
  });
});
