import { describe, expect, it } from "vitest";
import {
  assertMultiuserHostingComputerConfig,
  assertMultiuserHostingComputerMode,
  assertMultiuserHostingComputerRecord,
  assertMultiuserHostingConfig,
} from "./multiuser-hosting.js";

const safe = {
  DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/db",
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

const supportedComputerKinds = ["kubernetes"] as const;

function config(overrides: NodeJS.ProcessEnv = {}) {
  const source = { ...safe, ...overrides };
  return {
    source,
    sandboxProvider: source.SANDBOX_PROVIDER ?? "",
    supportedSandboxProviders: ["kubernetes"],
    webOrigin: source.WEB_ORIGIN ?? "",
    authUrl: source.BETTER_AUTH_URL ?? "",
  };
}

function refuses(overrides: NodeJS.ProcessEnv, setting: string) {
  expect(() => assertMultiuserHostingConfig(config(overrides))).toThrow(setting);
}

describe("multiuser hosting profile", () => {
  it("admits only the provider the caller supports", () => {
    expect(() => assertMultiuserHostingConfig(config())).not.toThrow();
    expect(() =>
      assertMultiuserHostingComputerConfig({
        source: safe,
        sandboxProvider: "kubernetes",
        supportedSandboxProviders: ["kubernetes"],
      }),
    ).not.toThrow();
    expect(() => assertMultiuserHostingConfig(config({ SANDBOX_PROVIDER: "docker" }))).toThrow(
      "SANDBOX_PROVIDER",
    );
  });

  it("stays opt-in and preserves unsafe legacy configuration while disabled", () => {
    expect(() =>
      assertMultiuserHostingConfig(
        config({
          RAKAZO_MULTIUSER_HOSTING: "false",
          COMPUTER_DEFAULT_MODE: "team",
          SANDBOX_PROVIDER: "none",
          USER_DEVICES_ENABLED: "true",
          SIGNUPS_ENABLED: "true",
          WEB_ORIGIN: "http://localhost:5173",
        }),
      ),
    ).not.toThrow();
  });

  it("refuses an unreadable flag rather than guessing", () => {
    refuses({ RAKAZO_MULTIUSER_HOSTING: "yes" }, "RAKAZO_MULTIUSER_HOSTING");
  });

  it("requires dedicated mode, not just the Team default", () => {
    refuses({ COMPUTER_DEFAULT_MODE: undefined }, "COMPUTER_DEFAULT_MODE");
    refuses({ COMPUTER_DEFAULT_MODE: "team" }, "COMPUTER_DEFAULT_MODE");
    refuses({ COMPUTER_DEFAULT_MODE: "DEDICATED" }, "COMPUTER_DEFAULT_MODE");
  });

  it("requires an explicit supported isolated provider and refuses fallback", () => {
    refuses({ SANDBOX_PROVIDER: undefined }, "SANDBOX_PROVIDER");
    for (const provider of ["none", "fake", "desktop", "local-vm", "docker", "e2b", "mystery"]) {
      refuses({ SANDBOX_PROVIDER: provider }, "SANDBOX_PROVIDER");
    }
    expect(() => assertMultiuserHostingConfig({ ...config(), sandboxProvider: "none" })).toThrow(
      "resolved to none",
    );
  });

  it("refuses host and provider overrides instead of relying on defaults", () => {
    refuses({ COMPUTER_SETTINGS_ENABLED: "true" }, "COMPUTER_SETTINGS_ENABLED");
    refuses({ USER_DEVICES_ENABLED: undefined }, "USER_DEVICES_ENABLED");
    refuses({ USER_DEVICES_ENABLED: "true" }, "USER_DEVICES_ENABLED");
    refuses({ SANDBOX_HOST_URL: "http://127.0.0.1:47000" }, "SANDBOX_HOST_URL");
    refuses({ SANDBOX_HOST_TOKEN: "token" }, "SANDBOX_HOST_TOKEN");
  });

  it("refuses every account-creation override", () => {
    refuses({ SIGNUPS_ENABLED: undefined }, "SIGNUPS_ENABLED");
    refuses({ SIGNUPS_ENABLED: "true" }, "SIGNUPS_ENABLED");
    refuses({ SIGNUPS_ENABLED: "1" }, "SIGNUPS_ENABLED");
    refuses({ MESSAGING_OPEN_SIGNUP: "true" }, "MESSAGING_OPEN_SIGNUP");
    refuses({ OIDC_ALLOW_SIGNUP_BYPASS: "true" }, "OIDC_ALLOW_SIGNUP_BYPASS");
    refuses({ RAKAZO_DESKTOP_STACK_TOKEN: "token" }, "RAKAZO_DESKTOP_STACK_TOKEN");
  });

  it("refuses plain HTTP origins", () => {
    refuses({ WEB_ORIGIN: "http://app.example.test" }, "WEB_ORIGIN");
    refuses({ BETTER_AUTH_URL: "http://app.example.test" }, "BETTER_AUTH_URL");
  });

  it("refuses an explicit Team computer request at creation time", () => {
    expect(() => assertMultiuserHostingComputerMode("team", safe)).toThrow(
      "Team computers are disabled",
    );
    expect(() => assertMultiuserHostingComputerMode("dedicated", safe)).not.toThrow();
    expect(() =>
      assertMultiuserHostingComputerMode("team", { ...safe, RAKAZO_MULTIUSER_HOSTING: "false" }),
    ).not.toThrow();
  });

  it("refuses stored computers that predate the profile", () => {
    const safeComputer = { scope: "dedicated", kind: "kubernetes", providerRef: "rakazo-bot-abc" };
    expect(() =>
      assertMultiuserHostingComputerRecord(safeComputer, supportedComputerKinds, safe),
    ).not.toThrow();
    for (const computer of [
      { ...safeComputer, scope: "team" },
      { ...safeComputer, kind: "e2b" },
      { ...safeComputer, kind: "desktop" },
      { ...safeComputer, providerRef: "bx_legacy" },
      { ...safeComputer, providerRef: "https://old.example.test/machine" },
      { ...safeComputer, ownConnection: true },
    ]) {
      expect(() =>
        assertMultiuserHostingComputerRecord(computer, supportedComputerKinds, safe),
      ).toThrow(/RAKAZO_MULTIUSER_HOSTING (refuses|requires)/);
    }
    expect(() =>
      assertMultiuserHostingComputerRecord(
        { scope: "team", kind: "desktop", providerRef: "legacy" },
        supportedComputerKinds,
        { ...safe, RAKAZO_MULTIUSER_HOSTING: "false" },
      ),
    ).not.toThrow();
  });

  it("reports all unsafe settings together", () => {
    expect(() =>
      assertMultiuserHostingConfig(
        config({
          COMPUTER_DEFAULT_MODE: "team",
          SANDBOX_PROVIDER: "none",
          COMPUTER_SETTINGS_ENABLED: "true",
          SIGNUPS_ENABLED: "true",
        }),
      ),
    ).toThrow(/COMPUTER_DEFAULT_MODE[\s\S]*SANDBOX_PROVIDER[\s\S]*SIGNUPS_ENABLED/);
  });

  it("keeps the worker check focused on computer placement", () => {
    expect(() =>
      assertMultiuserHostingComputerConfig({
        source: { ...safe, SIGNUPS_ENABLED: "true" },
        sandboxProvider: "kubernetes",
        supportedSandboxProviders: ["kubernetes"],
      }),
    ).not.toThrow();
    expect(() =>
      assertMultiuserHostingComputerConfig({
        source: { ...safe, COMPUTER_DEFAULT_MODE: "team" },
        sandboxProvider: "kubernetes",
        supportedSandboxProviders: ["kubernetes"],
      }),
    ).toThrow("COMPUTER_DEFAULT_MODE");
  });
});
