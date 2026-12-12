import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createRegistrationInvitation,
  revokeRegistrationInvitation,
} from "./registration-invitations";

afterEach(() => vi.unstubAllGlobals());

describe("registration invitation admin requests", () => {
  it("sends DELETE as JSON so the server accepts the cookie-only write", async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetch);

    await revokeRegistrationInvitation("invite:1");

    expect(fetch).toHaveBeenCalledWith(
      "/api/admin/registration-invitations/invite%3A1",
      expect.objectContaining({
        method: "DELETE",
        headers: { "content-type": "application/json" },
      }),
    );
  });

  it("sends creation as JSON", async () => {
    const fetch = vi.fn(async () => Response.json({ id: "invite" }, { status: 201 }));
    vi.stubGlobal("fetch", fetch);

    await createRegistrationInvitation("new@example.test");

    expect(fetch).toHaveBeenCalledWith(
      "/api/admin/registration-invitations",
      expect.objectContaining({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "new@example.test" }),
      }),
    );
  });
});
