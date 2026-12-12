// @vitest-environment jsdom
import { deferred } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@rakazo/ui-web", () => {
  const Pass = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    Button: ({
      variant: _variant,
      size: _size,
      ...props
    }: ComponentProps<"button"> & { variant?: string; size?: string }) => <button {...props} />,
    Field: Pass,
    FieldGroup: Pass,
    FieldLabel: ({ children, htmlFor }: ComponentProps<"label">) => (
      <label htmlFor={htmlFor}>{children}</label>
    ),
    Input: (props: ComponentProps<"input">) => <input {...props} />,
  };
});
vi.mock("./Auth", () => ({
  submitClass: "",
  AuthFrame: ({
    title,
    onSubmit,
    children,
  }: {
    title: ReactNode;
    onSubmit: (event: React.FormEvent) => void;
    children: ReactNode;
  }) => (
    <form onSubmit={onSubmit}>
      <h1>{title}</h1>
      {children}
    </form>
  ),
}));

import { RegisterInvitePage } from "./RegisterInvite";

const invitation = {
  email: "invited@example.test",
  name: "Ada Lovelace",
  password: "correct horse battery",
  code: "a1b2-c3d4-e5f6-a7b8-c9d0-e1f2-a3b4-c5d6-e7f8-9a0b",
};

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let request: ReturnType<typeof vi.fn>;

beforeEach(() => {
  request = vi.fn();
  vi.stubGlobal("fetch", request);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

function LocationProbe() {
  return <span data-testid="location">{useLocation().pathname}</span>;
}

async function render() {
  await act(async () =>
    root.render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <MemoryRouter initialEntries={["/register-invite"]}>
          <Routes>
            <Route path="/register-invite" element={<RegisterInvitePage />} />
            <Route path="/sign-in" element={<LocationProbe />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
}

async function enter(id: string, value: string) {
  const field = host.querySelector<HTMLInputElement>(`#${id}`);
  if (!field) throw new Error(`Missing field ${id}`);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return field;
}

async function fill() {
  await enter("invite-email", invitation.email);
  await enter("invite-name", invitation.name);
  await enter("invite-password", invitation.password);
  await enter("invite-code", invitation.code);
}

async function submit() {
  await act(async () => host.querySelector("form")?.requestSubmit());
}

it("creates the invited account once and prompts sign-in", async () => {
  expect(RegisterInvitePage).toBeTypeOf("function");
  request.mockResolvedValue(new Response(null, { status: 201 }));
  await render();
  expect(host.querySelector("h1")?.textContent).toBe("Create your account");
  await fill();
  await submit();
  expect(request).toHaveBeenCalledTimes(1);
  expect(request.mock.calls[0]?.[0]).toBe("/api/registration-invitations/redeem");
  expect(request.mock.calls[0]?.[1]).toMatchObject({
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(invitation),
  });
  expect(host.querySelector("h1")?.textContent).toBe("Account created");
  expect(host.textContent).toContain("Sign in with your new email and password.");
  await submit();
  expect(host.querySelector('[data-testid="location"]')?.textContent).toBe("/sign-in");
});

it("uses the address for a name left blank", async () => {
  request.mockResolvedValue(new Response(null, { status: 200 }));
  await render();
  await enter("invite-email", invitation.email);
  await enter("invite-password", invitation.password);
  await enter("invite-code", invitation.code);
  await submit();
  expect(JSON.parse(request.mock.calls[0]?.[1]?.body as string)).toEqual({
    ...invitation,
    name: "invited",
  });
});

it("holds every control and sends one request while the account is being created", async () => {
  const creating = deferred<Response>();
  request.mockReturnValue(creating.promise);
  await render();
  await fill();
  await act(async () => {
    const form = host.querySelector("form");
    form?.requestSubmit();
    form?.requestSubmit();
  });
  expect(request).toHaveBeenCalledTimes(1);
  const button = host.querySelector("button");
  expect(button?.textContent).toBe("Creating…");
  expect(button?.disabled).toBe(true);
  await act(async () => creating.resolve(new Response(null, { status: 201 })));
  await vi.waitFor(() => expect(host.querySelector("h1")?.textContent).toBe("Account created"));
});

it("says why the server refused and keeps everything typed", async () => {
  request.mockResolvedValue(
    Response.json({ message: "This invitation has expired." }, { status: 409 }),
  );
  await render();
  await fill();
  await submit();
  expect(host.textContent).toContain("This invitation has expired.");
  expect(host.querySelector("h1")?.textContent).toBe("Create your account");
  expect(host.querySelector<HTMLInputElement>("#invite-code")?.value).toBe(invitation.code);
});

it("says when the server cannot be reached", async () => {
  request.mockRejectedValue(new TypeError("Failed to fetch"));
  await render();
  await fill();
  await submit();
  expect(host.textContent).toContain("Could not reach the server");
  expect(host.querySelector<HTMLInputElement>("#invite-email")?.value).toBe(invitation.email);
});
