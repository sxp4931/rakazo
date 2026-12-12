import { t } from "@lingui/core/macro";
import type {
  ConfirmEmailChangeInput,
  EmailChangeCapability,
  EmailChangeProblem,
  RequestEmailChangeInput,
} from "@rakazo/contracts";
import {
  ConfirmEmailChangeOutput,
  EmailChangeCapabilitySchema,
  EmailChangeProblemSchema,
  RequestEmailChangeOutput,
} from "@rakazo/contracts";
import { readBoundedJsonResponse } from "@rakazo/core";

const BASE_PATH = "/api/account-email";
const TIMEOUT_MS = 8_000;
const MAX_RESPONSE_BYTES = 64 * 1024;

/** What the form sends; the endpoint takes no callback URL or emailed link. */
type EmailChangeRequest = Pick<RequestEmailChangeInput, "newEmail" | "currentPassword">;

/** A refusal from the account-email endpoint, with the server's renderable next step. */
export class EmailChangeProblemError extends Error {
  readonly problem: EmailChangeProblem;

  constructor(problem: EmailChangeProblem) {
    super(problem.message);
    this.name = "EmailChangeProblemError";
    this.problem = problem;
  }
}

export function isEmailChangeProblemError(error: unknown): error is EmailChangeProblemError {
  return error instanceof EmailChangeProblemError;
}

async function getCapabilityResponse(): Promise<Response> {
  try {
    return await fetch(BASE_PATH, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    throw new Error(t`Could not reach the server`);
  }
}

async function post(path: string, body: unknown): Promise<Response> {
  try {
    return await fetch(`${BASE_PATH}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new Error(t`Could not reach the server`);
  }
}

async function readFailure(response: Response, fallback: string): Promise<Error> {
  let body: unknown;
  try {
    body = await readBoundedJsonResponse<unknown>(response, MAX_RESPONSE_BYTES);
  } catch {
    // Gateways may return HTML or an empty body.
  }
  const problem = EmailChangeProblemSchema.safeParse(body);
  return problem.success ? new EmailChangeProblemError(problem.data) : new Error(fallback);
}

/**
 * The account's current email-change state, or null when an older server has no such endpoint.
 * The pending address stays masked; only the new mailbox sees the code.
 */
export async function fetchEmailChangeCapability(): Promise<EmailChangeCapability | null> {
  const response = await getCapabilityResponse();
  if (response.status === 404) return null;
  if (!response.ok) throw await readFailure(response, t`Could not load email settings`);
  try {
    return EmailChangeCapabilitySchema.parse(
      await readBoundedJsonResponse<unknown>(response, MAX_RESPONSE_BYTES),
    );
  } catch {
    throw new Error(t`Could not load email settings`);
  }
}

/** Reauthenticates with the current password and sends a single-use code to the new mailbox. */
export async function requestEmailChange(
  input: EmailChangeRequest,
): Promise<RequestEmailChangeOutput> {
  const response = await post("/request", input);
  if (!response.ok) throw await readFailure(response, t`Could not send the code`);
  try {
    return RequestEmailChangeOutput.parse(
      await readBoundedJsonResponse<unknown>(response, MAX_RESPONSE_BYTES),
    );
  } catch {
    throw new Error(t`Could not send the code`);
  }
}

/** Commits the change with the code pasted from the new mailbox. */
export async function confirmEmailChange(
  token: ConfirmEmailChangeInput["token"],
): Promise<ConfirmEmailChangeOutput> {
  const response = await post("/confirm", { token });
  if (!response.ok) throw await readFailure(response, t`Could not confirm the new email`);
  try {
    return ConfirmEmailChangeOutput.parse(
      await readBoundedJsonResponse<unknown>(response, MAX_RESPONSE_BYTES),
    );
  } catch {
    throw new Error(t`Could not confirm the new email`);
  }
}

/** Invalidates the caller's pending change; the endpoint answers 204. */
export async function cancelEmailChange(): Promise<void> {
  const response = await post("/cancel", {});
  if (!response.ok) throw await readFailure(response, t`Could not cancel the request`);
}
