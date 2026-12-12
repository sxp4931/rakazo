// @vitest-environment jsdom
import { deferred } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ toastError: vi.fn() }));

vi.mock("@rakazo/ui-web", () => {
  const Pass = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    Button: ({
      variant: _variant,
      size: _size,
      ...props
    }: ComponentProps<"button"> & { variant?: string; size?: string }) => <button {...props} />,
    Field: Pass,
    FieldLabel: ({ children, htmlFor }: ComponentProps<"label">) => (
      <label htmlFor={htmlFor}>{children}</label>
    ),
    Input: (props: ComponentProps<"input">) => <input {...props} />,
    SectionHeading: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
    Spinner: () => <span role="status" />,
    toast: { error: api.toastError },
  };
});

import { RegistrationInvitationsSection } from "./RegistrationInvitationsSection";

const first = {
  id: "invitation-1",
  email: "friend@example.test",
  expiresAt: "2026-12-19T00:00:00.000Z",
};
const second = {
  id: "invitation-2",
  email: "teammate@example.test",
  expiresAt: "2026-12-20T00:00:00.000Z",
};

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let request: ReturnType<typeof vi.fn>;
let invitations: Array<typeof first>;

beforeEach(() => {
  api.toastError.mockReset();
  invitations = [first];
  request = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/admin/registration-invitations" && !init?.method) {
      return Response.json({ invitations });
    }
    if (url === "/api/admin/registration-invitations" && init?.method === "POST") {
      invitations = [...invitations, second];
      return new Response(null, { status: 201 });
    }
    if (url === `/api/admin/registration-invitations/${first.id}` && init?.method === "DELETE") {
      invitations = invitations.filter((item) => item.id !== first.id);
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected request ${init?.method ?? "GET"} ${url}`);
  });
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

async function render() {
  await act(async () =>
    root.render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <RegistrationInvitationsSection />
      </QueryClientProvider>,
    ),
  );
  await vi.waitFor(() => expect(host.textContent).toContain(first.email));
}

async function enter(value: string) {
  const field = host.querySelector<HTMLInputElement>("#invitation-email");
  if (!field) throw new Error("Missing invitation email field");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return field;
}

function button(name: string) {
  const found = [...host.querySelectorAll("button")].find(
    (node) => node.textContent?.trim() === name,
  );
  if (!found) throw new Error(`Missing button ${name}`);
  return found;
}

it("lists invitations with their expiry and revokes one", async () => {
  await render();
  expect(host.textContent).toContain(first.email);
  expect(host.textContent).toContain("Expires");
  await act(async () => button("Revoke").click());
  await vi.waitFor(() => expect(host.textContent).not.toContain(first.email));
  expect(request).toHaveBeenCalledWith(
    `/api/admin/registration-invitations/${first.id}`,
    expect.objectContaining({ method: "DELETE" }),
  );
  expect(host.textContent).toContain("No invitations yet.");
});

it("sends one invitation, holds every control, then lists it and clears the field", async () => {
  const sending = deferred<Response>();
  const responses = request.getMockImplementation() as (
    url: string,
    init?: RequestInit,
  ) => Promise<Response>;
  request.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      await sending.promise;
      invitations = [...invitations, second];
      return new Response(null, { status: 201 });
    }
    return responses(url, init);
  });
  await render();
  const email = await enter(second.email);
  await act(async () => {
    email.form?.requestSubmit();
    email.form?.requestSubmit();
  });
  expect(request.mock.calls.filter((call) => call[1]?.method === "POST")).toHaveLength(1);
  expect(button("Sending…").disabled).toBe(true);
  expect(button("Revoke").disabled).toBe(true);
  await act(async () => sending.resolve(new Response(null, { status: 201 })));
  await vi.waitFor(() => expect(host.textContent).toContain(second.email));
  expect(email.value).toBe("");
  expect(button("Send invitation").disabled).toBe(true);
  expect(button("Revoke").disabled).toBe(false);
});

it("says why an invitation or revocation failed and keeps the address typed", async () => {
  const responses = request.getMockImplementation() as (
    url: string,
    init?: RequestInit,
  ) => Promise<Response>;
  request.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === "POST")
      return Response.json({ message: "That email is already invited." }, { status: 409 });
    if (init?.method === "DELETE")
      return Response.json({ message: "That invitation is gone." }, { status: 404 });
    return responses(url, init);
  });
  await render();
  const email = await enter(second.email);
  await act(async () => email.form?.requestSubmit());
  await vi.waitFor(() =>
    expect(api.toastError).toHaveBeenCalledWith("That email is already invited."),
  );
  expect(email.value).toBe(second.email);
  await act(async () => button("Revoke").click());
  await vi.waitFor(() => expect(api.toastError).toHaveBeenCalledWith("That invitation is gone."));
  expect(button("Revoke").disabled).toBe(false);
});

it("offers a retry when the list cannot be read", async () => {
  request.mockRejectedValueOnce(new Error("Failed to fetch"));
  await act(async () =>
    root.render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <RegistrationInvitationsSection />
      </QueryClientProvider>,
    ),
  );
  await vi.waitFor(() => expect(host.textContent).toContain("Could not reach the server"));
  await act(async () => button("Retry").click());
  await vi.waitFor(() => expect(host.textContent).toContain(first.email));
});
