import { t } from "@lingui/core/macro";
import { readBoundedJsonResponse } from "@rakazo/core";

type RegistrationInvitation = {
  id: string;
  email: string;
  expiresAt: string;
};

type RedeemRegistrationInvitationInput = {
  email: string;
  name: string;
  password: string;
  code: string;
};

type RegistrationInvitationList = {
  invitations: RegistrationInvitation[];
};

const TIMEOUT_MS = 8_000;
const MAX_RESPONSE_BYTES = 64 * 1024;

/** The server's own reason when it sends one, and otherwise the action's plain fallback. */
async function refusal(response: Response, fallback: string): Promise<Error> {
  let body: unknown;
  try {
    body = await readBoundedJsonResponse<unknown>(response, MAX_RESPONSE_BYTES);
  } catch {
    // A gateway may answer with HTML or an empty body; the fallback covers it.
  }
  const message =
    body && typeof body === "object" && "message" in body && typeof body.message === "string"
      ? body.message.trim()
      : "";
  return new Error(message || fallback);
}

export async function listRegistrationInvitations(): Promise<RegistrationInvitation[]> {
  const response = await fetch("/api/admin/registration-invitations", {
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw await refusal(response, t`Could not load invitations`);
  const body = await readBoundedJsonResponse<RegistrationInvitationList>(
    response,
    MAX_RESPONSE_BYTES,
  );
  if (!Array.isArray(body.invitations)) throw new Error(t`Could not load invitations`);
  return body.invitations;
}

export async function createRegistrationInvitation(email: string): Promise<void> {
  const response = await fetch("/api/admin/registration-invitations", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw await refusal(response, t`Could not send the invitation`);
}

export async function revokeRegistrationInvitation(id: string): Promise<void> {
  const response = await fetch(`/api/admin/registration-invitations/${encodeURIComponent(id)}`, {
    method: "DELETE",
    headers: { "content-type": "application/json" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw await refusal(response, t`Could not revoke the invitation`);
}

export async function redeemRegistrationInvitation(
  input: RedeemRegistrationInvitationInput,
): Promise<void> {
  const response = await fetch("/api/registration-invitations/redeem", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw await refusal(response, t`Could not create your account`);
}
