import type { AdapterContext } from "@rakazo/adapter-kit";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  acquireComputerExecutionLease,
  provisionComputer,
  replaceComputer,
} from "./computer-lifecycle.js";

const context: AdapterContext = {
  operationId: "op-1",
  traceId: "trace-1",
  spaceId: "space-1",
  userId: "user-1",
  botId: "bot-1",
  signal: new AbortController().signal,
};

function computer(overrides: Record<string, unknown> = {}) {
  return {
    id: "computer-1",
    homeKey: "bot-1",
    scope: "dedicated",
    kind: "kubernetes",
    providerRef: "rakazo-bot-1-abc123def456",
    ownConnection: false,
    state: "stopped",
    maintenanceId: null,
    controlLeaseId: null,
    ...overrides,
  };
}

function deps(record: Record<string, unknown>) {
  const transaction = vi.fn();
  const prisma = {
    computer: { findUniqueOrThrow: vi.fn(async () => record) },
    $transaction: transaction,
  };
  return {
    deps: {
      prisma,
      sandbox: {
        provision: vi.fn(),
        prepare: vi.fn(),
        destroy: vi.fn(),
        releaseScreen: vi.fn(),
      },
      home: {},
      jobs: {},
      events: {},
      dataDir: "/tmp/rakazo-test",
    } as never,
    prisma,
    transaction,
  };
}

describe("multiuser hosting refuses stored computers before use", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("refuses a stored Team computer before boot or provider calls", async () => {
    vi.stubEnv("RAKAZO_MULTIUSER_HOSTING", "true");
    const { deps: dependencies } = deps(computer({ scope: "team" }));
    await expect(provisionComputer(dependencies, "computer-1", context)).rejects.toThrow(
      /not dedicated/,
    );
    expect(
      (dependencies as { sandbox: { provision: ReturnType<typeof vi.fn> } }).sandbox.provision,
    ).not.toHaveBeenCalled();
  });

  it.each([
    ["e2b", /refuses it until the computer is migrated/],
    ["docker", /refuses it until the computer is migrated/],
    ["desktop", /refuses it until the computer is migrated/],
    ["mystery", /refuses it until the computer is migrated/],
  ])("refuses a stored %s machine", async (kind, message) => {
    vi.stubEnv("RAKAZO_MULTIUSER_HOSTING", "true");
    const { deps: dependencies } = deps(computer({ kind }));
    await expect(provisionComputer(dependencies, "computer-1", context)).rejects.toThrow(message);
  });

  it.each([
    ["bx_legacy", /legacy or unsupported provider reference/],
    ["https://old.example.test/machine", /legacy or unsupported provider reference/],
    ["", /legacy or unsupported provider reference/],
  ])("refuses a legacy provider reference %j", async (providerRef, message) => {
    vi.stubEnv("RAKAZO_MULTIUSER_HOSTING", "true");
    const { deps: dependencies } = deps(computer({ providerRef }));
    await expect(provisionComputer(dependencies, "computer-1", context)).rejects.toThrow(message);
  });

  it("refuses an account-connected stored provider", async () => {
    vi.stubEnv("RAKAZO_MULTIUSER_HOSTING", "true");
    const { deps: dependencies } = deps(computer({ ownConnection: true }));
    await expect(provisionComputer(dependencies, "computer-1", context)).rejects.toThrow(
      /account-connected provider/,
    );
  });

  it("refuses a stored Team execution lease before any transaction", async () => {
    vi.stubEnv("RAKAZO_MULTIUSER_HOSTING", "true");
    const fixture = deps(computer({ scope: "team" }));
    await expect(
      acquireComputerExecutionLease(fixture.prisma as never, {
        computerId: "computer-1",
        runId: "run-1",
        botId: "bot-1",
        workerId: "worker-1",
        runFence: 1,
      }),
    ).rejects.toThrow(/not dedicated/);
    expect(fixture.transaction).not.toHaveBeenCalled();
  });

  it("refuses replacing a stored legacy computer before touching its machine", async () => {
    vi.stubEnv("RAKAZO_MULTIUSER_HOSTING", "true");
    const { deps: dependencies } = deps(computer({ kind: "e2b" }));
    await expect(replaceComputer(dependencies, "computer-1", "reset", context)).rejects.toThrow(
      /refuses it until the computer is migrated/,
    );
    expect(
      (dependencies as { sandbox: { destroy: ReturnType<typeof vi.fn> } }).sandbox.destroy,
    ).not.toHaveBeenCalled();
  });

  it("leaves the guards inert while the profile is off", async () => {
    vi.stubEnv("RAKAZO_MULTIUSER_HOSTING", "false");
    const { deps: dependencies } = deps(computer({ scope: "team", state: "quarantined" }));
    // The guard passed; the next lifecycle check is the existing quarantine refusal.
    await expect(provisionComputer(dependencies, "computer-1", context)).rejects.toThrow(
      /Recover the computer/,
    );
  });
});
