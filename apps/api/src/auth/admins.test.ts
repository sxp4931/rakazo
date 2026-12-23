import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it } from "vitest";
import type { AdminContext } from "../cli/admin/admin-command.js";
import { parseAdminArgs } from "../cli/admin/commands.js";
import {
  adminNotificationEmails,
  hasAvailableAdmin,
  hasServerAdmin,
  isAdmin,
  serverAdminSetup,
} from "./admins.js";

describe("isAdmin", () => {
  const users = [
    { id: "verified", email: "Admin@Example.test", emailVerified: true },
    { id: "unverified", email: "admin@example.test", emailVerified: false },
    { id: "stable", email: "stable@example.test", emailVerified: true },
  ];
  const prisma = {
    user: {
      findUnique: async ({ where }: { where: { id: string } }) =>
        users.find((user) => user.id === where.id) ?? null,
    },
  } as unknown as PrismaClient;

  it("requires a listed, verified email when no stable admin id is set", async () => {
    const deps = { prisma, env: { adminEmails: ["admin@example.test"] } as never };
    expect(await isAdmin(deps, "verified")).toBe(true);
    expect(await isAdmin(deps, "unverified")).toBe(false);
    expect(await isAdmin({ prisma, env: {} as never }, "verified")).toBe(false);
    expect(await isAdmin(deps, "stable")).toBe(false);
  });

  it("makes the stable admin id authoritative and ignores the email list", async () => {
    const deps = {
      prisma,
      env: { adminEmails: ["admin@example.test"], adminUserId: "stable" } as never,
    };
    expect(await isAdmin(deps, "stable")).toBe(true);
    // The account whose address the legacy list names is no longer an admin.
    expect(await isAdmin(deps, "verified")).toBe(false);
  });

  it("still requires the stable admin's email to be verified", async () => {
    const deps = {
      prisma,
      env: { adminEmails: ["admin@example.test"], adminUserId: "unverified" } as never,
    };
    expect(await isAdmin(deps, "unverified")).toBe(false);
    // A configured but unusable id does not fall back to the legacy list.
    expect(await isAdmin(deps, "verified")).toBe(false);
  });

  it("recognizes no admin when the configured stable id matches no account", async () => {
    const deps = {
      prisma,
      env: { adminEmails: ["admin@example.test"], adminUserId: "missing" } as never,
    };
    expect(await isAdmin(deps, "missing")).toBe(false);
    expect(await isAdmin(deps, "verified")).toBe(false);
  });
});

describe("adminNotificationEmails", () => {
  const users = [
    { id: "stable", email: "stable@example.test", emailVerified: true },
    { id: "unverified", email: "unverified@example.test", emailVerified: false },
  ];
  const prisma = {
    user: {
      findUnique: async ({ where }: { where: { id: string } }) =>
        users.find((user) => user.id === where.id) ?? null,
      findMany: async () => [],
    },
  } as unknown as PrismaClient;

  it("addresses only the stable admin's verified email", async () => {
    expect(
      await adminNotificationEmails({
        prisma,
        env: { adminEmails: ["legacy@example.test"], adminUserId: "stable" } as never,
      }),
    ).toEqual(["stable@example.test"]);
  });

  it("falls back to the legacy list when the stable id is unset", async () => {
    expect(
      await adminNotificationEmails({
        prisma,
        env: { adminEmails: ["legacy@example.test"] } as never,
      }),
    ).toEqual(["legacy@example.test"]);
  });

  it("sends nothing to an unverified or missing stable account", async () => {
    for (const adminUserId of ["unverified", "missing"]) {
      expect(
        await adminNotificationEmails({
          prisma,
          env: { adminEmails: ["legacy@example.test"], adminUserId } as never,
        }),
      ).toEqual([]);
    }
  });
});

describe("hasAvailableAdmin", () => {
  const users = [
    { id: "stable", email: "stable@example.test", emailVerified: true },
    { id: "unverified", email: "unverified@example.test", emailVerified: false },
  ];
  const prisma = {
    user: {
      findUnique: async ({ where }: { where: { id: string } }) =>
        users.find((user) => user.id === where.id) ?? null,
      findFirst: async () => null,
    },
  } as unknown as PrismaClient;

  it("requires the configured stable id to resolve to a verified account", async () => {
    for (const adminUserId of ["stable", "unverified", "missing"]) {
      expect(
        await hasAvailableAdmin({
          prisma,
          env: { adminEmails: ["legacy@example.test"], adminUserId } as never,
        }),
      ).toBe(adminUserId === "stable");
    }
  });

  it("falls back to a nonempty legacy list when the stable id is unset", async () => {
    expect(
      await hasAvailableAdmin({
        prisma,
        env: { adminEmails: ["legacy@example.test"] } as never,
      }),
    ).toBe(true);
    expect(await hasAvailableAdmin({ prisma, env: { adminEmails: [] } as never })).toBe(false);
  });
});

it("lets only the operator grant and revoke verified server access independently of messaging", async () => {
  const account = {
    id: "member",
    email: "operator@example.test",
    emailVerified: false,
    deactivatedAt: null,
    accountTeardownStarted: false,
    serverAdmin: false,
    canManageMessaging: true,
  };
  const prisma = {
    user: {
      findMany: async () => [account],
      findUnique: async () => account,
      findFirst: async () => (account.serverAdmin && account.emailVerified ? account : null),
      updateMany: async ({
        where,
        data,
      }: {
        where: Partial<typeof account>;
        data: Partial<typeof account>;
      }) => {
        if (
          !Object.entries(where).every(
            ([key, value]) => account[key as keyof typeof account] === value,
          )
        )
          return { count: 0 };
        Object.assign(account, data);
        return { count: 1 };
      },
    },
  } as unknown as PrismaClient;
  const context = { prisma, env: { adminEmails: [] } } as unknown as AdminContext;
  const change = (action: string) =>
    parseAdminArgs(["server-admin", action, account.email])!.run(context);
  const setup = async () => serverAdminSetup(account, [], await hasServerAdmin(prisma, []));
  expect(await setup()).toMatchObject({ role: "unconfigured", needsVerification: true });
  await expect(change("grant")).rejects.toThrow(/unverified/);
  account.emailVerified = true;
  expect(await isAdmin(context, account.id)).toBe(false);
  await change("grant");
  expect(await isAdmin(context, account.id)).toBe(true);
  expect(await setup()).toEqual({ role: "admin" });
  expect(
    serverAdminSetup({ ...account, serverAdmin: false }, [], await hasServerAdmin(prisma, [])),
  ).toMatchObject({ role: "member" });
  account.emailVerified = false;
  expect(await isAdmin(context, account.id)).toBe(false);
  expect(await setup()).toEqual({ role: "verify" });
  await change("revoke");
  account.emailVerified = true;
  expect(await isAdmin(context, account.id)).toBe(false);
  expect(account.canManageMessaging).toBe(true);
  context.env.adminEmails = [account.email];
  await expect(change("revoke")).resolves.toMatchObject({ json: { admin: true, granted: false } });
});
