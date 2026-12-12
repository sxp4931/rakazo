import { describe, expect, it } from "vitest";
import { loadEnv } from "./env.js";

const base = {
  DATABASE_URL: "postgres://rakazo:rakazo@127.0.0.1:5433/rakazo",
  NODE_ENV: "test",
  RAKAZO_MULTIUSER_HOSTING: "true",
  COMPUTER_DEFAULT_MODE: "dedicated",
  SANDBOX_PROVIDER: "kubernetes",
  COMPUTER_SETTINGS_ENABLED: "false",
  USER_DEVICES_ENABLED: "false",
  SIGNUPS_ENABLED: "false",
  MESSAGING_OPEN_SIGNUP: "false",
  OIDC_ALLOW_SIGNUP_BYPASS: "false",
  WEB_ORIGIN: "https://app.example.test",
  BETTER_AUTH_URL: "https://app.example.test",
} satisfies NodeJS.ProcessEnv;

describe("RAKAZO_MULTIUSER_HOSTING at API boot", () => {
  it("loads the supported Kubernetes profile", () => {
    expect(loadEnv(base)).toMatchObject({
      sandboxProvider: "kubernetes",
      userDevicesEnabled: false,
      computerSettingsEnabled: false,
      signupsEnabled: "false",
    });
  });

  it("refuses unsafe settings through the real loader", () => {
    expect(() => loadEnv({ ...base, COMPUTER_DEFAULT_MODE: "team" })).toThrow(
      "COMPUTER_DEFAULT_MODE",
    );
    expect(() => loadEnv({ ...base, SANDBOX_PROVIDER: "none" })).toThrow("SANDBOX_PROVIDER");
    expect(() => loadEnv({ ...base, SIGNUPS_ENABLED: "true" })).toThrow("SIGNUPS_ENABLED");
    expect(() => loadEnv({ ...base, USER_DEVICES_ENABLED: "true" })).toThrow(
      "USER_DEVICES_ENABLED",
    );
  });

  it("is opt-in", () => {
    expect(
      loadEnv({
        DATABASE_URL: base.DATABASE_URL,
        NODE_ENV: "test",
        SIGNUPS_ENABLED: "true",
        COMPUTER_DEFAULT_MODE: "team",
      }).signupsEnabled,
    ).toBe("true");
  });
});
