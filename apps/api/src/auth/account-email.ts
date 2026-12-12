import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { TransactionalEmailProvider } from "@rakazo/adapter-kit";
import { emailChangeCodeEmail, emailChangeNoticeEmail, emailLocale } from "@rakazo/auth";
import type {
  EmailChangeBlock,
  EmailChangeCapability,
  EmailChangeProblem,
} from "@rakazo/contracts";
import {
  ConfirmEmailChangeInput,
  EmailChangeProblemSchema,
  RequestEmailChangeInput,
} from "@rakazo/contracts";
import { emailAllowed, isMessagingEmail, parseAllowlist } from "@rakazo/core";
import type { Db } from "@rakazo/db";
import { recordSecurityEvent, runAsSystem } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type { Context, Hono } from "hono";
import type { AppEnv } from "../env.js";
import type { DeviceStore } from "./user-devices.js";
import { revokeUserDevices } from "./user-devices.js";

const CHANGE_TTL_MS = 15 * 60_000;
const USED_MARKER_TTL_MS = 7 * 24 * 60 * 60_000;
const PASSWORD_FAILURES = 5;
const PASSWORD_LOCKOUT_MS = 15 * 60_000;
const SEND_LIMIT = 5;
const SEND_WINDOW_MS = 10 * 60_000;

const SESSION_COOKIE = /(?:^|;\s*)(?:__Secure-)?better-auth\.session_token=/;
const changeRowId = (userId: string) => `account-email-change-${userId}`;
const usedRowId = (userId: string) => `account-email-change-used-${userId}`;
const passwordAttemptKey = (userId: string, slot: number) =>
  `email-change-attempt-${userId}-${slot}`;
const sendSlotKey = (userId: string, slot: number) => `email-change-send-${userId}-${slot}`;

type Verification = { value: string; expiresAt: Date };

type EmailAdapter = {
  findCredentialAccount(
    userId: string,
  ): Promise<{ id: string; password?: string | null; updatedAt: Date } | null>;
  findVerificationValue(identifier: string): Promise<Verification | null>;
  consumeVerificationValue(identifier: string): Promise<Verification | null>;
  reserveVerificationValue(data: Verification & { identifier: string }): Promise<boolean>;
  deleteVerificationByIdentifier(identifier: string): Promise<void>;
};

type SessionSummary = {
  user: { id: string; email: string };
  session: { id: string };
};

type ReadSession = (request: Request, disableRefresh?: boolean) => Promise<SessionSummary | null>;

type PendingToken = {
  tokenHash: string;
  oldEmail: string;
  newEmail: string;
  sessionId: string;
  credentialId: string;
  credentialUpdatedAt: string;
  passwordFingerprint: string;
  userUpdatedAt: string;
};

type RefusalStatus = 400 | 401 | 403 | 409 | 429 | 502 | 503;

class Refusal extends Error {
  constructor(
    readonly problem: EmailChangeProblem,
    readonly status: RefusalStatus,
  ) {
    super(problem.message);
  }
}

const hash = (value: string) => createHash("sha256").update(value).digest("hex");

function sameHash(stored: string, candidate: string) {
  const left = Buffer.from(stored, "hex");
  const right = Buffer.from(candidate, "hex");
  return left.length === right.length && timingSafeEqual(left, right);
}

export function maskEmail(email: string): string {
  const [local = "", domain = ""] = email.split("@");
  if (!domain) return "***";
  const shown = local.length > 1 ? `${local[0]}***` : "*";
  return `${shown}@${domain}`;
}

/** Which current-state block wins, most fundamental first. */
export function emailChangeBlockReason(state: {
  mailConfigured: boolean;
  ssoManaged: boolean;
  adminEmail: boolean;
  hasPassword: boolean;
}): EmailChangeBlock | null {
  if (!state.mailConfigured) return "mail_not_configured";
  if (state.ssoManaged) return "sso_managed";
  if (state.adminEmail) return "admin_email";
  if (!state.hasPassword) return "password_required";
  return null;
}

export function blockAction(reason: EmailChangeBlock, userId: string): string {
  switch (reason) {
    case "mail_not_configured":
      return "Ask the operator to configure SMTP. Until then the address can't be verified or changed. Keep using the current address.";
    case "sso_managed":
      return "Change the address at your identity provider, or ask the operator to unlink the managed identity first.";
    case "admin_email":
      return `Set \`RAKAZO_ADMIN_USER_ID=${userId}\` and restart the service, then retry. This keeps admin rights through the change.`;
    case "password_required":
      return "Set a password through the supported auth flow, then retry. Email codes and single sign-on can't authorize this change.";
  }
}

function problem(
  c: Context,
  status: RefusalStatus,
  code: EmailChangeProblem["code"],
  message: string,
  action: string | null,
) {
  const body = EmailChangeProblemSchema.parse({ code, message, action });
  return c.json(body, status);
}

function refusalResponse(c: Context, refusal: Refusal) {
  return problem(
    c,
    refusal.status,
    refusal.problem.code,
    refusal.problem.message,
    refusal.problem.action,
  );
}

/** Browser writes must come from this app's exact web origin and carry JSON, never a form. */
function trustedWrite(c: Context, env: AppEnv): Response | null {
  const origin = c.req.header("origin");
  if (!origin) return c.body(null, 403);
  let webOrigin: string;
  try {
    webOrigin = new URL(env.webOrigin).origin;
  } catch {
    return c.body(null, 403);
  }
  // No custom app scheme or extra auth redirect origin: Settings is a same-origin web surface.
  if (origin !== webOrigin) return c.body(null, 403);
  const type = c.req.header("content-type")?.toLowerCase() ?? "";
  if (!type.startsWith("application/json")) return c.body(null, 403);
  return null;
}

/** A browser Settings request: no bearer token, and a session cookie. */
export function isCookieSessionRequest(headers: Headers): boolean {
  return !headers.get("authorization") && SESSION_COOKIE.test(headers.get("cookie") ?? "");
}

async function cookieSession(c: Context, readSession: ReadSession): Promise<SessionSummary | null> {
  if (!isCookieSessionRequest(c.req.raw.headers)) return null;
  // No renewal on this route: confirm must be able to expire the cookie without the renewal
  // middleware appending a fresh session cookie afterwards.
  return readSession(c.req.raw, true);
}

async function jsonBody(c: Context): Promise<unknown | undefined> {
  try {
    return await c.req.json();
  } catch {
    return undefined;
  }
}

async function reserveSlot(
  adapter: EmailAdapter,
  userId: string,
  key: (userId: string, slot: number) => string,
  slots: number,
  ttlMs: number,
): Promise<boolean> {
  for (let slot = 0; slot < slots; slot += 1) {
    const identifier = key(userId, slot);
    const held = await adapter.findVerificationValue(identifier);
    if (held && held.expiresAt.getTime() <= Date.now())
      await adapter.consumeVerificationValue(identifier);
    if (
      await adapter.reserveVerificationValue({
        identifier,
        value: userId,
        expiresAt: new Date(Date.now() + ttlMs),
      })
    )
      return true;
  }
  return false;
}

async function clearSlots(
  adapter: EmailAdapter,
  userId: string,
  key: (userId: string, slot: number) => string,
  slots: number,
) {
  for (let slot = 0; slot < slots; slot += 1)
    await adapter.deleteVerificationByIdentifier(key(userId, slot));
}

function parsePending(value: string): PendingToken | null {
  try {
    const parsed = JSON.parse(value) as Partial<PendingToken>;
    return typeof parsed.tokenHash === "string" &&
      typeof parsed.oldEmail === "string" &&
      typeof parsed.newEmail === "string" &&
      typeof parsed.sessionId === "string" &&
      typeof parsed.credentialId === "string" &&
      typeof parsed.credentialUpdatedAt === "string" &&
      typeof parsed.passwordFingerprint === "string" &&
      typeof parsed.userUpdatedAt === "string"
      ? (parsed as PendingToken)
      : null;
  } catch {
    return null;
  }
}

async function accountsFor(db: Pick<Db, "account">, userId: string) {
  return db.account.findMany({
    where: { userId },
    select: { providerId: true, password: true },
  });
}

function isSsoManagedRow(row: { providerId: string }) {
  return row.providerId !== "credential";
}

/** The legacy email list blocks a change unless the stable admin id names this account. */
export function isEmailKeyedAdminBlocked(
  env: Pick<AppEnv, "adminEmails" | "adminUserId">,
  user: { id: string; email: string },
): boolean {
  const admins = env.adminEmails ?? [];
  if (!admins.includes(user.email.toLowerCase())) return false;
  return env.adminUserId !== user.id;
}

/** A unique-email race at commit is the same answer as a collision found before the lock. */
export function isEmailCollision(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === "object" &&
      "code" in error &&
      (error as { code?: unknown }).code === "P2002",
  );
}

function expireSessionCookies(c: Context) {
  const names = [
    "better-auth.session_token",
    "__Secure-better-auth.session_token",
    "better-auth.session_data",
    "__Secure-better-auth.session_data",
    "better-auth.dont_remember",
    "__Secure-better-auth.dont_remember",
  ];
  for (const name of names) {
    c.header(
      "set-cookie",
      `${name}=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/; HttpOnly; SameSite=Lax${name.startsWith("__Secure-") ? "; Secure" : ""}`,
      { append: true },
    );
  }
}

async function policyRefusal(
  db: Pick<Db, "user" | "accessGrant" | "invitation" | "account" | "scimUser">,
  env: Pick<AppEnv, "adminEmails" | "adminUserId" | "signupAllowlist">,
  user: { id: string; email: string },
  newEmail: string,
  options: { pendingArtifacts: boolean },
): Promise<Refusal | null> {
  const oldEmail = user.email.toLowerCase();
  // Directory and linked-identity accounts are rechecked here so a provisioning change made
  // after the request also blocks the commit.
  const [accounts, scimManaged] = await Promise.all([
    db.account.findMany({
      where: { userId: user.id },
      select: { providerId: true },
    }),
    db.scimUser.findFirst({ where: { userId: user.id }, select: { id: true } }),
  ]);
  if (accounts.some(isSsoManagedRow) || scimManaged)
    return new Refusal(
      {
        code: "SSO_MANAGED",
        message: "This account is managed by an identity provider or directory.",
        action:
          "Change the address at your identity provider, or ask the operator to unlink it first.",
      },
      403,
    );
  if (newEmail === oldEmail)
    return new Refusal(
      { code: "EMAIL_SAME", message: "That is already your email address.", action: null },
      400,
    );
  if (isMessagingEmail(newEmail))
    return new Refusal(
      {
        code: "EMAIL_NOT_ALLOWED",
        message: "That address cannot receive mail.",
        action: "Use a personal address that can receive email.",
      },
      400,
    );
  const collision = await db.user.findFirst({
    where: { email: { equals: newEmail, mode: "insensitive" }, NOT: { id: user.id } },
    select: { id: true },
  });
  if (collision)
    return new Refusal(
      {
        code: "EMAIL_IN_USE",
        message: "That email address is already in use on this server.",
        action: "Use a different address.",
      },
      400,
    );
  if (isEmailKeyedAdminBlocked(env, user))
    return new Refusal(
      {
        code: "ADMIN_EMAIL_BLOCKED",
        message: "This account's current address grants server access, so it cannot change yet.",
        action: `Set \`RAKAZO_ADMIN_USER_ID=${user.id}\` and restart the service, then retry. This keeps admin rights through the change.`,
      },
      403,
    );
  if (!env.adminUserId && (env.adminEmails ?? []).includes(newEmail))
    return new Refusal(
      {
        code: "ADMIN_EMAIL_BLOCKED",
        message: "That address is reserved for the server administrator.",
        action:
          "Set `RAKAZO_ADMIN_USER_ID` before changing email; do not add this address to the admin list for the change.",
      },
      403,
    );
  if (!emailAllowed(newEmail, parseAllowlist(env.signupAllowlist)))
    return new Refusal(
      {
        code: "EMAIL_NOT_ALLOWED",
        message: "This server only accepts addresses from its sign-up allowlist.",
        action: `Ask the operator to add \`${newEmail}\` or \`@${newEmail.split("@")[1] ?? ""}\` to \`SIGNUP_ALLOWLIST\` and restart, then retry.`,
      },
      400,
    );
  if (options.pendingArtifacts) {
    const [grant, invitation] = await Promise.all([
      db.accessGrant.findFirst({
        where: { email: oldEmail, appliedAt: null, revokedAt: null },
        select: { id: true },
      }),
      db.invitation.findFirst({
        where: { email: oldEmail, status: "pending", expiresAt: { gt: new Date() } },
        select: { id: true },
      }),
    ]);
    if (grant || invitation)
      return new Refusal(
        {
          code: "EMAIL_NOT_ALLOWED",
          message:
            "This address still has a pending access grant or organization invitation that was issued to it.",
          action: `Ask the operator to reissue or revoke the pending item for \`${user.email}\`, then retry.`,
        },
        409,
      );
  }
  return null;
}

async function capabilityFor(
  db: Pick<Db, "user" | "account" | "scimUser" | "verification">,
  env: Pick<AppEnv, "adminEmails" | "adminUserId">,
  email: TransactionalEmailProvider | undefined,
  userId: string,
): Promise<EmailChangeCapability | null> {
  const user = await db.user.findUnique({
    where: { id: userId },
    select: { id: true, email: true },
  });
  if (!user) return null;
  const [accounts, managed, pending] = await Promise.all([
    accountsFor(db, userId),
    db.scimUser.findFirst({ where: { userId }, select: { id: true } }),
    db.verification.findUnique({ where: { id: changeRowId(userId) } }),
  ]);
  const hasPassword = accounts.some((row) => row.providerId === "credential" && row.password);
  const ssoManaged = accounts.some(isSsoManagedRow) || Boolean(managed);
  const reason = emailChangeBlockReason({
    mailConfigured: Boolean(email),
    ssoManaged,
    adminEmail: isEmailKeyedAdminBlocked(env, user),
    hasPassword,
  });
  const stored =
    pending && pending.expiresAt.getTime() > Date.now() ? parsePending(pending.value) : null;
  return {
    available: reason === null,
    reason,
    currentEmail: user.email,
    requiresPassword: hasPassword,
    action: reason ? blockAction(reason, user.id) : null,
    pendingEmailMasked: stored ? maskEmail(stored.newEmail) : null,
    pendingExpiresAt: stored && pending ? pending.expiresAt.toISOString() : null,
  };
}

async function requestChange(
  c: Context,
  deps: {
    env: AppEnv;
    adapter: EmailAdapter;
    prisma: Db;
    email: TransactionalEmailProvider;
    session: SessionSummary;
    password: { verify(input: { hash: string; password: string }): Promise<boolean> };
    onEmailError?: (error: unknown) => void;
  },
): Promise<Response> {
  const body = await jsonBody(c);
  const parsed = RequestEmailChangeInput.safeParse(body);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path[0];
    if (field === "currentPassword")
      return problem(c, 400, "INVALID_PASSWORD", "Enter your current password.", null);
    return problem(
      c,
      400,
      "EMAIL_NOT_ALLOWED",
      "Enter a valid email address.",
      "Use an address you can receive mail at.",
    );
  }

  return runAsSystem("request an account email change", async () => {
    const { newEmail, currentPassword } = parsed.data;
    const normalized = newEmail.trim().toLowerCase();
    const user = await deps.prisma.user.findUnique({
      where: { id: deps.session.user.id },
      select: { id: true, email: true, locale: true, updatedAt: true },
    });
    if (!user || user.email !== deps.session.user.email)
      throw new Refusal(
        {
          code: "REAUTHENTICATION_REQUIRED",
          message: "Your session is no longer current. Sign in again.",
          action: "Sign in again, then retry.",
        },
        401,
      );

    const accounts = await accountsFor(deps.prisma, user.id);
    if (accounts.some(isSsoManagedRow))
      throw new Refusal(
        {
          code: "SSO_MANAGED",
          message: "This account is managed by an identity provider or directory.",
          action:
            "Change the address at your identity provider, or ask the operator to unlink it first.",
        },
        403,
      );

    const credential = await deps.adapter.findCredentialAccount(user.id);
    if (!credential?.password)
      throw new Refusal(
        {
          code: "PASSWORD_REQUIRED",
          message: "A password is required to change your email.",
          action:
            "Set a password through the supported auth flow, then retry. Email codes and single sign-on can't authorize this change.",
        },
        403,
      );

    if (
      !(await reserveSlot(
        deps.adapter,
        user.id,
        passwordAttemptKey,
        PASSWORD_FAILURES,
        PASSWORD_LOCKOUT_MS,
      ))
    )
      throw new Refusal(
        {
          code: "REAUTHENTICATION_REQUIRED",
          message: "Too many attempts. Try again later.",
          action: "Wait fifteen minutes, then retry.",
        },
        429,
      );
    if (!(await deps.password.verify({ hash: credential.password, password: currentPassword })))
      throw new Refusal(
        { code: "INVALID_PASSWORD", message: "That password is not correct.", action: null },
        400,
      );
    await clearSlots(deps.adapter, user.id, passwordAttemptKey, PASSWORD_FAILURES);

    const refusal = await policyRefusal(deps.prisma, deps.env, user, normalized, {
      pendingArtifacts: true,
    });
    if (refusal) throw refusal;

    if (!(await reserveSlot(deps.adapter, user.id, sendSlotKey, SEND_LIMIT, SEND_WINDOW_MS)))
      throw new Refusal(
        {
          code: "REAUTHENTICATION_REQUIRED",
          message: "Too many email change requests. Try again later.",
          action: "Wait ten minutes, then retry.",
        },
        429,
      );

    const token = randomBytes(32).toString("base64url");
    const pending: PendingToken = {
      tokenHash: hash(token),
      oldEmail: user.email.toLowerCase(),
      newEmail: normalized,
      sessionId: deps.session.session.id,
      credentialId: credential.id,
      credentialUpdatedAt: credential.updatedAt.toISOString(),
      passwordFingerprint: hash(credential.password),
      userUpdatedAt: user.updatedAt.toISOString(),
    };
    const expiresAt = new Date(Date.now() + CHANGE_TTL_MS);
    await deps.prisma.verification.upsert({
      where: { id: changeRowId(user.id) },
      create: {
        id: changeRowId(user.id),
        identifier: changeRowId(user.id),
        value: JSON.stringify(pending),
        expiresAt,
      },
      update: { value: JSON.stringify(pending), expiresAt },
    });
    await deps.prisma.verification.deleteMany({ where: { id: usedRowId(user.id) } });

    const locale = emailLocale(user.locale, c.req.raw.headers);
    try {
      const proof = await emailChangeCodeEmail(token, locale);
      await deps.email.send({ ...proof, to: normalized });
    } catch (error) {
      await deps.prisma.verification.deleteMany({ where: { id: changeRowId(user.id) } });
      deps.onEmailError?.(error);
      throw new Refusal(
        {
          code: "MAIL_DELIVERY_FAILED",
          message: "The verification email could not be delivered, so nothing changed.",
          action: "Check the new address and try again.",
        },
        502,
      );
    }

    // The old mailbox gets a warning, never an authorization step. Its failure cannot block.
    try {
      const notice = await emailChangeNoticeEmail(maskEmail(normalized), locale);
      await deps.email.send({ ...notice, to: user.email });
    } catch (error) {
      deps.onEmailError?.(error);
    }

    await recordSecurityEvent({
      type: "auth.email.change_requested",
      userId: user.id,
      metadata: { state: "verification_sent" },
    });
    return c.json({
      status: "verification_sent" as const,
      pendingEmailMasked: maskEmail(normalized),
      expiresAt: expiresAt.toISOString(),
    });
  });
}

function transactionRefusal(error: unknown): Refusal {
  if (error instanceof Refusal) return error;
  throw error;
}

async function confirmChange(deps: {
  env: AppEnv;
  prisma: Db;
  session: SessionSummary;
  token: string;
}): Promise<{ email: string }> {
  const tokenHash = hash(deps.token);
  return runAsSystem("confirm an account email change", () =>
    deps.prisma.$transaction(async (tx) => {
      await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "verification" WHERE "id" = ${changeRowId(deps.session.user.id)} FOR UPDATE`;
      const row = await tx.verification.findUnique({
        where: { id: changeRowId(deps.session.user.id) },
      });
      if (!row) {
        const used = await tx.verification.findUnique({
          where: { id: usedRowId(deps.session.user.id) },
        });
        throw new Refusal(
          {
            code: used && sameHash(used.value, tokenHash) ? "TOKEN_USED" : "TOKEN_STALE",
            message:
              used && sameHash(used.value, tokenHash)
                ? "That code was already used."
                : "That code is no longer valid. Start again from Settings.",
            action: "Start again from Settings.",
          },
          400,
        );
      }
      if (row.expiresAt.getTime() <= Date.now()) {
        await tx.verification.deleteMany({ where: { id: row.id } });
        throw new Refusal(
          {
            code: "TOKEN_EXPIRED",
            message: "That code has expired.",
            action: "Start again from Settings.",
          },
          400,
        );
      }
      const pending = parsePending(row.value);
      if (!pending || !sameHash(pending.tokenHash, tokenHash)) {
        await tx.verification.deleteMany({ where: { id: row.id } });
        throw new Refusal(
          {
            code: "TOKEN_STALE",
            message: "That code is no longer valid. Start again from Settings.",
            action: "Start again from Settings.",
          },
          400,
        );
      }

      const locked = await tx.$queryRaw<
        Array<{ id: string; email: string; updatedAt: Date }>
      >`SELECT "id", "email", "updatedAt" FROM "user" WHERE "id" = ${deps.session.user.id} FOR UPDATE`;
      const user = locked[0];
      if (
        !user ||
        user.email.toLowerCase() !== pending.oldEmail ||
        user.updatedAt.toISOString() !== pending.userUpdatedAt
      )
        throw new Refusal(
          {
            code: "TOKEN_STALE",
            message: "Your account changed after this code was requested. Start again.",
            action: "Start again from Settings.",
          },
          400,
        );

      // Password changes update this row; locking it makes the recheck below authoritative.
      const credentialRows = await tx.$queryRaw<
        Array<{ id: string; password: string | null; updatedAt: Date }>
      >`
        SELECT "id", "password", "updatedAt" FROM "account"
        WHERE "userId" = ${user.id} AND "providerId" = 'credential'
        ORDER BY "id" LIMIT 1 FOR UPDATE`;
      const credential = credentialRows[0];
      if (
        !credential?.password ||
        credential.id !== pending.credentialId ||
        credential.updatedAt.toISOString() !== pending.credentialUpdatedAt ||
        !sameHash(pending.passwordFingerprint, hash(credential.password))
      )
        throw new Refusal(
          {
            code: "TOKEN_STALE",
            message: "Your password changed after this code was requested. Start again.",
            action: "Start again from Settings.",
          },
          400,
        );

      // Lock both the confirming and initiating sessions in id order, the same order a session
      // revoke takes, so two requests cannot deadlock each other. A concurrent sign-out or
      // revocation now makes this change stale instead of racing the commit.
      const sessionIds = [...new Set([deps.session.session.id, pending.sessionId])].sort();
      const lockedSessions: Array<{ id: string; userId: string; expiresAt: Date }> = [];
      for (const id of sessionIds) {
        const rows = await tx.$queryRaw<
          Array<{ id: string; userId: string; expiresAt: Date }>
        >`SELECT "id", "userId", "expiresAt" FROM "session" WHERE "id" = ${id} FOR UPDATE`;
        if (rows[0]) lockedSessions.push(rows[0]);
      }
      const confirming = lockedSessions.find((row) => row.id === deps.session.session.id);
      const initiating = lockedSessions.find((row) => row.id === pending.sessionId);
      if (
        !confirming ||
        !initiating ||
        confirming.id !== pending.sessionId ||
        confirming.userId !== user.id ||
        initiating.userId !== user.id ||
        confirming.expiresAt.getTime() <= Date.now() ||
        initiating.expiresAt.getTime() <= Date.now()
      )
        throw new Refusal(
          {
            code: "TOKEN_STALE",
            message:
              "This change was requested from another sign-in. Confirm it from the session that requested it.",
            action:
              "Return to the session that requested the change, or start again from Settings.",
          },
          400,
        );

      // Policy is re-read only after every row the change depends on is locked.
      const refusal = await policyRefusal(tx, deps.env, user, pending.newEmail, {
        pendingArtifacts: true,
      });
      if (refusal) throw refusal;

      try {
        await tx.user.update({
          where: { id: user.id },
          data: { email: pending.newEmail, emailVerified: true },
        });
      } catch (error) {
        if (isEmailCollision(error))
          throw new Refusal(
            {
              code: "EMAIL_IN_USE",
              message: "That email address was just claimed by another account.",
              action: "Use a different address.",
            },
            400,
          );
        throw error;
      }
      await tx.verification.deleteMany({ where: { id: row.id } });
      await tx.verification.upsert({
        where: { id: usedRowId(user.id) },
        create: {
          id: usedRowId(user.id),
          identifier: usedRowId(user.id),
          value: tokenHash,
          expiresAt: new Date(Date.now() + USED_MARKER_TTL_MS),
        },
        update: { value: tokenHash, expiresAt: new Date(Date.now() + USED_MARKER_TTL_MS) },
      });
      // Every proof bound to the old identity or this account's sessions ends here.
      await tx.verification.deleteMany({ where: { value: user.id } });
      await tx.verification.deleteMany({
        where: {
          identifier: {
            in: [`sign-in-otp-${pending.oldEmail}`, `email-verification-otp-${pending.oldEmail}`],
          },
        },
      });

      // End every session credential and cache that could act on the old identity. API keys and
      // passkeys are attached to the stable user id and deliberately stay.
      const affected = await tx.session.findMany({
        where: { userId: user.id },
        select: { id: true },
      });
      const affectedIds = affected.map(({ id }) => id).sort();
      if (affectedIds.length > 0) {
        await tx.pageApp.deleteMany({ where: { sessionId: { in: affectedIds } } });
        await tx.pushRegistration.deleteMany({
          where: { userId: user.id, sessionId: { in: affectedIds } },
        });
        await tx.callPushDevice.deleteMany({
          where: { userId: user.id, sessionId: { in: affectedIds } },
        });
        await tx.workActivityStartToken.deleteMany({
          where: { userId: user.id, sessionId: { in: affectedIds } },
        });
        for (const sessionId of affectedIds)
          await tx.workActivityToken.updateMany({
            where: { userId: user.id, sessionId },
            data: { sessionId: `ended:${sessionId}` },
          });
      }
      const revokedAt = new Date();
      await tx.oauthAccessToken.updateMany({
        where: { userId: user.id, revoked: null },
        data: { revoked: revokedAt },
      });
      await tx.oauthRefreshToken.updateMany({
        where: { userId: user.id, revoked: null },
        data: { revoked: revokedAt },
      });
      // One stable user id keeps bots, chats, passkeys and API keys in place.
      await tx.session.deleteMany({ where: { userId: user.id } });
      return { email: pending.newEmail };
    }),
  );
}

async function cancelChange(
  c: Context,
  deps: { prisma: Db; session: SessionSummary; adapter: EmailAdapter },
): Promise<Response> {
  return runAsSystem("cancel an account email change", async () => {
    await deps.prisma.verification.deleteMany({
      where: { id: changeRowId(deps.session.user.id) },
    });
    await deps.adapter.deleteVerificationByIdentifier(changeRowId(deps.session.user.id));
    await recordSecurityEvent({
      type: "auth.email.change_cancelled",
      userId: deps.session.user.id,
      metadata: { state: "cancelled" },
    });
    return c.body(null, 204);
  });
}

export function mountAccountEmailRoutes(
  app: Hono,
  deps: {
    env: AppEnv;
    auth: {
      $context: Promise<{
        internalAdapter: EmailAdapter;
        password: { verify(input: { hash: string; password: string }): Promise<boolean> };
      }>;
    };
    prisma: Db;
    email: TransactionalEmailProvider | undefined;
    readSession: ReadSession;
    deviceSessions: DeviceStore;
    onEmailError?: (error: unknown) => void;
  },
) {
  const adapter = async () => (await deps.auth.$context).internalAdapter;

  app.use("/api/account-email/*", async (c, next) => {
    await next();
    c.header("cache-control", "no-store");
  });

  app.get("/api/account-email", async (c) => {
    const session = await cookieSession(c, deps.readSession);
    if (!session)
      return problem(
        c,
        401,
        "REAUTHENTICATION_REQUIRED",
        "Sign in to change your email.",
        "Sign in again, then retry.",
      );
    const capability = await capabilityFor(deps.prisma, deps.env, deps.email, session.user.id);
    if (!capability)
      return problem(
        c,
        401,
        "REAUTHENTICATION_REQUIRED",
        "This account is no longer available.",
        "Sign in again.",
      );
    return c.json(capability);
  });

  app.post("/api/account-email/request", async (c) => {
    const blocked = trustedWrite(c, deps.env);
    if (blocked) return blocked;
    if (!deps.email)
      return problem(
        c,
        503,
        "MAIL_NOT_CONFIGURED",
        "Email delivery is not set up on this server, so the address cannot be verified.",
        "Ask the operator to configure SMTP. Until then the address can't be verified or changed. Keep using the current address.",
      );
    const session = await cookieSession(c, deps.readSession);
    if (!session)
      return problem(
        c,
        401,
        "REAUTHENTICATION_REQUIRED",
        "Sign in to change your email.",
        "Sign in again, then retry.",
      );
    try {
      const context = await deps.auth.$context;
      return await requestChange(c, {
        env: deps.env,
        adapter: context.internalAdapter,
        prisma: deps.prisma,
        email: deps.email,
        session,
        password: context.password,
        onEmailError: deps.onEmailError,
      });
    } catch (error) {
      return refusalResponse(c, transactionRefusal(error));
    }
  });

  app.post("/api/account-email/confirm", async (c) => {
    const blocked = trustedWrite(c, deps.env);
    if (blocked) return blocked;
    const session = await cookieSession(c, deps.readSession);
    if (!session)
      return problem(
        c,
        401,
        "REAUTHENTICATION_REQUIRED",
        "Sign in to confirm your email change.",
        "Sign in again, then retry.",
      );
    const parsed = ConfirmEmailChangeInput.safeParse(await jsonBody(c));
    if (!parsed.success)
      return problem(
        c,
        400,
        "TOKEN_STALE",
        "That code is not valid. Start again from Settings.",
        "Start again from Settings.",
      );
    try {
      const result = await confirmChange({
        env: deps.env,
        prisma: deps.prisma,
        session,
        token: parsed.data.token,
      });
      // The sessions are gone in the transaction; disconnect paired computers and their hub
      // connections with the same cleanup a sign-out-everywhere uses.
      await bestEffort(
        "revoke paired devices after an account email change",
        revokeUserDevices(deps.deviceSessions, session.user.id),
      );
      await recordSecurityEvent({
        type: "auth.email.changed",
        userId: session.user.id,
        metadata: { method: "code" },
      });
      expireSessionCookies(c);
      return c.json({ email: result.email, emailVerified: true as const });
    } catch (error) {
      return refusalResponse(c, transactionRefusal(error));
    }
  });

  app.post("/api/account-email/cancel", async (c) => {
    const blocked = trustedWrite(c, deps.env);
    if (blocked) return blocked;
    const session = await cookieSession(c, deps.readSession);
    if (!session)
      return problem(
        c,
        401,
        "REAUTHENTICATION_REQUIRED",
        "Sign in to cancel the pending change.",
        "Sign in again, then retry.",
      );
    try {
      return await cancelChange(c, {
        prisma: deps.prisma,
        session,
        adapter: await adapter(),
      });
    } catch (error) {
      return refusalResponse(c, transactionRefusal(error));
    }
  });
}
