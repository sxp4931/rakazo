import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cancelEmailChange,
  confirmEmailChange,
  EmailChangeProblemError,
  fetchEmailChangeCapability,
  requestEmailChange,
} from "./account-email";

const capability = {
  available: true,
  reason: null,
  currentEmail: "old@example.com",
  requiresPassword: true,
  action: null,
  pendingEmailMasked: null,
  pendingExpiresAt: null,
} as const;

afterEach(() => vi.unstubAllGlobals());

describe("fetchEmailChangeCapability", () => {
  it("reads the current state from the account email endpoint", async () => {
    const fetch = vi.fn(async () => Response.json(capability));
    vi.stubGlobal("fetch", fetch);

    await expect(fetchEmailChangeCapability()).resolves.toEqual(capability);
    expect(fetch).toHaveBeenCalledWith(
      "/api/account-email",
      expect.objectContaining({ signal: expect.anything() }),
    );
  });

  it("treats an older server's 404 as unsupported", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("Not found", { status: 404 })),
    );

    await expect(fetchEmailChangeCapability()).resolves.toBeNull();
  });

  it("refuses a malformed successful response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ available: true })),
    );

    await expect(fetchEmailChangeCapability()).rejects.toThrow();
  });
});

describe("requestEmailChange", () => {
  it("posts the new address and current password as JSON, with no callback URL", async () => {
    const output = {
      status: "verification_sent",
      pendingEmailMasked: "n****@example.com",
      expiresAt: "2026-12-12T15:00:00.000Z",
    } as const;
    const fetch = vi.fn(async () => Response.json(output));
    vi.stubGlobal("fetch", fetch);

    await expect(
      requestEmailChange({ newEmail: "new@example.com", currentPassword: "secret" }),
    ).resolves.toEqual(output);
    expect(fetch).toHaveBeenCalledWith(
      "/api/account-email/request",
      expect.objectContaining({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ newEmail: "new@example.com", currentPassword: "secret" }),
      }),
    );
  });

  it("surfaces the top-level problem and its next step", async () => {
    const problem = {
      code: "ADMIN_EMAIL_BLOCKED",
      message: "This address belongs to the server admin.",
      action: "Set RAKAZO_ADMIN_USER_ID and restart.",
    } as const;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json(problem, { status: 403 })),
    );

    const failure = requestEmailChange({
      newEmail: "new@example.com",
      currentPassword: "secret",
    });
    await expect(failure).rejects.toBeInstanceOf(EmailChangeProblemError);
    await expect(failure).rejects.toMatchObject({ problem });
  });
});

describe("confirmEmailChange", () => {
  it("posts the pasted code instead of opening a link", async () => {
    const output = { email: "new@example.com", emailVerified: true } as const;
    const fetch = vi.fn(async () => Response.json(output));
    vi.stubGlobal("fetch", fetch);

    await expect(confirmEmailChange("abcdefghijklmnopqrstuvwxyz")).resolves.toEqual(output);
    expect(fetch).toHaveBeenCalledWith(
      "/api/account-email/confirm",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ token: "abcdefghijklmnopqrstuvwxyz" }),
      }),
    );
  });

  it("keeps the refusal code for the settings panel", async () => {
    const problem = {
      code: "TOKEN_EXPIRED",
      message: "That code expired.",
      action: "Send a new code.",
    } as const;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json(problem, { status: 400 })),
    );

    await expect(confirmEmailChange("abcdefghijklmnopqrstuvwxyz")).rejects.toMatchObject({
      problem,
    });
  });
});

describe("cancelEmailChange", () => {
  it("posts the cancellation and accepts the empty 204 response", async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetch);

    await expect(cancelEmailChange()).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledWith(
      "/api/account-email/cancel",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("reports a refusal with the server's next step", async () => {
    const problem = {
      code: "REAUTHENTICATION_REQUIRED",
      message: "Sign in again.",
      action: "Sign in again to cancel the request.",
    } as const;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json(problem, { status: 401 })),
    );

    await expect(cancelEmailChange()).rejects.toMatchObject({ problem });
  });
});
