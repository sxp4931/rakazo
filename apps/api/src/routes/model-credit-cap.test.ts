import type { Actor } from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";
import type { RouterContext } from "./context.js";
import { modelCreditCapRoutes } from "./model-credit-cap.js";

type Row = {
  id: string;
  name: string;
  email: string;
  emailVerified?: boolean;
  modelCreditCapMicros: bigint | null;
};
type Audit = {
  source: string;
  kind: string;
  userId: string;
  details: unknown;
};

function harness(adminEmails = ["admin@example.test"]) {
  const rows: Row[] = [
    {
      id: "admin-1",
      name: "Admin",
      email: "admin@example.test",
      emailVerified: true,
      modelCreditCapMicros: null,
    },
    { id: "user-1", name: "Ada", email: "ada@example.test", modelCreditCapMicros: null },
    { id: "user-2", name: "Case", email: "Case@Example.test", modelCreditCapMicros: null },
  ];
  const audit: Audit[] = [];
  const commits = [
    { userId: "user-1", callId: "call-1", source: "credit:usage", amountMicros: -1_500_000n },
  ];
  const prisma = {
    user: {
      findUnique: vi.fn(
        async ({
          where,
          select,
        }: {
          where: { id?: string; email?: string };
          select?: Record<string, boolean>;
        }) => {
          const row =
            where.id !== undefined
              ? rows.find((user) => user.id === where.id)
              : rows.find((user) => user.email === where.email);
          if (!row) return null;
          return select
            ? Object.fromEntries(Object.keys(select).map((key) => [key, row[key as keyof Row]]))
            : row;
        },
      ),
      findMany: vi.fn(
        async ({
          where,
          select,
        }: {
          where: { email: { equals: string } };
          select?: Record<string, boolean>;
        }) =>
          rows
            .filter((row) => row.email.toLowerCase() === where.email.equals.toLowerCase())
            .map((row) =>
              select
                ? Object.fromEntries(Object.keys(select).map((key) => [key, row[key as keyof Row]]))
                : row,
            ),
      ),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
        const row = rows.find((user) => user.id === where.id);
        if (!row) throw new Error("not found");
        return { ...row };
      }),
      update: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { id: string };
          data: { modelCreditCapMicros: bigint | null };
        }) => {
          const row = rows.find((user) => user.id === where.id)!;
          Object.assign(row, data);
          return row;
        },
      ),
    },
    billingAuditEvent: {
      create: vi.fn(async ({ data }: { data: Audit }) => {
        audit.push(data);
        return data;
      }),
    },
    $transaction: vi.fn(async (run: (tx: unknown) => Promise<unknown>) => run(prisma)),
    $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join("?");
      if (sql.includes('FROM "user"')) {
        const row = rows.find((user) => user.id === values[0]);
        return [{ modelCreditCapMicros: row?.modelCreditCapMicros ?? null }];
      }
      if (sql.includes("billing_audit_events")) {
        const userId = values[0];
        const micros = commits
          .filter((entry) => entry.userId === userId && entry.callId)
          .reduce((sum, entry) => sum - entry.amountMicros, 0n);
        return [{ micros }];
      }
      return [];
    }),
  };
  const deps = {
    prisma,
    events: {},
    jobs: {},
    env: { adminEmails },
    dataDir: "/tmp/rakazo-model-credit-cap-test",
  } as unknown as RouterContext["deps"];
  const handler = (fn: unknown) => fn;
  const authed = {
    modelCreditCap: {
      status: { handler },
      set: { handler },
      clear: { handler },
    },
  } as unknown as RouterContext["authed"];
  const routes = modelCreditCapRoutes({ deps, authed } as RouterContext);
  const admin = {
    userId: "admin-1",
    spaceId: "space-1",
    email: "admin@example.test",
    isDeploymentOwner: true,
  } satisfies Actor;
  const member = {
    userId: "user-1",
    spaceId: "space-1",
    email: "ada@example.test",
    isDeploymentOwner: false,
  } satisfies Actor;
  return {
    routes: routes.modelCreditCap as unknown as Record<
      "status" | "set" | "clear",
      (args: unknown) => Promise<Record<string, unknown>>
    >,
    admin,
    member,
    rows,
    audit,
    prisma,
  };
}

describe("model credit cap admin routes", () => {
  it("refuses every operation to a non-admin", async () => {
    const h = harness();
    const call = (path: "status" | "set" | "clear") =>
      h.routes[path]({
        context: { actor: h.member },
        input: { email: "ada@example.test", ...(path === "set" ? { capMicros: 2_000_000 } : {}) },
      } as never);

    await expect(call("status")).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(call("set")).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(call("clear")).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(h.prisma.user.findUnique).toHaveBeenCalledTimes(3);
  });

  it("finds one account case-insensitively and reports committed and remaining micros", async () => {
    const h = harness();
    const result = await h.routes.status({
      context: { actor: h.admin },
      input: { email: "CASE@example.test" },
    } as never);

    expect(result).toEqual({
      account: { id: "user-2", name: "Case", email: "Case@Example.test" },
      capMicros: null,
      committedMicros: 0,
      remainingMicros: null,
    });
  });

  it("sets, audits, and clears the existing per-user cap", async () => {
    const h = harness();
    const set = (capMicros: number | null) =>
      h.routes[capMicros === null ? "clear" : "set"]({
        context: { actor: h.admin },
        input: { email: "ada@example.test", ...(capMicros === null ? {} : { capMicros }) },
      } as never);

    const capped = await set(2_000_000);
    expect(capped).toMatchObject({
      capMicros: 2_000_000,
      committedMicros: 1_500_000,
      remainingMicros: 500_000,
    });
    expect(h.audit[0]).toEqual(
      expect.objectContaining({
        kind: "usage_cap_changed",
        userId: "user-1",
        details: { previousMicros: null, capMicros: "2000000", by: "admin-1" },
      }),
    );

    const cleared = await set(null);
    expect(cleared).toMatchObject({ capMicros: null, remainingMicros: null });
    expect(h.rows.find((row) => row.id === "user-1")?.modelCreditCapMicros).toBeNull();
  });

  it("refuses an address shared by more than one account", async () => {
    const h = harness();
    h.prisma.user.findMany.mockResolvedValueOnce([
      { id: "user-1", name: "Ada", email: "ada@example.test" },
      { id: "user-3", name: "Other", email: "other@example.test" },
    ]);

    await expect(
      h.routes.status({
        context: { actor: h.admin },
        input: { email: "other@example.test" },
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("refuses an exact-case address when another case variant also matches", async () => {
    const h = harness();
    h.prisma.user.findMany.mockResolvedValueOnce([
      { id: "user-1", name: "Ada", email: "ada@example.test" },
      { id: "user-3", name: "Other", email: "Ada@Example.test" },
    ]);

    await expect(
      h.routes.status({
        context: { actor: h.admin },
        input: { email: "ada@example.test" },
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
