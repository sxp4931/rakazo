import { z } from "zod";

/**
 * Why an account cannot change its email right now. `allowlist` depends on the requested
 * address, so it is a request problem, not a capability block.
 */
const EmailChangeBlockSchema = z.enum([
  "mail_not_configured",
  "sso_managed",
  "password_required",
  "admin_email",
]);
export type EmailChangeBlock = z.infer<typeof EmailChangeBlockSchema>;

/** The current state of the account's email change, safe to render without the pending address. */
export const EmailChangeCapabilitySchema = z.object({
  available: z.boolean(),
  reason: EmailChangeBlockSchema.nullable(),
  currentEmail: z.string(),
  requiresPassword: z.boolean(),
  /** Operator or user next step, safe to render as plain text. */
  action: z.string().nullable(),
  pendingEmailMasked: z.string().nullable(),
  pendingExpiresAt: z.string().nullable(),
});
export type EmailChangeCapability = z.infer<typeof EmailChangeCapabilitySchema>;

/**
 * Requesting a change needs the current password. The pending code is sent to the new mailbox
 * only and pasted back into Settings; there is no callback URL or emailed link.
 */
export const RequestEmailChangeInput = z
  .object({
    newEmail: z.string().trim().email().max(254),
    currentPassword: z.string().min(1).max(256),
  })
  .strict();
export type RequestEmailChangeInput = z.infer<typeof RequestEmailChangeInput>;

export const RequestEmailChangeOutput = z.object({
  status: z.literal("verification_sent"),
  pendingEmailMasked: z.string(),
  expiresAt: z.string(),
});
export type RequestEmailChangeOutput = z.infer<typeof RequestEmailChangeOutput>;

/** The code is generated server-side and is at least 20 characters, base64url-safe alphabet. */
export const ConfirmEmailChangeInput = z.object({
  token: z.string().min(20).max(512),
});
export type ConfirmEmailChangeInput = z.infer<typeof ConfirmEmailChangeInput>;

export const ConfirmEmailChangeOutput = z.object({
  email: z.string(),
  emailVerified: z.literal(true),
});
export type ConfirmEmailChangeOutput = z.infer<typeof ConfirmEmailChangeOutput>;

const EmailChangeErrorCodeSchema = z.enum([
  "MAIL_NOT_CONFIGURED",
  "REAUTHENTICATION_REQUIRED",
  "INVALID_PASSWORD",
  "EMAIL_SAME",
  "EMAIL_IN_USE",
  "EMAIL_NOT_ALLOWED",
  "ADMIN_EMAIL_BLOCKED",
  "MAIL_DELIVERY_FAILED",
  "SSO_MANAGED",
  "PASSWORD_REQUIRED",
  "TOKEN_EXPIRED",
  "TOKEN_USED",
  "TOKEN_STALE",
]);

/** Every refusal carries a renderable next step; `action` is null only for user-correctable input. */
export const EmailChangeProblemSchema = z.object({
  code: EmailChangeErrorCodeSchema,
  message: z.string(),
  action: z.string().nullable(),
});
export type EmailChangeProblem = z.infer<typeof EmailChangeProblemSchema>;
