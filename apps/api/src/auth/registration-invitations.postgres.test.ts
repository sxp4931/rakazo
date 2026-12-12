import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EmailEmulator, FakeSandboxProvider } from "@rakazo/adapters";
import { hashPassword } from "@rakazo/auth";
import { bootstrapUserSpace, createDb, runAsSystem } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import {
  formatRegistrationInvitationCode,
  normalizeRegistrationInvitationCode,
  registrationInvitationId,
  registrationInvitationIdentifier,
} from "./registration-invitations.js";

const databaseUrl = process.env.VERIFY_DATABASE === "1" ? process.env.DATABASE_URL : undefined;
const webOrigin = "http://127.0.0.1:5173";
const suffix = Date.now().toString(36);
const admin = { email: `admin-${suffix}@example.test`, password: "fake-admin-password-123" };
const invited = {
  email: `invited-${suffix}@example.test`,
  name: "Invited Person",
  password: "fake-invited-password-123",
};

describe.skipIf(!databaseUrl)("registration invitations end to end", () => {
  let dataDir: string | undefined;
  let handles: Awaited<ReturnType<typeof createApp>>;
  let pool: ReturnType<typeof createDb>["pool"] | undefined;
  let email: EmailEmulator;

  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "rakazo-registration-invite-"));
    email = new EmailEmulator();
    const created = createDb(databaseUrl!, {
      applicationName: "rakazo-invite-test",
      // PGlite serves one connection at a time, so key-store lookups inside the redemption
      // transaction would deadlock. Encryption is not what this suite exercises.
      encryptContent: false,
    });
    pool = created.pool;
    handles = await createApp({
      prisma: created.prisma,
      databaseUrl: databaseUrl!,
      dataDir,
      email,
      signupsEnabled: "false",
      signupAllowlist: "",
      adminEmails: [admin.email],
      authSecret: "registration-invite-test-secret-at-least-32-characters",
      authUrl: webOrigin,
      webOrigin,
      sandbox: new FakeSandboxProvider(),
      wakeupDriver: "memory",
    });
    const adminId = randomUUID();
    const passwordHash = await hashPassword(admin.password);
    await runAsSystem("create the registration invitation admin fixture", async () => {
      await handles.prisma.user.create({
        data: {
          id: adminId,
          name: "Admin",
          email: admin.email,
          emailVerified: true,
          accounts: {
            create: {
              id: randomUUID(),
              accountId: adminId,
              providerId: "credential",
              password: passwordHash,
            },
          },
        },
      });
      await bootstrapUserSpace(handles.prisma, { id: adminId });
    });
  }, 180_000);

  afterAll(async () => {
    try {
      await handles?.stop();
    } finally {
      await pool?.end();
      if (dataDir) await rm(dataDir, { recursive: true, force: true });
    }
  });

  function post(path: string, body: object, cookie?: string) {
    return handles.app.request(path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: webOrigin,
        ...(cookie ? { cookie } : {}),
      },
      body: JSON.stringify(body),
    });
  }

  function cookieOf(response: Response) {
    return response.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
  }

  it("creates a credential account that owns a personal Space without admin rights, once", {
    timeout: 180_000,
  }, async () => {
    // Signup is closed, so the invitation mailbox proof is the only way in.
    expect(
      (
        await post("/api/auth/sign-up/email", {
          ...invited,
          email: `walkin-${suffix}@example.test`,
        })
      ).status,
    ).toBe(400);
    expect(email.sent).toHaveLength(0);

    const adminSignIn = await post("/api/auth/sign-in/email", admin);
    expect(adminSignIn.status, await adminSignIn.clone().text()).toBe(200);
    const adminCookie = cookieOf(adminSignIn);
    expect(adminCookie).not.toBe("");

    const issued = await post(
      "/api/admin/registration-invitations",
      { email: invited.email },
      adminCookie,
    );
    expect(issued.status).toBe(201);
    expect(await issued.json()).toMatchObject({
      email: invited.email,
      expiresAt: expect.any(String),
    });
    expect(email.sent).toHaveLength(1);
    const mailed = email.sent[0]!;
    expect(mailed.to).toBe(invited.email);
    const code = normalizeRegistrationInvitationCode(
      mailed.text.match(/[a-f0-9]{4}(?:-[a-f0-9]{4}){9}/)?.[0] ?? "",
    );
    if (!code) throw new Error("The invitation email did not contain a code");

    const redeem = () =>
      post("/api/registration-invitations/redeem", {
        email: invited.email.toUpperCase(),
        name: `  ${invited.name}  `,
        password: invited.password,
        code: formatRegistrationInvitationCode(code).toUpperCase(),
      });
    const redeemed = await redeem();
    expect(redeemed.status).toBe(201);

    // The real Better Auth credential endpoint accepts the password set at redemption.
    const signIn = await post("/api/auth/sign-in/email", invited);
    expect(signIn.status).toBe(200);
    const invitedCookie = cookieOf(signIn);
    expect(invitedCookie).not.toBe("");

    const { user, member, spaceMemberships } = await runAsSystem(
      "read the redeemed account's workspace",
      async () => {
        const user = await handles.prisma.user.findUniqueOrThrow({
          where: { email: invited.email },
          select: {
            id: true,
            name: true,
            emailVerified: true,
            accounts: { select: { providerId: true, accountId: true, password: true } },
          },
        });
        const [member] = await handles.prisma.member.findMany({
          where: { userId: user.id },
          select: {
            role: true,
            organizationId: true,
            organization: { select: { name: true, slug: true } },
          },
        });
        const spaceMemberships = await handles.prisma.spaceMember.findMany({
          where: { userId: user.id },
          select: {
            role: true,
            space: {
              select: {
                id: true,
                name: true,
                isDefault: true,
                createdByUserId: true,
                organizationId: true,
              },
            },
          },
        });
        return { user, member, spaceMemberships };
      },
    );

    expect(user).toMatchObject({ name: invited.name, emailVerified: true });
    expect(user.accounts).toEqual([
      {
        providerId: "credential",
        accountId: user.id,
        password: expect.any(String),
      },
    ]);
    expect(member).toMatchObject({
      role: "owner",
      organization: { name: "Personal", slug: `user-${user.id.slice(0, 12)}` },
    });
    expect(spaceMemberships).toHaveLength(1);
    expect(spaceMemberships[0]!.role).toBe("owner");
    expect(spaceMemberships[0]!.space).toMatchObject({
      id: member!.organizationId,
      organizationId: member!.organizationId,
      name: "Personal",
      isDefault: true,
      createdByUserId: user.id,
    });

    // Signing in never grants deployment administration.
    const adminAttempt = await handles.app.request("/api/admin/registration-invitations", {
      headers: { origin: webOrigin, cookie: invitedCookie },
    });
    expect(adminAttempt.status).toBe(403);

    // The consumed proof cannot mint a second account.
    expect((await redeem()).status).toBe(403);
    const after = await runAsSystem("read the consumed invitation", async () => ({
      users: await handles.prisma.user.count({ where: { email: invited.email } }),
      proof: await handles.prisma.verification.findUnique({
        where: { id: registrationInvitationId(code) },
        select: { id: true },
      }),
      proofRows: await handles.prisma.verification.count({
        where: { identifier: registrationInvitationIdentifier(invited.email) },
      }),
    }));
    expect(after.users).toBe(1);
    expect(after.proof).toBeNull();
    expect(after.proofRows).toBe(0);
  });

  it("limits reissuance through the real verification adapter", { timeout: 120_000 }, async () => {
    const adminSignIn = await post("/api/auth/sign-in/email", admin);
    expect(adminSignIn.status).toBe(200);
    const adminCookie = cookieOf(adminSignIn);
    const recipient = `rate-${suffix}@example.test`;
    const issue = () =>
      post("/api/admin/registration-invitations", { email: recipient }, adminCookie);
    for (let attempt = 0; attempt < 5; attempt += 1) expect((await issue()).status).toBe(201);
    const limited = await issue();
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("600");
    expect(await limited.json()).toMatchObject({
      message: "Too many attempts. Try again later.",
    });
  });
});
