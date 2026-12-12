// @vitest-environment jsdom

import type { EmailChangeCapability } from "@rakazo/contracts";
import type * as UiWeb from "@rakazo/ui-web";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EmailChangeSettings } from "./EmailChangeSettings";

vi.mock("@rakazo/ui-web", async (importOriginal) => ({
  Button: ({ children, ...props }: React.ComponentProps<"button">) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
  cn: (...values: unknown[]) => values.filter(Boolean).join(" "),
  Field: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  FieldError: ({ children }: { children?: ReactNode }) => <div role="alert">{children}</div>,
  FieldLabel: ({ children, htmlFor }: { children?: ReactNode; htmlFor?: string }) => (
    <label htmlFor={htmlFor}>{children}</label>
  ),
  FormActions: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Input: (props: React.ComponentProps<"input">) => <input {...props} />,
  Label: ({ children, htmlFor }: { children?: ReactNode; htmlFor?: string }) => (
    <label htmlFor={htmlFor}>{children}</label>
  ),
  SectionHeading: ({ children }: { children?: ReactNode }) => <h3>{children}</h3>,
  Switch: (props: React.ComponentProps<"button">) => <button type="button" {...props} />,
  toast: (await importOriginal<typeof UiWeb>()).toast,
}));

const signOut = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../../lib/auth/sign-out", () => ({ signOut }));

vi.mock("../../lib/auth/account-email", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/auth/account-email")>();
  return {
    ...actual,
    fetchEmailChangeCapability: vi.fn(),
    requestEmailChange: vi.fn(),
    confirmEmailChange: vi.fn(),
    cancelEmailChange: vi.fn(),
  };
});

import {
  cancelEmailChange,
  confirmEmailChange,
  EmailChangeProblemError,
  fetchEmailChangeCapability,
  requestEmailChange,
} from "../../lib/auth/account-email";

function capability(overrides: Partial<EmailChangeCapability> = {}): EmailChangeCapability {
  return {
    available: true,
    reason: null,
    currentEmail: "old@example.com",
    requiresPassword: true,
    action: null,
    pendingEmailMasked: null,
    pendingExpiresAt: null,
    ...overrides,
  };
}

function setValue(input: Element, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function render(overrides: Partial<EmailChangeCapability> = {}) {
  vi.mocked(fetchEmailChangeCapability).mockResolvedValue(capability(overrides));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<EmailChangeSettings email="old@example.com" />));
  const button = (label: string) =>
    [...container.querySelectorAll("button")].find((item) => item.textContent === label);
  return {
    container,
    button,
    codeInput: () =>
      container.querySelector<HTMLInputElement>('input[autocomplete="one-time-code"]'),
    change: async (input: Element, value: string) => act(async () => setValue(input, value)),
    submit: async () =>
      act(async () => {
        container
          .querySelector("form")
          ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      }),
    cleanup: async () => {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    },
  };
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("EmailChangeSettings blocked states", () => {
  it.each(["mail_not_configured", "sso_managed", "password_required", "admin_email"] as const)(
    "renders %s guidance and never opens the form",
    async (reason) => {
      const view = await render({
        available: false,
        reason,
        action: "Ask the operator to fix this, then retry.",
      });
      try {
        const change = view.button("Change email");
        expect(change?.disabled).toBe(true);
        expect(view.container.textContent).toContain("Ask the operator to fix this, then retry.");
        await act(async () => change?.click());
        expect(view.container.querySelector("form")).toBeNull();
      } finally {
        await view.cleanup();
      }
    },
  );

  it("explains an older server that has no email change", async () => {
    vi.mocked(fetchEmailChangeCapability).mockResolvedValue(null);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () => root.render(<EmailChangeSettings email="old@example.com" />));
      expect(container.textContent).toContain("isn't available on this server");
      expect(container.querySelector("button")).toBeNull();
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });
});

describe("EmailChangeSettings request flow", () => {
  it("reauthenticates, then shows the masked pending address and code field", async () => {
    vi.mocked(requestEmailChange).mockResolvedValue({
      status: "verification_sent",
      pendingEmailMasked: "n****@example.com",
      expiresAt: "2026-12-12T15:00:00.000Z",
    });
    const view = await render();
    try {
      await act(async () => view.button("Change email")?.click());
      const [email, password] = view.container.querySelectorAll<HTMLInputElement>("form input");
      await view.change(email!, "new@example.com");
      await view.change(password!, "current-password");
      await view.submit();

      expect(requestEmailChange).toHaveBeenCalledWith({
        newEmail: "new@example.com",
        currentPassword: "current-password",
      });
      expect(view.container.textContent).toContain("n****@example.com");
      expect(view.codeInput()).not.toBeNull();
      expect(view.button("Change email")).toBeUndefined();
    } finally {
      await view.cleanup();
    }
  });

  it("shows the refusal's own next step", async () => {
    vi.mocked(requestEmailChange).mockRejectedValue(
      new EmailChangeProblemError({
        code: "ADMIN_EMAIL_BLOCKED",
        message: "This address belongs to the server admin.",
        action: "Set RAKAZO_ADMIN_USER_ID and restart.",
      }),
    );
    const view = await render();
    try {
      await act(async () => view.button("Change email")?.click());
      const [email, password] = view.container.querySelectorAll<HTMLInputElement>("form input");
      await view.change(email!, "admin@example.com");
      await view.change(password!, "current-password");
      await view.submit();

      expect(view.container.textContent).toContain("This address belongs to the server admin.");
      expect(view.container.textContent).toContain("Set RAKAZO_ADMIN_USER_ID and restart.");
      expect(view.container.querySelector("form")).not.toBeNull();
    } finally {
      await view.cleanup();
    }
  });

  it("keeps a user-correctable refusal under its field", async () => {
    vi.mocked(requestEmailChange).mockRejectedValue(
      new EmailChangeProblemError({
        code: "INVALID_PASSWORD",
        message: "Enter your current password.",
        action: null,
      }),
    );
    const view = await render();
    try {
      await act(async () => view.button("Change email")?.click());
      const [email, password] = view.container.querySelectorAll<HTMLInputElement>("form input");
      await view.change(email!, "new@example.com");
      await view.change(password!, "wrong");
      await view.submit();

      const alerts = [...view.container.querySelectorAll('[role="alert"]')];
      expect(alerts.some((alert) => alert.textContent === "Enter your current password.")).toBe(
        true,
      );
    } finally {
      await view.cleanup();
    }
  });

  it("sends a fresh code only after re-entering the password", async () => {
    vi.mocked(requestEmailChange).mockResolvedValue({
      status: "verification_sent",
      pendingEmailMasked: "n****@example.com",
      expiresAt: "2026-12-12T16:00:00.000Z",
    });
    const view = await render({
      pendingEmailMasked: "n****@example.com",
      pendingExpiresAt: "2026-12-12T15:00:00.000Z",
    });
    try {
      await act(async () => view.button("Send a new code")?.click());
      const password = view.container.querySelector<HTMLInputElement>(
        'form input[autocomplete="current-password"]',
      );
      const email = view.container.querySelector<HTMLInputElement>('form input[type="email"]');
      expect(email).not.toBeNull();
      expect(password).not.toBeNull();
      await view.change(email!, "new@example.com");
      await view.change(password!, "current-password");
      await view.submit();
      expect(requestEmailChange).toHaveBeenCalledTimes(1);
      expect(view.container.textContent).toContain("n****@example.com");
    } finally {
      await view.cleanup();
    }
  });
});

describe("EmailChangeSettings pending state", () => {
  const pending = {
    pendingEmailMasked: "n****@example.com",
    pendingExpiresAt: "2026-12-12T15:00:00.000Z",
  };

  it("confirms the pasted code and signs out", async () => {
    vi.mocked(confirmEmailChange).mockResolvedValue({
      email: "new@example.com",
      emailVerified: true,
    });
    const view = await render(pending);
    try {
      await view.change(view.codeInput()!, "  abcdefghijklmnopqrstuvwxyz  ");
      await view.submit();

      expect(confirmEmailChange).toHaveBeenCalledWith("abcdefghijklmnopqrstuvwxyz");
      expect(signOut).toHaveBeenCalledWith("/sign-in");
      expect(view.container.textContent).toContain("new@example.com");
    } finally {
      await view.cleanup();
    }
  });

  it("keeps the request when the code is refused", async () => {
    vi.mocked(confirmEmailChange).mockRejectedValue(
      new EmailChangeProblemError({
        code: "TOKEN_EXPIRED",
        message: "That code expired.",
        action: "Send a new code.",
      }),
    );
    const view = await render(pending);
    try {
      await view.change(view.codeInput()!, "abcdefghijklmnopqrstuvwxyz");
      await view.submit();

      expect(view.container.textContent).toContain("That code expired.");
      expect(view.container.textContent).toContain("Send a new code.");
      expect(view.codeInput()?.value).toBe("");
      expect(view.button("Cancel request")).toBeDefined();
    } finally {
      await view.cleanup();
    }
  });

  it("cancels the pending request and offers the form again", async () => {
    vi.mocked(cancelEmailChange).mockResolvedValue(undefined);
    const view = await render(pending);
    try {
      await act(async () => view.button("Cancel request")?.click());

      expect(cancelEmailChange).toHaveBeenCalledOnce();
      expect(view.codeInput()).toBeNull();
      expect(view.button("Change email")?.disabled).toBe(false);
    } finally {
      await view.cleanup();
    }
  });
});

describe("EmailChangeSettings load failure", () => {
  it("offers a retry when the state could not be read", async () => {
    vi.mocked(fetchEmailChangeCapability)
      .mockRejectedValueOnce(new Error("Could not load email settings"))
      .mockResolvedValueOnce(capability());
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<EmailChangeSettings email="old@example.com" />));
      expect(container.textContent).toContain("Could not load email settings");
      const retry = [...container.querySelectorAll("button")].find(
        (button) => button.textContent === "Try again",
      );
      await act(async () => retry?.click());
      await act(async () => undefined);
      expect(
        [...container.querySelectorAll("button")].some(
          (button) => button.textContent === "Change email",
        ),
      ).toBe(true);
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  });
});
