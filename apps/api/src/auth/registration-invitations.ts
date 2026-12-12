import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { TransactionalEmailProvider } from "@rakazo/adapter-kit";
import { advisoryLock } from "@rakazo/adapters";
import type { Auth } from "@rakazo/auth";
import { checkBreachedPassword, registrationInvitationEmail } from "@rakazo/auth";
import {
  emailAllowed,
  isMessagingEmail,
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  signupPolicyFromEnv,
  signupsOpen,
} from "@rakazo/core";
import type { Db } from "@rakazo/db";
import {
  bootstrapUserSpace,
  isUniqueViolation,
  recordSecurityEvent,
  runAsSystem,
} from "@rakazo/db";
import type { Hono } from "hono";
import { z } from "zod";
import { requestClientIp } from "../http/client-ip.js";
import { parseJson, readBoundedBody } from "../http/http-body.js";
import { throttleKey } from "../http/window-counter.js";
import { isAdmin } from "./admins.js";
import type { InvitationRateLimitStore } from "./registration-invitation-rate-limit.js";
import { consumeInvitationAttempt } from "./registration-invitation-rate-limit.js";

/** Names registration invitations in the shared verification table. */
const REGISTRATION_INVITATION_PREFIX = "rakazo:registration-invite:";

const INVITATION_TTL_MS = 24 * 60 * 60 * 1000;
const BODY_LIMIT_BYTES = 4 * 1024;
const CODE_BYTES = 20;
const CODE_PATTERN = /^[a-f0-9]{40}$/;

export interface RegistrationInvitationEnv {
  webOrigin: string;
  apiUrl: string;
  authUrl: string;
  nodeEnv?: string;
  extraAuthOrigins?: string[];
  signupsEnabled: string | undefined;
  signupAllowlist: string | undefined;
  adminEmails: string[];
  /** The stable admin account, when the deployment sets one. */
  adminUserId?: string;
  breachedPasswordCheck?: boolean;
}

interface RegistrationInvitationDeps {
  prisma: Db;
  auth: Auth;
  env: RegistrationInvitationEnv;
  email?: TransactionalEmailProvider;
  readSession: (request: Request) => Promise<{ user: { id: string } } | null>;
  /** Unit-test seam; production reserves through Better Auth's shared verification adapter. */
  rateLimitStore?: InvitationRateLimitStore;
  /** Unit-test seam; production creates the normal personal Space. */
  bootstrapUserSpace?: typeof bootstrapUserSpace;
}

const adminInvitationInput = z.object({
  email: z.string().trim().toLowerCase().max(254).email(),
});

const redeemInput = z.object({
  email: z.string().trim().toLowerCase().max(254).email(),
  name: z.string().trim().min(1).max(100),
  password: z.string().min(MIN_PASSWORD_LENGTH).max(MAX_PASSWORD_LENGTH),
  code: z.string().trim().min(1).max(128),
});

export function newRegistrationInvitationCode(): string {
  // 160 bits from the platform CSPRNG; only its SHA-256 digest is stored.
  return randomBytes(CODE_BYTES).toString("hex");
}

/** Copy-paste friendly groups; the separator is not part of the proof. */
export function formatRegistrationInvitationCode(code: string): string {
  return code.replace(/(.{4})/g, "$1-").replace(/-$/, "");
}

/** Undo grouping and case from a copied code; null when it cannot be a code. */
export function normalizeRegistrationInvitationCode(code: string): string | null {
  const normalized = code.trim().toLowerCase().replace(/[\s-]/g, "");
  return CODE_PATTERN.test(normalized) ? normalized : null;
}

export function registrationInvitationId(code: string): string {
  return `${REGISTRATION_INVITATION_PREFIX}${createHash("sha256").update(code).digest("hex")}`;
}

export function registrationInvitationIdentifier(email: string): string {
  return `${REGISTRATION_INVITATION_PREFIX}${email}`;
}

function invitationPolicyRefusal(
  env: RegistrationInvitationEnv,
  email: string,
): { status: 400 | 409; message: string } | null {
  if (signupsOpen(env.signupsEnabled)) {
    return { status: 409, message: "Registration is open. Sign up normally." };
  }
  const policy = signupPolicyFromEnv(env);
  if (!emailAllowed(email, policy.allowlist)) {
    return { status: 400, message: "This email cannot be invited." };
  }
  return null;
}

async function isReservedAdminEmail(
  deps: RegistrationInvitationDeps,
  email: string,
): Promise<boolean> {
  if ((deps.env.adminEmails ?? []).some((admin) => admin.toLowerCase() === email)) return true;
  if (!deps.env.adminUserId) return false;
  const admin = await deps.prisma.user.findUnique({
    where: { id: deps.env.adminUserId },
    select: { email: true },
  });
  return admin?.email.toLowerCase() === email;
}

function emailProblem(email: string): string | null {
  if (isMessagingEmail(email)) return "This email cannot be invited.";
  return null;
}

async function readJson(c: {
  req: { raw: Request; header: (name: string) => string | undefined };
  json: (body: unknown, status: 413 | 415) => Response;
}) {
  if (c.req.header("content-type")?.split(";")[0]?.trim() !== "application/json")
    return { response: c.json({ message: "Expected JSON." }, 415) } as const;
  const body = await readBoundedBody(c.req.raw, BODY_LIMIT_BYTES);
  if (body === null) return { response: c.json({ message: "Request too large." }, 413) } as const;
  return { value: parseJson(body) } as const;
}

function hasExactWebOrigin(
  c: { req: { header: (name: string) => string | undefined } },
  env: RegistrationInvitationEnv,
): boolean {
  return c.req.header("origin") === new URL(env.webOrigin).origin;
}

function hasJsonContentType(c: { req: { header: (name: string) => string | undefined } }): boolean {
  return c.req.header("content-type")?.split(";")[0]?.trim() === "application/json";
}

function cookieOnly(c: { req: { header: (name: string) => string | undefined } }): boolean {
  return !c.req.header("authorization") && Boolean(c.req.header("cookie"));
}

async function adminSession(
  c: {
    req: { raw: Request; header: (name: string) => string | undefined };
    json: (body: unknown, status: 401 | 403) => Response;
  },
  deps: RegistrationInvitationDeps,
): Promise<{ userId: string } | Response> {
  if (!cookieOnly(c)) return c.json({ message: "Sign in with a browser session." }, 401);
  const session = await deps.readSession(c.req.raw);
  if (!session?.user.id) return c.json({ message: "Sign in first." }, 401);
  if (!(await isAdmin(deps, session.user.id))) return c.json({ message: "Admins only." }, 403);
  return { userId: session.user.id };
}

/**
 * The shared attempt store. Better Auth's verification adapter reserves rows by a deterministic
 * key, so every API instance sees one budget. A mount that cannot resolve it fails closed.
 */
async function invitationRateLimitStore(
  deps: RegistrationInvitationDeps,
): Promise<InvitationRateLimitStore> {
  const store = deps.rateLimitStore ?? (await deps.auth.$context).internalAdapter;
  if (!store)
    throw new Error("Registration invitation rate limiting requires the verification adapter.");
  return store;
}

async function issueInvitation(
  deps: RegistrationInvitationDeps,
  email: string,
  now: Date,
): Promise<{ id: string; email: string; expiresAt: Date; code: string }> {
  const code = newRegistrationInvitationCode();
  const id = registrationInvitationId(code);
  const identifier = registrationInvitationIdentifier(email);
  const expiresAt = new Date(now.getTime() + INVITATION_TTL_MS);
  await deps.prisma.$transaction(async (tx) => {
    // Serialize issuance per address. Without this, two admins issuing at once can
    // each leave a live row, and a later cleanup for one code could touch the other.
    await advisoryLock(tx, "registration-invitation", email);
    // One live invitation per address; issuing again replaces the previous code.
    await tx.verification.deleteMany({ where: { identifier } });
    await tx.verification.create({ data: { id, identifier, value: email, expiresAt } });
  });
  return { id, email, expiresAt, code };
}

export function mountRegistrationInvitationRoutes(app: Hono, deps: RegistrationInvitationDeps) {
  const createWorkspace = deps.bootstrapUserSpace ?? bootstrapUserSpace;
  for (const path of [
    "/api/admin/registration-invitations",
    "/api/admin/registration-invitations/*",
    "/api/registration-invitations/*",
  ]) {
    app.use(path, async (c, next) => {
      await next();
      c.header("cache-control", "no-store");
    });
  }

  app.get("/api/admin/registration-invitations", async (c) => {
    const admin = await adminSession(c, deps);
    if (admin instanceof Response) return admin;
    const invitations = await deps.prisma.verification.findMany({
      where: {
        identifier: { startsWith: REGISTRATION_INVITATION_PREFIX },
        expiresAt: { gt: new Date() },
      },
      orderBy: { expiresAt: "asc" },
      select: { id: true, value: true, expiresAt: true },
    });
    return c.json({
      invitations: invitations.map((invitation) => ({
        id: invitation.id,
        email: invitation.value,
        expiresAt: invitation.expiresAt.toISOString(),
      })),
    });
  });

  app.post("/api/admin/registration-invitations", async (c) => {
    if (!hasExactWebOrigin(c, deps.env)) return c.json({ message: "Forbidden." }, 403);
    if (!hasJsonContentType(c)) return c.json({ message: "Expected JSON." }, 415);
    const admin = await adminSession(c, deps);
    if (admin instanceof Response) return admin;
    const parsedBody = await readJson(c);
    if ("response" in parsedBody) return parsedBody.response;
    const parsed = adminInvitationInput.safeParse(parsedBody.value);
    if (!parsed.success) return c.json({ message: "Enter a valid email." }, 400);
    const email = parsed.data.email;
    const policyRefusal = invitationPolicyRefusal(deps.env, email);
    if (policyRefusal) return c.json({ message: policyRefusal.message }, policyRefusal.status);
    const problem = emailProblem(email);
    if (problem) return c.json({ message: problem }, 400);
    if (await isReservedAdminEmail(deps, email))
      return c.json({ message: "This email cannot be invited." }, 400);
    const existing = await deps.prisma.user.findFirst({
      where: { email: { equals: email, mode: "insensitive" } },
      select: { id: true },
    });
    if (existing) return c.json({ message: "An account already exists for this email." }, 409);
    if (!deps.email) return c.json({ message: "Email delivery is not configured." }, 503);

    const limitStore = await invitationRateLimitStore(deps);
    // Per recipient, whichever admin reissues: bounds mailbox flooding, not normal reissue.
    const limit = await consumeInvitationAttempt(limitStore, "issue", email);
    if (!limit.allowed)
      return c.json({ message: "Too many attempts. Try again later." }, 429, {
        "retry-after": String(limit.retryAfterSeconds),
      });

    const now = new Date();
    const invitation = await issueInvitation(deps, email, now);
    try {
      await deps.email.send(
        await registrationInvitationEmail(email, formatRegistrationInvitationCode(invitation.code)),
      );
    } catch {
      // Never log the provider's error: it can carry the invited address.
      // Exact code id, never the address: a reissue during delivery must survive.
      await deps.prisma.verification.deleteMany({
        where: {
          id: invitation.id,
          identifier: registrationInvitationIdentifier(email),
          value: email,
        },
      });
      return c.json({ message: "Could not send the invitation email." }, 502);
    }
    await recordSecurityEvent({
      type: "credential.created",
      userId: admin.userId,
      metadata: {
        kind: "registration_invitation",
        via: "/api/admin/registration-invitations",
      },
    });
    return c.json(
      {
        id: invitation.id,
        email: invitation.email,
        expiresAt: invitation.expiresAt.toISOString(),
      },
      201,
    );
  });

  app.delete("/api/admin/registration-invitations/:id", async (c) => {
    if (!hasExactWebOrigin(c, deps.env)) return c.json({ message: "Forbidden." }, 403);
    if (!hasJsonContentType(c)) return c.json({ message: "Expected JSON." }, 415);
    const admin = await adminSession(c, deps);
    if (admin instanceof Response) return admin;
    await deps.prisma.verification.deleteMany({
      where: {
        id: c.req.param("id"),
        identifier: { startsWith: REGISTRATION_INVITATION_PREFIX },
      },
    });
    await recordSecurityEvent({
      type: "credential.deleted",
      userId: admin.userId,
      metadata: {
        kind: "registration_invitation",
        via: "/api/admin/registration-invitations",
      },
    });
    return c.body(null, 204);
  });

  // Public redemption, deliberately outside /api/auth so Better Auth's closed
  // registration policy cannot turn an admin-issued mailbox proof into a bypass.
  app.post("/api/registration-invitations/redeem", async (c) => {
    if (c.req.header("origin") !== new URL(deps.env.webOrigin).origin)
      return c.json({ message: "Forbidden." }, 403);
    const parsedBody = await readJson(c);
    if ("response" in parsedBody) return parsedBody.response;
    const parsed = redeemInput.safeParse(parsedBody.value);
    if (!parsed.success) return c.json({ message: "Check the invitation details." }, 400);
    const { email, name, password, code } = parsed.data;
    const limitStore = await invitationRateLimitStore(deps);
    // Per client address, before any address or code lookup, so a refusal cannot be read as
    // "this address or code exists" and a burst cannot be spread over many attempts.
    const limit = await consumeInvitationAttempt(
      limitStore,
      "redeem",
      throttleKey(requestClientIp(c)),
    );
    if (!limit.allowed)
      return c.json({ message: "Too many attempts. Try again later." }, 429, {
        "retry-after": String(limit.retryAfterSeconds),
      });
    const invalid = () => c.json({ message: "This invitation is not valid or has expired." }, 403);
    // Prove the code before revealing anything about the address or signup policy:
    // an allowlist, reserved address, or closed/open state must not be an oracle.
    const normalized = normalizeRegistrationInvitationCode(code);
    if (!normalized) return invalid();
    const id = registrationInvitationId(normalized);
    const identifier = registrationInvitationIdentifier(email);
    const now = new Date();
    const invitation = await deps.prisma.verification.findUnique({
      where: { id },
      select: { identifier: true, value: true, expiresAt: true },
    });
    if (
      !invitation ||
      invitation.identifier !== identifier ||
      invitation.value !== email ||
      invitation.expiresAt.getTime() <= now.getTime()
    )
      return invalid();
    const policyRefusal = invitationPolicyRefusal(deps.env, email);
    if (policyRefusal?.status === 400) return invalid();
    if (policyRefusal) return c.json({ message: policyRefusal.message }, 409);
    const problem = emailProblem(email);
    if (problem) return invalid();
    if (await isReservedAdminEmail(deps, email)) return invalid();
    const existing = await deps.prisma.user.findFirst({
      where: { email: { equals: email, mode: "insensitive" } },
      select: { id: true },
    });
    if (existing) return c.json({ message: "An account already exists for this email." }, 409);

    const context = await deps.auth.$context;
    if (deps.env.breachedPasswordCheck && (await checkBreachedPassword(password, context.logger)))
      return c.json({ message: "Choose a different password." }, 400);
    const hash = await context.password.hash(password);

    let redeemed: { kind: "created"; userId: string } | { kind: "invalid" } | { kind: "collision" };
    try {
      redeemed = await runAsSystem("redeem a registration invitation", () =>
        deps.prisma.$transaction(
          async (tx) => {
            // Serialize with issuance and other redemptions for this address, so a
            // case-variant account cannot be created alongside this one.
            await advisoryLock(tx, "registration-invitation", email);
            // Read the clock after hashing: an invitation that expired while the
            // password was hashed must not be consumed.
            const consumedAt = new Date();
            const fresh = await tx.verification.findUnique({
              where: { id },
              select: { identifier: true, value: true, expiresAt: true },
            });
            if (
              !fresh ||
              fresh.identifier !== identifier ||
              fresh.value !== email ||
              fresh.expiresAt.getTime() <= consumedAt.getTime()
            )
              return { kind: "invalid" as const };
            const collision = await tx.user.findFirst({
              where: { email: { equals: email, mode: "insensitive" } },
              select: { id: true },
            });
            if (collision) return { kind: "collision" as const };
            const consumed = await tx.verification.deleteMany({
              where: { id, identifier, value: email, expiresAt: { gt: consumedAt } },
            });
            if (consumed.count !== 1) return { kind: "invalid" as const };
            const userId = randomUUID();
            await tx.user.create({
              data: {
                id: userId,
                name,
                email,
                emailVerified: true,
                accounts: {
                  create: {
                    id: randomUUID(),
                    accountId: userId,
                    providerId: "credential",
                    password: hash,
                  },
                },
              },
              select: { id: true },
            });
            await createWorkspace(tx, { id: userId });
            return { kind: "created" as const, userId };
          },
          { timeout: 15_000 },
        ),
      );
    } catch (error) {
      if (isUniqueViolation(error))
        return c.json({ message: "An account already exists for this email." }, 409);
      throw error;
    }
    if (redeemed.kind === "invalid") return invalid();
    if (redeemed.kind === "collision")
      return c.json({ message: "An account already exists for this email." }, 409);
    await recordSecurityEvent({
      type: "auth.sign_up",
      userId: redeemed.userId,
      metadata: { via: "/api/registration-invitations/redeem" },
    });
    return c.json({ ok: true }, 201);
  });
}
