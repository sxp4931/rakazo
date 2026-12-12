import { describe, expect, it } from "vitest";
import {
  blockAction,
  emailChangeBlockReason,
  isCookieSessionRequest,
  isEmailCollision,
  isEmailKeyedAdminBlocked,
  maskEmail,
} from "./account-email.js";

describe("email change capability policy", () => {
  it("keeps admin rights through a change once the stable id names the account", () => {
    const user = { id: "admin-1", email: "admin@example.test" };
    expect(
      isEmailKeyedAdminBlocked({ adminEmails: [user.email], adminUserId: undefined }, user),
    ).toBe(true);
    expect(
      isEmailKeyedAdminBlocked({ adminEmails: [user.email], adminUserId: "other" }, user),
    ).toBe(true);
    expect(
      isEmailKeyedAdminBlocked({ adminEmails: [user.email], adminUserId: user.id }, user),
    ).toBe(false);
    expect(isEmailKeyedAdminBlocked({ adminEmails: [], adminUserId: undefined }, user)).toBe(false);
  });

  it("turns a unique-email race into a collision", () => {
    expect(isEmailCollision({ code: "P2002" })).toBe(true);
    expect(isEmailCollision({ code: "P2025" })).toBe(false);
    expect(isEmailCollision(null)).toBe(false);
  });
  it("accepts only the browser session cookie, never a mixed bearer", () => {
    expect(
      isCookieSessionRequest(new Headers({ cookie: "better-auth.session_token=session-1" })),
    ).toBe(true);
    expect(
      isCookieSessionRequest(
        new Headers({
          cookie: "better-auth.session_token=session-1",
          authorization: "Bearer session-1",
        }),
      ),
    ).toBe(false);
    expect(isCookieSessionRequest(new Headers({ authorization: "Bearer session-1" }))).toBe(false);
  });
  it("keeps the mailbox address readable but hides the local part", () => {
    expect(maskEmail("person@example.test")).toBe("p***@example.test");
    expect(maskEmail("a@example.test")).toBe("*@example.test");
  });

  it("reports the most fundamental block first", () => {
    expect(
      emailChangeBlockReason({
        mailConfigured: false,
        ssoManaged: true,
        adminEmail: true,
        hasPassword: false,
      }),
    ).toBe("mail_not_configured");
    expect(
      emailChangeBlockReason({
        mailConfigured: true,
        ssoManaged: true,
        adminEmail: true,
        hasPassword: false,
      }),
    ).toBe("sso_managed");
    expect(
      emailChangeBlockReason({
        mailConfigured: true,
        ssoManaged: false,
        adminEmail: true,
        hasPassword: true,
      }),
    ).toBe("admin_email");
    expect(
      emailChangeBlockReason({
        mailConfigured: true,
        ssoManaged: false,
        adminEmail: false,
        hasPassword: false,
      }),
    ).toBe("password_required");
    expect(
      emailChangeBlockReason({
        mailConfigured: true,
        ssoManaged: false,
        adminEmail: false,
        hasPassword: true,
      }),
    ).toBeNull();
  });

  it("gives actionable operator guidance for admin transitions", () => {
    expect(blockAction("admin_email", "user-1")).toContain("RAKAZO_ADMIN_USER_ID=user-1");
    expect(blockAction("sso_managed", "user-1")).toContain("identity provider");
  });
});
