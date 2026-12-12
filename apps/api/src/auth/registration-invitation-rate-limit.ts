import { createHash } from "node:crypto";

/**
 * Fixed-window attempts per subject, stored as expiring slots in Better Auth's verification
 * table. A reservation is a first-writer-wins insert (Better Auth derives the row id from the
 * identifier), so the budget is shared by every API instance and safe under concurrency.
 */
const INVITATION_RATE_LIMIT = {
  /** Invitation emails one recipient may receive, however many admins reissue them. */
  issue: { attempts: 5, windowMs: 10 * 60_000 },
  /** Redemption attempts one client address may make; codes are 160-bit, this bounds the noise. */
  redeem: { attempts: 10, windowMs: 10 * 60_000 },
} as const;

type InvitationRateLimitPurpose = keyof typeof INVITATION_RATE_LIMIT;

/** The narrow slice of Better Auth's verification adapter this limiter reserves through. */
export interface InvitationRateLimitStore {
  findVerificationValue(identifier: string): Promise<{ expiresAt: Date } | null>;
  reserveVerificationValue(data: {
    identifier: string;
    value: string;
    expiresAt: Date;
  }): Promise<boolean>;
  deleteVerificationByIdentifier(identifier: string): Promise<void>;
}

interface InvitationRateLimitDecision {
  allowed: boolean;
  retryAfterSeconds: number;
}

/**
 * Keys carry only a SHA-256 digest of the purpose and subject: an address or client address
 * never reaches storage, logs, or an error message in readable form.
 */
function invitationRateLimitKey(purpose: InvitationRateLimitPurpose, subject: string): string {
  const digest = createHash("sha256")
    .update(`registration-invitation:${purpose}:${subject}`)
    .digest("hex");
  return `rakazo:registration-invite-limit:${purpose}:${digest}`;
}

/**
 * Reserves one attempt for `subject` when the window has room. Slots are visited in order, and
 * a slot whose row has expired is removed before it is re-reserved, so a quiet window recovers
 * without a sweeper. The caller treats the attempt as consumed even when the later work fails,
 * which is what bounds retries and reissues.
 */
export async function consumeInvitationAttempt(
  store: InvitationRateLimitStore,
  purpose: InvitationRateLimitPurpose,
  subject: string,
  now: number = Date.now(),
): Promise<InvitationRateLimitDecision> {
  const { attempts, windowMs } = INVITATION_RATE_LIMIT[purpose];
  const retryAfterSeconds = Math.ceil(windowMs / 1000);
  const base = invitationRateLimitKey(purpose, subject);
  for (const slot of Array.from({ length: attempts }, (_value, index) => index)) {
    const identifier = `${base}:${slot}`;
    const held = await store.findVerificationValue(identifier);
    if (held && held.expiresAt.getTime() <= now) {
      await store.deleteVerificationByIdentifier(identifier);
    }
    const reserved = await store.reserveVerificationValue({
      identifier,
      // A marker only; the identifier already carries the hashed subject.
      value: "1",
      expiresAt: new Date(now + windowMs),
    });
    if (reserved) return { allowed: true, retryAfterSeconds };
  }
  return { allowed: false, retryAfterSeconds };
}
