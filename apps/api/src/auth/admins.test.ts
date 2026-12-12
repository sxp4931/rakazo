import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it } from "vitest";
import { adminNotificationEmails, hasAvailableAdmin, isAdmin } from "./admins.js";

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
