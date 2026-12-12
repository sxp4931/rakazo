import type { Auth } from "@rakazo/auth";
import type { Db } from "@rakazo/db";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";

import type { InvitationRateLimitStore } from "./registration-invitation-rate-limit.js";
import type { RegistrationInvitationEnv } from "./registration-invitations.js";
import {
  formatRegistrationInvitationCode,
  mountRegistrationInvitationRoutes,
  newRegistrationInvitationCode,
  normalizeRegistrationInvitationCode,
  registrationInvitationId,
  registrationInvitationIdentifier,
} from "./registration-invitations.js";

const WEB_ORIGIN = "https://app.example.test";
const ADMIN_EMAIL = "admin@example.test";
const CODE_PREFIX = "rakazo:registration-invite:";

type Invite = {
  id: string;
  identifier: string;
  value: string;
  expiresAt: Date;
  createdAt: Date;
  /** The raw proof, kept only by this test fixture so a request can present it. */
  code?: string;
};

type UserRow = { id: string; email: string; emailVerified: boolean; name?: string };

function matches(invite: Invite, where: Record<string, unknown>): boolean {
  if (where.id !== undefined && invite.id !== where.id) return false;
  if (where.value !== undefined && invite.value !== where.value) return false;
  const identifier = where.identifier;
  if (typeof identifier === "string") {
    if (invite.identifier !== identifier) return false;
  } else if (identifier && typeof identifier === "object" && "startsWith" in identifier) {
    if (!invite.identifier.startsWith(String(identifier.startsWith))) return false;
  }
  const expiresAt = where.expiresAt;
  if (
    expiresAt &&
    typeof expiresAt === "object" &&
    "gt" in expiresAt &&
    invite.expiresAt.getTime() <= (expiresAt.gt as Date).getTime()
  )
    return false;
  return true;
}

function createHarness({
  invites = [],
  users = [],
  sendEmail = vi.fn(async () => {}),
  hashPassword = async (password: string) => `hashed:${password}`,
  rateLimitStore: rateLimitStoreOverride,
  env = {},
  hasEmail = true,
}: {
  invites?: Invite[];
  users?: UserRow[];
  sendEmail?: (message: unknown) => Promise<void>;
  hashPassword?: (password: string) => Promise<string>;
  rateLimitStore?: InvitationRateLimitStore;
  env?: Partial<RegistrationInvitationEnv>;
  hasEmail?: boolean;
} = {}) {
  const state = {
    invites: [...invites],
    users: [...users],
    sent: [] as Array<{ to: string | string[]; subject: string; text: string; html?: string }>,
    createdUsers: [] as Array<Record<string, unknown>>,
    bootstrapped: [] as string[],
    events: [] as string[],
  };
  const verification = {
    findUnique: async ({ where }: { where: { id: string } }) =>
      state.invites.find((invite) => invite.id === where.id) ?? null,
    findMany: async ({ where }: { where: Record<string, unknown> }) =>
      state.invites.filter((invite) => matches(invite, where)),
    deleteMany: async ({ where }: { where: Record<string, unknown> }) => {
      state.events.push("delete");
      const before = state.invites.length;
      state.invites = state.invites.filter((invite) => !matches(invite, where));
      return { count: before - state.invites.length };
    },
    create: async ({ data }: { data: Omit<Invite, "createdAt"> }) => {
      state.events.push("create");
      if (state.invites.some((invite) => invite.id === data.id))
        throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
      const invite = { ...data, createdAt: new Date() };
      state.invites.push(invite);
      return invite;
    },
  };
  const user = {
    findUnique: async ({ where }: { where: { id?: string; email?: string } }) =>
      state.users.find(
        (row) =>
          (where.id !== undefined && row.id === where.id) ||
          (where.email !== undefined && row.email === where.email),
      ) ?? null,
    findFirst: async ({ where }: { where: { email: { equals: string; mode: "insensitive" } } }) =>
      state.users.find((row) => row.email.toLowerCase() === where.email.equals.toLowerCase()) ??
      null,
    create: async ({ data }: { data: Record<string, unknown> }) => {
      const email = String(data.email);
      if (state.users.some((row) => row.email === email))
        throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
      state.users.push({
        id: String(data.id),
        email,
        emailVerified: Boolean(data.emailVerified),
        name: typeof data.name === "string" ? data.name : undefined,
      });
      state.createdUsers.push(data);
      return { id: data.id };
    },
  };
  const prisma = {
    verification,
    user,
    $executeRaw: async (_strings: TemplateStringsArray, ...values: unknown[]) => {
      state.events.push(`lock:${values.join(":")}`);
      return 1;
    },
    $transaction: async (run: (tx: unknown) => Promise<unknown>) => run(prisma),
  } as unknown as Db;
  // In-memory twin of Better Auth's first-writer-wins verification reservation.
  const limited = new Map<string, Date>();
  const rateLimitStore = rateLimitStoreOverride ?? {
    findVerificationValue: async (identifier: string) => {
      const expiresAt = limited.get(identifier);
      return expiresAt ? { expiresAt } : null;
    },
    reserveVerificationValue: async (data: { identifier: string; expiresAt: Date }) => {
      if (limited.has(data.identifier)) return false;
      limited.set(data.identifier, data.expiresAt);
      return true;
    },
    deleteVerificationByIdentifier: async (identifier: string) => {
      limited.delete(identifier);
    },
  };
  const auth = {
    $context: Promise.resolve({
      password: { hash: hashPassword },
      logger: { error: () => {} },
    }),
  } as unknown as Auth;
  const readSession = async (request: Request) => {
    const cookie = request.headers.get("cookie") ?? "";
    if (cookie.includes("admin-session")) return { user: { id: "admin" } };
    if (cookie.includes("member-session")) return { user: { id: "member" } };
    return null;
  };
  const email = hasEmail
    ? ({
        send: async (message: (typeof state.sent)[number]) => {
          state.sent.push(message);
          await sendEmail(message);
        },
      } as never)
    : undefined;
  const app = new Hono();
  mountRegistrationInvitationRoutes(app, {
    prisma,
    auth,
    env: {
      webOrigin: WEB_ORIGIN,
      apiUrl: WEB_ORIGIN,
      authUrl: WEB_ORIGIN,
      nodeEnv: "production",
      signupsEnabled: "false",
      signupAllowlist: undefined,
      adminEmails: [ADMIN_EMAIL],
      breachedPasswordCheck: false,
      ...env,
    } as RegistrationInvitationEnv,
    email,
    readSession,
    rateLimitStore,
    bootstrapUserSpace: async (_tx, created) => {
      state.bootstrapped.push(created.id);
      return { spaceId: "space" };
    },
  });
  return { app, state, sendEmail };
}

function headers(cookie = "admin-session", origin = WEB_ORIGIN) {
  return {
    origin,
    cookie: `session=${cookie}`,
    "content-type": "application/json",
  };
}

function deleteHeaders(cookie = "admin-session", origin = WEB_ORIGIN) {
  return {
    origin,
    cookie: `session=${cookie}`,
    "content-type": "application/json",
  };
}

function post(
  app: Hono,
  path: string,
  body: unknown,
  cookie = "admin-session",
  origin = WEB_ORIGIN,
) {
  return app.request(path, {
    method: "POST",
    headers: headers(cookie, origin),
    body: JSON.stringify(body),
  });
}

async function issue(app: Hono, email: string, cookie = "admin-session") {
  return post(app, "/api/admin/registration-invitations", { email }, cookie);
}

function liveInvite(email: string, code = newRegistrationInvitationCode()): Invite {
  return {
    id: registrationInvitationId(code),
    identifier: registrationInvitationIdentifier(email),
    value: email,
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    createdAt: new Date(),
    code,
  };
}

describe("registration invitation codes", () => {
  it("are 160-bit hex codes that survive copy-paste formatting", () => {
    const code = newRegistrationInvitationCode();
    expect(code).toMatch(/^[a-f0-9]{40}$/);
    const formatted = formatRegistrationInvitationCode(code);
    expect(formatted).toBe(code.replace(/(.{4})/g, "$1-").replace(/-$/, ""));
    expect(normalizeRegistrationInvitationCode(formatted.toUpperCase())).toBe(code);
    expect(normalizeRegistrationInvitationCode("not a code")).toBeNull();
    expect(registrationInvitationId(code)).toMatch(new RegExp(`^${CODE_PREFIX}[a-f0-9]{64}$`));
    expect(registrationInvitationId(code)).not.toBe(`${CODE_PREFIX}${code}`);
  });
});

describe("admin registration invitations", () => {
  it("refuses non-admins without sending mail", async () => {
    const { app, state } = createHarness({
      users: [
        { id: "admin", email: ADMIN_EMAIL, emailVerified: true },
        { id: "member", email: "member@example.test", emailVerified: true },
      ],
    });
    const response = await issue(app, "invitee@example.test", "member-session");
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ message: expect.any(String) });
    expect(state.invites).toHaveLength(0);
    expect(state.sent).toHaveLength(0);
  });

  it("refuses while registration is open", async () => {
    const { app, state } = createHarness({
      users: [{ id: "admin", email: ADMIN_EMAIL, emailVerified: true }],
      env: { signupsEnabled: "true" },
    });
    const response = await issue(app, "invitee@example.test");
    expect(response.status).toBe(409);
    expect(state.invites).toHaveLength(0);
  });

  it("refuses a reserved admin address", async () => {
    const { app, state } = createHarness({
      users: [{ id: "admin", email: ADMIN_EMAIL, emailVerified: true }],
    });
    const response = await issue(app, ADMIN_EMAIL.toUpperCase());
    expect(response.status).toBe(400);
    expect(state.invites).toHaveLength(0);
  });

  it("refuses an address that already has an account", async () => {
    const { app, state } = createHarness({
      users: [
        { id: "admin", email: ADMIN_EMAIL, emailVerified: true },
        { id: "existing", email: "existing@example.test", emailVerified: true },
      ],
    });
    const response = await issue(app, "existing@example.test");
    expect(response.status).toBe(409);
    expect(state.invites).toHaveLength(0);
  });

  it("treats an account collision case-insensitively", async () => {
    const { app, state } = createHarness({
      users: [
        { id: "admin", email: ADMIN_EMAIL, emailVerified: true },
        { id: "existing", email: "Existing@Example.test", emailVerified: true },
      ],
    });
    const response = await issue(app, "existing@example.test");
    expect(response.status).toBe(409);
    expect(state.invites).toHaveLength(0);
  });

  it("requires an exact Origin, JSON, and a cookie-only admin session", async () => {
    const invite = liveInvite("invitee@example.test");
    const { app } = createHarness({
      invites: [invite],
      users: [{ id: "admin", email: ADMIN_EMAIL, emailVerified: true }],
    });
    const postPath = "/api/admin/registration-invitations";
    const deletePath = `/api/admin/registration-invitations/${encodeURIComponent(invite.id)}`;
    expect(
      (
        await app.request(postPath, {
          method: "POST",
          headers: { cookie: "session=admin-session", "content-type": "application/json" },
          body: JSON.stringify({ email: "new@example.test" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await app.request(postPath, {
          method: "POST",
          headers: headers("admin-session", "https://evil.example.test"),
          body: JSON.stringify({ email: "new@example.test" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await app.request(deletePath, {
          method: "DELETE",
          headers: { origin: WEB_ORIGIN, cookie: "session=admin-session" },
        })
      ).status,
    ).toBe(415);
    expect(
      (
        await app.request(deletePath, {
          method: "DELETE",
          headers: { cookie: "session=admin-session", "content-type": "application/json" },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await app.request(postPath, {
          method: "POST",
          headers: {
            origin: WEB_ORIGIN,
            authorization: "Bearer token",
            "content-type": "application/json",
          },
          body: JSON.stringify({ email: "new@example.test" }),
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await app.request(postPath, {
          method: "POST",
          headers: {
            ...headers(),
            authorization: "Bearer token",
          },
          body: JSON.stringify({ email: "new@example.test" }),
        })
      ).status,
    ).toBe(401);
    expect(
      (await app.request(postPath, { headers: { authorization: "Bearer token" } })).status,
    ).toBe(401);
  });

  it("admits only the stable admin id through a cookie session", async () => {
    const { app, state } = createHarness({
      users: [{ id: "admin", email: ADMIN_EMAIL, emailVerified: true }],
      env: { adminUserId: "admin" },
    });
    expect((await issue(app, "invitee@example.test")).status).toBe(201);
    expect(state.invites).toHaveLength(1);
    expect((await issue(app, "second@example.test", "member-session")).status).toBe(403);
    const legacy = createHarness({
      users: [{ id: "admin", email: ADMIN_EMAIL, emailVerified: true }],
      env: { adminUserId: "someone-else" },
    });
    expect((await issue(legacy.app, "second@example.test")).status).toBe(403);
  });

  it("refuses a sixth issuance to the same mailbox", async () => {
    const { app, state } = createHarness({
      users: [{ id: "admin", email: ADMIN_EMAIL, emailVerified: true }],
    });
    for (let attempt = 0; attempt < 5; attempt += 1)
      expect((await issue(app, "invitee@example.test")).status).toBe(201);
    expect((await issue(app, "invitee@example.test")).status).toBe(429);
    expect(state.sent).toHaveLength(5);
    expect(state.invites).toHaveLength(1);
  });

  it("fails closed when the attempt store is unavailable", async () => {
    const { app, state } = createHarness({
      users: [{ id: "admin", email: ADMIN_EMAIL, emailVerified: true }],
      rateLimitStore: {
        findVerificationValue: async () => {
          throw new Error("store unavailable");
        },
        reserveVerificationValue: async () => true,
        deleteVerificationByIdentifier: async () => {},
      },
    });
    expect((await issue(app, "invitee@example.test")).status).toBe(500);
    expect(state.invites).toHaveLength(0);
  });

  it("refuses without configured mail rather than keeping an undeliverable code", async () => {
    const { app, state } = createHarness({
      users: [{ id: "admin", email: ADMIN_EMAIL, emailVerified: true }],
      hasEmail: false,
    });
    const response = await issue(app, "invitee@example.test");
    expect(response.status).toBe(503);
    expect(state.invites).toHaveLength(0);
  });

  it("stores only a hash and mails the code to the invited mailbox", async () => {
    const { app, state } = createHarness({
      users: [{ id: "admin", email: ADMIN_EMAIL, emailVerified: true }],
    });
    const response = await issue(app, "Invitee@Example.test");
    expect(response.status).toBe(201);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      id: expect.stringMatching(new RegExp(`^${CODE_PREFIX}[a-f0-9]{64}$`)),
      email: "invitee@example.test",
      expiresAt: expect.any(String),
    });
    const mailedCode = normalizeRegistrationInvitationCode(
      state.sent[0]?.text.match(/[a-f0-9]{4}(?:-[a-f0-9]{4}){9}/)?.[0] ?? "",
    );
    expect(mailedCode).not.toBeNull();
    expect(JSON.stringify(body)).not.toContain(mailedCode!);
    expect(JSON.stringify(state.invites[0])).not.toContain(mailedCode!);
    expect(state.invites).toHaveLength(1);
    expect(state.invites[0]?.value).toBe("invitee@example.test");
    expect(state.invites[0]?.identifier).toBe(
      registrationInvitationIdentifier("invitee@example.test"),
    );
    expect(state.invites[0]?.id).not.toContain(state.invites[0]?.value ?? "");
    expect(state.sent).toHaveLength(1);
    expect(state.sent[0]?.to).toBe("invitee@example.test");
    expect(state.sent[0]?.subject).toMatch(/invit/i);
    expect(state.sent[0]?.text).toMatch(/[a-f0-9]{4}-[a-f0-9]{4}/);
    expect(state.sent[0]?.text).not.toContain("http");
  });

  it("serializes issuance per normalized email before replacing the code", async () => {
    const { app, state } = createHarness({
      users: [{ id: "admin", email: ADMIN_EMAIL, emailVerified: true }],
    });
    expect((await issue(app, "Invitee@Example.test")).status).toBe(201);
    expect(state.events).toEqual([
      "lock:registration-invitation:invitee@example.test",
      "delete",
      "create",
    ]);
  });

  it("leaves a newer reissue intact when an older delivery fails", async () => {
    const email = "invitee@example.test";
    const newer = { ...liveInvite(email), id: "newer-invitation" };
    let harness!: ReturnType<typeof createHarness>;
    harness = createHarness({
      users: [{ id: "admin", email: ADMIN_EMAIL, emailVerified: true }],
      sendEmail: async () => {
        harness.state.invites = [newer];
        throw new Error("provider down");
      },
    });
    expect((await issue(harness.app, email)).status).toBe(502);
    expect(harness.state.invites).toEqual([newer]);
  });

  it("removes the invitation when delivery fails", async () => {
    const { app, state } = createHarness({
      users: [{ id: "admin", email: ADMIN_EMAIL, emailVerified: true }],
      sendEmail: vi.fn(async () => {
        throw new Error("provider down");
      }),
    });
    const response = await issue(app, "invitee@example.test");
    expect(response.status).toBe(502);
    expect(state.invites).toHaveLength(0);
  });

  it("lists only live invitations for admins", async () => {
    const live = liveInvite("live@example.test");
    const expired = {
      ...liveInvite("expired@example.test"),
      expiresAt: new Date(Date.now() - 1000),
    };
    const { app } = createHarness({
      users: [
        { id: "admin", email: ADMIN_EMAIL, emailVerified: true },
        { id: "member", email: "member@example.test", emailVerified: true },
      ],
      invites: [live, expired],
    });
    const refused = await app.request("/api/admin/registration-invitations", {
      headers: deleteHeaders("member-session"),
    });
    expect(refused.status).toBe(403);
    const response = await app.request("/api/admin/registration-invitations", {
      headers: { cookie: "session=admin-session" },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      invitations: [{ id: live.id, email: live.value, expiresAt: live.expiresAt.toISOString() }],
    });
  });

  it("revoking an old id leaves a newer invitation untouched", async () => {
    const old = liveInvite("invitee@example.test");
    const newer = { ...liveInvite("invitee@example.test"), id: "newer-invitation" };
    const { app, state } = createHarness({
      users: [{ id: "admin", email: ADMIN_EMAIL, emailVerified: true }],
      invites: [old, newer],
    });
    const response = await app.request(
      `/api/admin/registration-invitations/${encodeURIComponent(old.id)}`,
      { method: "DELETE", headers: deleteHeaders() },
    );
    expect(response.status).toBe(204);
    expect(state.invites).toEqual([newer]);
  });

  it("revokes an invitation by id and refuses non-admins", async () => {
    const invite = liveInvite("invitee@example.test");
    const { app, state } = createHarness({
      users: [
        { id: "admin", email: ADMIN_EMAIL, emailVerified: true },
        { id: "member", email: "member@example.test", emailVerified: true },
      ],
      invites: [invite],
    });
    const path = `/api/admin/registration-invitations/${encodeURIComponent(invite.id)}`;
    const refused = await app.request(path, {
      method: "DELETE",
      headers: deleteHeaders("member-session"),
    });
    expect(refused.status).toBe(403);
    expect(state.invites).toHaveLength(1);
    const response = await app.request(path, {
      method: "DELETE",
      headers: deleteHeaders(),
    });
    expect(response.status).toBe(204);
    expect(state.invites).toHaveLength(0);
  });
});

describe("registration invitation redemption", () => {
  const password = "correct horse battery";
  const redeem = (app: Hono, body: unknown, origin = WEB_ORIGIN) =>
    post(app, "/api/registration-invitations/redeem", body, "none", origin);

  it("rejects cross-site and non-JSON requests", async () => {
    const { app, state } = createHarness({
      invites: [liveInvite("invitee@example.test")],
    });
    const crossSite = await redeem(
      app,
      { email: "invitee@example.test", name: "New", password, code: "x" },
      "https://evil.example.test",
    );
    expect(crossSite.status).toBe(403);
    const wrongType = await app.request("/api/registration-invitations/redeem", {
      method: "POST",
      headers: { origin: WEB_ORIGIN, "content-type": "text/plain" },
      body: "{}",
    });
    expect(wrongType.status).toBe(415);
    expect(state.invites).toHaveLength(1);
  });

  it("refuses an expired, unknown, mismatched, or replayed code", async () => {
    const email = "invitee@example.test";
    const code = newRegistrationInvitationCode();
    const expired = { ...liveInvite(email, code), expiresAt: new Date(Date.now() - 1) };
    const harness = createHarness({ invites: [expired] });
    const expiredResponse = await redeem(harness.app, { email, name: "New", password, code });
    expect(expiredResponse.status).toBe(403);
    expect(await expiredResponse.json()).toMatchObject({ message: expect.any(String) });
    expect(harness.state.invites).toHaveLength(1);

    const other = createHarness({ invites: [liveInvite("other@example.test")] });
    expect(
      (await redeem(other.app, { email, name: "New", password, code: "0".repeat(40) })).status,
    ).toBe(403);
    expect(other.state.invites).toHaveLength(1);

    const success = createHarness({ invites: [liveInvite(email)] });
    const stored = success.state.invites[0]!;
    expect(
      (
        await redeem(success.app, {
          email: "someone@example.test",
          name: "New",
          password,
          code: stored.code!,
        })
      ).status,
    ).toBe(403);
    expect(success.state.invites).toHaveLength(1);

    const replay = createHarness({ invites: [liveInvite(email)] });
    const replayCode = replay.state.invites[0]!.code!;
    expect(
      (await redeem(replay.app, { email, name: "New", password, code: replayCode })).status,
    ).toBe(201);
    expect(
      (await redeem(replay.app, { email, name: "New", password, code: replayCode })).status,
    ).toBe(403);
    expect(replay.state.createdUsers).toHaveLength(1);
  });

  it("consuming one code leaves another invitation for the same address", async () => {
    const email = "invitee@example.test";
    const old = liveInvite(email);
    const newer = { ...liveInvite(email), id: "newer-invitation" };
    const { app, state } = createHarness({ invites: [old, newer] });
    const response = await redeem(app, { email, name: "New", password, code: old.code! });
    expect(response.status).toBe(201);
    expect(state.invites).toEqual([newer]);
  });

  it("refuses when registration is open or the address already has an account", async () => {
    const email = "invitee@example.test";
    const open = createHarness({
      invites: [liveInvite(email)],
      env: { signupsEnabled: "true" },
    });
    const openCode = open.state.invites[0]!.code!;
    const openResponse = await redeem(open.app, { email, name: "New", password, code: openCode });
    expect(openResponse.status).toBe(409);
    expect(open.state.invites).toHaveLength(1);

    const collision = createHarness({
      invites: [liveInvite(email)],
      users: [{ id: "existing", email, emailVerified: true }],
    });
    const collisionCode = collision.state.invites[0]!.code!;
    const collisionResponse = await redeem(collision.app, {
      email,
      name: "New",
      password,
      code: collisionCode,
    });
    expect(collisionResponse.status).toBe(409);
    expect(collision.state.invites).toHaveLength(1);
  });

  it("refuses a case-variant account collision", async () => {
    const email = "invitee@example.test";
    const { app, state } = createHarness({
      invites: [liveInvite(email)],
      users: [{ id: "existing", email: "Invitee@Example.test", emailVerified: true }],
    });
    const code = state.invites[0]!.code!;
    const response = await redeem(app, { email, name: "New", password, code });
    expect(response.status).toBe(409);
    expect(state.invites).toHaveLength(1);
  });

  it("does not reveal an allowlist refusal before the code is verified", async () => {
    const { app, state } = createHarness({
      invites: [liveInvite("blocked@example.test")],
      env: { signupAllowlist: "allowed@example.test" },
    });
    const code = state.invites[0]!.code!;
    const response = await redeem(app, {
      email: "blocked@example.test",
      name: "New",
      password,
      code,
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      message: "This invitation is not valid or has expired.",
    });
    expect(state.invites).toHaveLength(1);
  });

  it("rechecks expiry inside the consume transaction after hashing", async () => {
    const email = "invitee@example.test";
    let harness!: ReturnType<typeof createHarness>;
    harness = createHarness({
      invites: [liveInvite(email)],
      hashPassword: async () => {
        harness.state.invites[0]!.expiresAt = new Date(0);
        return "hashed";
      },
    });
    const code = harness.state.invites[0]!.code!;
    const response = await redeem(harness.app, { email, name: "New", password, code });
    expect(response.status).toBe(403);
    expect(harness.state.invites).toHaveLength(1);
  });

  it("refuses an eleventh redemption attempt from one client", async () => {
    const { app } = createHarness();
    const attempt = () =>
      redeem(app, {
        email: "nobody@example.test",
        name: "New",
        password,
        code: "0".repeat(40),
      });
    for (let count = 0; count < 10; count += 1) expect((await attempt()).status).toBe(403);
    expect((await attempt()).status).toBe(429);
  });

  it("answers every unverified proof with the same refusal", async () => {
    const generic = { message: "This invitation is not valid or has expired." };
    const live = liveInvite("live@example.test");
    const expired = { ...liveInvite("expired@example.test"), expiresAt: new Date(0) };
    const wrongEmail = liveInvite("bound@example.test");
    const allowlisted = liveInvite("blocked@example.test");
    const reserved = liveInvite(ADMIN_EMAIL);
    const messaging = liveInvite("bot@messaging.invalid");
    const cases = [
      { email: "live@example.test", invite: live, code: "0".repeat(40), env: {} },
      { email: "expired@example.test", invite: expired, code: expired.code!, env: {} },
      { email: "other@example.test", invite: wrongEmail, code: wrongEmail.code!, env: {} },
      {
        email: "blocked@example.test",
        invite: allowlisted,
        code: allowlisted.code!,
        env: { signupAllowlist: "allowed@example.test" },
      },
      { email: ADMIN_EMAIL, invite: reserved, code: reserved.code!, env: {} },
      { email: "bot@messaging.invalid", invite: messaging, code: messaging.code!, env: {} },
    ];
    for (const entry of cases) {
      const harness = createHarness({
        invites: [entry.invite],
        env: entry.env as Partial<RegistrationInvitationEnv>,
      });
      const response = await redeem(harness.app, {
        email: entry.email,
        name: "New",
        password,
        code: entry.code,
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(generic);
      expect(harness.state.invites).toHaveLength(1);
    }
  });

  it("refuses a reserved admin address even with a stored code", async () => {
    const { app, state } = createHarness({
      invites: [liveInvite(ADMIN_EMAIL)],
      users: [{ id: "admin", email: ADMIN_EMAIL, emailVerified: true }],
    });
    const code = state.invites[0]!.code!;
    const response = await redeem(app, { email: ADMIN_EMAIL, name: "Admin", password, code });
    expect(response.status).toBe(403);
    expect(state.invites).toHaveLength(1);
  });

  it("creates a verified account with no role and consumes the code once", async () => {
    const email = "invitee@example.test";
    const { app, state } = createHarness({ invites: [liveInvite(email)] });
    const code = state.invites[0]!.code!;
    const response = await redeem(app, {
      email: email.toUpperCase(),
      name: "  New Person  ",
      password,
      code: formatRegistrationInvitationCode(code).toUpperCase(),
    });
    expect(response.status).toBe(201);
    expect(state.invites).toHaveLength(0);
    expect(state.bootstrapped).toHaveLength(1);
    expect(state.createdUsers).toHaveLength(1);
    const created = state.createdUsers[0]!;
    expect(created).toMatchObject({
      name: "New Person",
      email,
      emailVerified: true,
    });
    expect(created).not.toHaveProperty("role");
    expect(created).not.toHaveProperty("isAdmin");
    const account = created.accounts as {
      create: { providerId: string; accountId: string; password: string };
    };
    expect(account.create.providerId).toBe("credential");
    expect(account.create.accountId).toBe(created.id);
    expect(account.create.password).toBe(`hashed:${password}`);
    expect(state.bootstrapped[0]).toBe(created.id);
  });
});
