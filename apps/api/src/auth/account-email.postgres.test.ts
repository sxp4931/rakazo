import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EmailEmulator, FakeSandboxProvider } from "@rakazo/adapters";
import { runAsSystem } from "@rakazo/db";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.js";

const databaseUrl = process.env.VERIFY_DATABASE === "1" ? process.env.DATABASE_URL : undefined;
const webOrigin = "http://127.0.0.1:5173";
const password = "fake-email-change-password-123";

describe.skipIf(!databaseUrl)("account email change", () => {
  let dataDir: string | undefined;
  let handles: Awaited<ReturnType<typeof createApp>>;
  let email: EmailEmulator;
  let serial = 0;

  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "rakazo-email-change-"));
    email = new EmailEmulator();
    handles = await createApp({
      databaseUrl: databaseUrl!,
      dataDir,
      email,
      signupsEnabled: "true",
      authSecret: "email-change-test-secret-at-least-32-characters",
      authUrl: webOrigin,
      webOrigin,
      sandbox: new FakeSandboxProvider(),
      wakeupDriver: "memory",
    });
  });

  afterEach(() => {
    email.sent.length = 0;
  });

  afterAll(async () => {
    try {
      await handles?.stop();
    } finally {
      if (dataDir) await rm(dataDir, { recursive: true, force: true });
    }
  });

  function emailAddress(prefix: string) {
    serial += 1;
    return `${prefix}-${Date.now().toString(36)}-${serial}@example.test`;
  }

  function post(path: string, body: object, cookie?: string) {
    return handles.app.request(`/api/account-email${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: webOrigin,
        ...(cookie ? { cookie } : {}),
      },
      body: JSON.stringify(body),
    });
  }

  async function signUp(address = emailAddress("owner")) {
    const response = await handles.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: webOrigin },
      body: JSON.stringify({ email: address, password, name: "Email changer" }),
    });
    expect(response.status).toBeLessThan(400);
    const body = (await response.json()) as { token?: string };
    const cookie = response.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
    const user = await runAsSystem("read the email-change fixture", () =>
      handles.prisma.user.findUniqueOrThrow({ where: { email: address } }),
    );
    // Sign-up verification mail is not part of the email-change flow these tests inspect.
    email.sent.length = 0;
    return { address, cookie, userId: user.id, token: body.token };
  }

  async function codeFor(address: string) {
    const message = email.sent.find((candidate) => candidate.to === address);
    const code = message?.text.match(/[A-Za-z0-9_-]{43}/)?.[0];
    if (!code) throw new Error(`No code was sent to ${address}`);
    return code;
  }

  it("sends a code to the new mailbox, updates the same account, and revokes every session", async () => {
    const owner = await signUp();
    const other = await signUp();
    const newEmail = emailAddress("new");
    const otherSession = await handles.app.request("/api/auth/sign-in/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: webOrigin },
      body: JSON.stringify({ email: owner.address, password }),
    });
    expect(otherSession.status).toBe(200);
    const otherSessionCookie = otherSession.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
    const resetIdentifier = createHash("sha256")
      .update("reset-password:fixture")
      .digest("base64url");
    await runAsSystem("add stale auth fixtures", async () => {
      await handles.prisma.verification.createMany({
        data: [
          {
            id: "fixture-reset",
            identifier: resetIdentifier,
            value: owner.userId,
            expiresAt: new Date(Date.now() + 60_000),
          },
          {
            id: "fixture-otp",
            identifier: `sign-in-otp-${owner.address}`,
            value: "hash:0",
            expiresAt: new Date(Date.now() + 60_000),
          },
          {
            id: "fixture-proof",
            identifier: "identity-confirmed-fixture",
            value: owner.userId,
            expiresAt: new Date(Date.now() + 60_000),
          },
          {
            id: "fixture-other-reset",
            identifier: resetIdentifier,
            value: other.userId,
            expiresAt: new Date(Date.now() + 60_000),
          },
        ],
      });
      const ownerSession = await handles.prisma.session.findFirstOrThrow({
        where: { userId: owner.userId },
        select: { id: true },
      });
      await handles.prisma.oauthClient.create({
        data: { id: `client-${owner.userId}`, clientId: `client-${owner.userId}` },
      });
      await handles.prisma.userDevice.createMany({
        data: [
          {
            id: `device-${owner.userId}`,
            userId: owner.userId,
            name: "Owner phone",
            platform: "ios",
            sessionId: ownerSession.id,
            tokenHash: `device-token-${owner.userId}`,
          },
          {
            id: `device-${other.userId}`,
            userId: other.userId,
            name: "Other phone",
            platform: "ios",
            sessionId: null,
            tokenHash: `device-token-${other.userId}`,
          },
        ],
      });
      await handles.prisma.oauthRefreshToken.createMany({
        data: [
          {
            id: `refresh-${owner.userId}`,
            token: `refresh-token-${owner.userId}`,
            clientId: `client-${owner.userId}`,
            userId: owner.userId,
            expiresAt: new Date(Date.now() + 60_000),
            createdAt: new Date(),
          },
          {
            id: `refresh-${other.userId}`,
            token: `refresh-token-${other.userId}`,
            clientId: `client-${owner.userId}`,
            userId: other.userId,
            expiresAt: new Date(Date.now() + 60_000),
            createdAt: new Date(),
          },
        ],
      });
      await handles.prisma.oauthAccessToken.create({
        data: {
          id: `access-${owner.userId}`,
          token: `access-token-${owner.userId}`,
          clientId: `client-${owner.userId}`,
          userId: owner.userId,
          expiresAt: new Date(Date.now() + 60_000),
          createdAt: new Date(),
        },
      });
      await handles.prisma.apiKey.create({
        data: {
          id: `key-${owner.userId}`,
          referenceId: owner.userId,
          key: `api-key-${owner.userId}`,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      });
    });

    const capability = await handles.app.request("/api/account-email", {
      headers: { origin: webOrigin, cookie: owner.cookie },
    });
    expect(await capability.json()).toMatchObject({
      available: true,
      currentEmail: owner.address,
      requiresPassword: true,
    });

    const requested = await post("/request", { newEmail, currentPassword: password }, owner.cookie);
    expect(requested.status).toBe(200);
    expect(await requested.json()).toMatchObject({ status: "verification_sent" });
    expect(email.sent).toHaveLength(2);
    const proof = email.sent.find((message) => message.to === newEmail)!;
    expect(proof.text).not.toContain("http");
    expect(email.sent.find((message) => message.to === owner.address)).toBeTruthy();
    const code = await codeFor(newEmail);

    const wrongSession = await post("/confirm", { token: code }, otherSessionCookie);
    expect(wrongSession.status).toBe(400);
    expect(await wrongSession.json()).toMatchObject({ code: "TOKEN_STALE" });

    const confirmed = await post("/confirm", { token: code }, owner.cookie);
    expect(confirmed.status).toBe(200);
    expect(await confirmed.json()).toEqual({ email: newEmail, emailVerified: true });
    const confirmedCookies = confirmed.headers
      .getSetCookie()
      .filter((value) => value.includes("session_token="));
    expect(confirmedCookies.length).toBeGreaterThan(0);
    expect(confirmedCookies.every((value) => /max-age=0/i.test(value))).toBe(true);
    const stored = await runAsSystem("read the changed account", () =>
      handles.prisma.user.findUniqueOrThrow({ where: { id: owner.userId } }),
    );
    expect(stored).toMatchObject({ id: owner.userId, email: newEmail, emailVerified: true });
    expect(
      await runAsSystem("count remaining sessions", () =>
        handles.prisma.session.count({ where: { userId: owner.userId } }),
      ),
    ).toBe(0);
    const credentials = await runAsSystem("read revoked credentials", async () => ({
      device: await handles.prisma.userDevice.findUniqueOrThrow({
        where: { id: `device-${owner.userId}` },
      }),
      otherDevice: await handles.prisma.userDevice.findUniqueOrThrow({
        where: { id: `device-${other.userId}` },
      }),
      refresh: await handles.prisma.oauthRefreshToken.findUniqueOrThrow({
        where: { id: `refresh-${owner.userId}` },
      }),
      otherRefresh: await handles.prisma.oauthRefreshToken.findUniqueOrThrow({
        where: { id: `refresh-${other.userId}` },
      }),
      access: await handles.prisma.oauthAccessToken.findUniqueOrThrow({
        where: { id: `access-${owner.userId}` },
      }),
      apiKey: await handles.prisma.apiKey.findUniqueOrThrow({
        where: { id: `key-${owner.userId}` },
      }),
    }));
    expect(credentials.device.revokedAt).not.toBeNull();
    expect(credentials.otherDevice.revokedAt).toBeNull();
    expect(credentials.refresh.revoked).not.toBeNull();
    expect(credentials.otherRefresh.revoked).toBeNull();
    expect(credentials.access.revoked).not.toBeNull();
    expect(credentials.apiKey).not.toBeNull();
    const stale = await runAsSystem("read stale auth rows", async () => ({
      reset: await handles.prisma.verification.findUnique({ where: { id: "fixture-reset" } }),
      otp: await handles.prisma.verification.findUnique({ where: { id: "fixture-otp" } }),
      proof: await handles.prisma.verification.findUnique({ where: { id: "fixture-proof" } }),
      otherReset: await handles.prisma.verification.findUnique({
        where: { id: "fixture-other-reset" },
      }),
    }));
    expect(stale).toMatchObject({ reset: null, otp: null, proof: null });
    expect(stale.otherReset).not.toBeNull();

    const oldSignIn = await handles.app.request("/api/auth/sign-in/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: webOrigin },
      body: JSON.stringify({ email: owner.address, password }),
    });
    expect(oldSignIn.status).toBe(401);
    const newSignIn = await handles.app.request("/api/auth/sign-in/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: webOrigin },
      body: JSON.stringify({ email: newEmail, password }),
    });
    expect(newSignIn.status).toBe(200);
    const replayCookie = newSignIn.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
    const replay = await post("/confirm", { token: code }, replayCookie);
    expect(replay.status).toBe(400);
    expect(await replay.json()).toMatchObject({ code: "TOKEN_USED" });
  });

  it("locks password attempts after five failures", async () => {
    const owner = await signUp();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const response = await post(
        "/request",
        { newEmail: emailAddress("wrong"), currentPassword: "wrong-password" },
        owner.cookie,
      );
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ code: "INVALID_PASSWORD" });
    }
    const limited = await post(
      "/request",
      { newEmail: emailAddress("wrong"), currentPassword: "wrong-password" },
      owner.cookie,
    );
    expect(limited.status).toBe(429);
    expect(await limited.json()).toMatchObject({ code: "REAUTHENTICATION_REQUIRED" });
  });

  it("cancels a pending change with 204 and leaves no usable code", async () => {
    const owner = await signUp();
    const newEmail = emailAddress("cancel");
    expect(
      (await post("/request", { newEmail, currentPassword: password }, owner.cookie)).status,
    ).toBe(200);
    const code = await codeFor(newEmail);
    const cancelled = await post("/cancel", {}, owner.cookie);
    expect(cancelled.status).toBe(204);
    const capability = await handles.app.request("/api/account-email", {
      headers: { origin: webOrigin, cookie: owner.cookie },
    });
    expect(await capability.json()).toMatchObject({
      pendingEmailMasked: null,
      pendingExpiresAt: null,
    });
    const confirm = await post("/confirm", { token: code }, owner.cookie);
    expect(confirm.status).toBe(400);
    expect(await confirm.json()).toMatchObject({ code: "TOKEN_STALE" });
  });

  it("refuses an expired code", async () => {
    const owner = await signUp();
    const newEmail = emailAddress("expired");
    expect(
      (await post("/request", { newEmail, currentPassword: password }, owner.cookie)).status,
    ).toBe(200);
    const code = await codeFor(newEmail);
    await runAsSystem("expire the email change", () =>
      handles.prisma.verification.update({
        where: { id: `account-email-change-${owner.userId}` },
        data: { expiresAt: new Date(Date.now() - 1_000) },
      }),
    );
    const confirm = await post("/confirm", { token: code }, owner.cookie);
    expect(confirm.status).toBe(400);
    expect(await confirm.json()).toMatchObject({ code: "TOKEN_EXPIRED" });
  });

  it("refuses a code after the account changed", async () => {
    const owner = await signUp();
    const newEmail = emailAddress("stale");
    expect(
      (await post("/request", { newEmail, currentPassword: password }, owner.cookie)).status,
    ).toBe(200);
    const code = await codeFor(newEmail);
    await runAsSystem("change the account after requesting", () =>
      handles.prisma.user.update({ where: { id: owner.userId }, data: { name: "Changed" } }),
    );
    const confirm = await post("/confirm", { token: code }, owner.cookie);
    expect(confirm.status).toBe(400);
    expect(await confirm.json()).toMatchObject({ code: "TOKEN_STALE" });
  });

  it("refuses a code after the credential changed", async () => {
    const owner = await signUp();
    const newEmail = emailAddress("credential-stale");
    expect(
      (await post("/request", { newEmail, currentPassword: password }, owner.cookie)).status,
    ).toBe(200);
    const code = await codeFor(newEmail);
    await runAsSystem("replace the credential after requesting", () =>
      handles.prisma.account.updateMany({
        where: { userId: owner.userId, providerId: "credential" },
        data: { password: "changed-credential-hash" },
      }),
    );
    const confirm = await post("/confirm", { token: code }, owner.cookie);
    expect(confirm.status).toBe(400);
    expect(await confirm.json()).toMatchObject({ code: "TOKEN_STALE" });
  });

  it("refuses when the old address still has an unresolved grant", async () => {
    const owner = await signUp();
    await runAsSystem("add a pending grant", () =>
      handles.prisma.accessGrant.create({
        data: { id: `grant-${owner.userId}`, email: owner.address, creditCents: 100 },
      }),
    );
    const response = await post(
      "/request",
      { newEmail: emailAddress("granted"), currentPassword: password },
      owner.cookie,
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "EMAIL_NOT_ALLOWED" });
    await runAsSystem("remove the pending grant", () =>
      handles.prisma.accessGrant.deleteMany({ where: { email: owner.address } }),
    );
  });

  it("refuses a managed identity and a bearer without the session cookie", async () => {
    const owner = await signUp();
    const bearer = await handles.app.request("/api/account-email", {
      headers: { origin: webOrigin, authorization: `Bearer ${owner.token}` },
    });
    expect(bearer.status).toBe(401);
    const mixed = await handles.app.request("/api/account-email", {
      headers: {
        origin: webOrigin,
        cookie: owner.cookie,
        authorization: `Bearer ${owner.token}`,
      },
    });
    expect(mixed.status).toBe(401);
    const mixedWrite = await handles.app.request("/api/account-email/request", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: webOrigin,
        cookie: owner.cookie,
        authorization: `Bearer ${owner.token}`,
      },
      body: JSON.stringify({ newEmail: emailAddress("mixed"), currentPassword: password }),
    });
    expect(mixedWrite.status).toBe(401);
    expect(email.sent).toHaveLength(0);
    await runAsSystem("link a managed identity", () =>
      handles.prisma.account.create({
        data: {
          id: `managed-${owner.userId}`,
          accountId: `managed-${owner.userId}`,
          providerId: "oidc",
          userId: owner.userId,
        },
      }),
    );
    const capability = await handles.app.request("/api/account-email", {
      headers: { origin: webOrigin, cookie: owner.cookie },
    });
    expect(await capability.json()).toMatchObject({
      available: false,
      reason: "sso_managed",
    });
    const response = await post(
      "/request",
      { newEmail: emailAddress("managed"), currentPassword: password },
      owner.cookie,
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "SSO_MANAGED" });
  });
});
