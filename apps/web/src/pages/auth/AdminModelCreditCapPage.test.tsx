// @vitest-environment jsdom
import type { ModelCreditCapStatus } from "@rakazo/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  status: vi.fn(),
  set: vi.fn(),
  clear: vi.fn(),
  toastError: vi.fn(),
  isAdmin: true,
}));

vi.mock("../../lib/query/rpc", () => {
  const rpc = { modelCreditCap: { set: api.set, clear: api.clear } };
  return { rpc, rpcForSpace: () => rpc, createSpaceRpc: () => rpc, selectedSpaceId: () => null };
});
vi.mock("../../lib/query/query", async (importOriginal) => ({
  ...(await importOriginal<typeof Query>()),
  useSpaceQueries: () => ({
    me: {
      queryOptions: () => ({
        queryKey: ["me"],
        queryFn: async () => ({ isAdmin: api.isAdmin }),
      }),
    },
    modelCreditCap: {
      status: {
        queryKey: ({ input }: { input: { email: string } }) => ["cap", input.email],
        queryOptions: ({ input }: { input: { email: string } }) => ({
          queryKey: ["cap", input.email],
          queryFn: () => api.status(input.email),
        }),
      },
    },
  }),
}));
vi.mock("../../lib/query/user-error", () => ({
  errorText: (error: unknown, fallback: string) =>
    error instanceof Error ? error.message : fallback,
  errorDetails: (error: unknown, fallback: string) => ({
    message: error instanceof Error ? error.message : fallback,
  }),
}));
vi.mock("../../components/WindowChrome", () => ({ WindowChrome: () => null }));
vi.mock("../../components/PageLoading", () => ({ PageLoading: () => null }));
vi.mock("../../components/ErrorNotice", () => ({
  ErrorNotice: ({ error, children }: { error: { message: string }; children?: ReactNode }) => (
    <div role="alert">
      {error.message}
      {children}
    </div>
  ),
}));
vi.mock("@rakazo/ui-web", async () => {
  const Pass = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    Button: ({
      variant: _variant,
      size: _size,
      ...props
    }: ComponentProps<"button"> & { variant?: string; size?: string }) => (
      <button type="button" {...props} />
    ),
    buttonVariants: () => "",
    Field: Pass,
    FieldLabel: ({ children, htmlFor }: ComponentProps<"label">) => (
      <label htmlFor={htmlFor}>{children}</label>
    ),
    FieldError: ({ children }: { children?: ReactNode }) => <p role="alert">{children}</p>,
    FormActions: ({ destructive, children }: { destructive?: ReactNode; children?: ReactNode }) => (
      <div>
        {destructive}
        {children}
      </div>
    ),
    Input: (props: ComponentProps<"input">) => <input {...props} />,
    Label: ({ children, htmlFor, ...props }: ComponentProps<"label">) => (
      <label htmlFor={htmlFor} {...props}>
        {children}
      </label>
    ),
    SectionHeading: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
    Switch: () => null,
    cn: (...parts: unknown[]) => parts.filter(Boolean).join(" "),
    toast: { error: api.toastError },
  };
});

import type * as Query from "../../lib/query/query";
import { AdminModelCreditCapPage } from "./AdminModelCreditCapPage";

const loaded: ModelCreditCapStatus = {
  account: { id: "user-1", name: "Ada", email: "ada@example.test" },
  capMicros: 2_000_000,
  committedMicros: 1_500_000,
  remainingMicros: 500_000,
};

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

async function render(admin = true) {
  api.isAdmin = admin;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <MemoryRouter initialEntries={["/admin/credits"]}>
          <Routes>
            <Route path="/admin/credits" element={<AdminModelCreditCapPage />} />
            <Route path="/app" element={<p>app home</p>} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.status.mockReset().mockResolvedValue(loaded);
  api.set.mockReset();
  api.clear.mockReset();
  api.toastError.mockReset();
});

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  vi.unstubAllGlobals();
});

function button(name: string) {
  const found = [...container.querySelectorAll("button")].find(
    (node) => node.textContent?.trim() === name,
  );
  if (!found) throw new Error(`Missing button ${name}`);
  return found;
}

async function type(value: string) {
  await vi.waitFor(() =>
    expect(container.querySelector<HTMLInputElement>("#credit-cap-email")).toBeTruthy(),
  );
  const field = container.querySelector<HTMLInputElement>("#credit-cap-email");
  if (!field) throw new Error("Missing email field");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return field;
}

async function lookUp() {
  const email = await type("ada@example.test");
  await act(async () => email.form?.requestSubmit());
}

it("sends a signed-in non-admin back to the app", async () => {
  await render(false);
  await vi.waitFor(() => expect(container.textContent).toContain("app home"));
  expect(api.status).not.toHaveBeenCalled();
});

it("shows the cap, recorded usage and remaining for the looked-up account", async () => {
  await render();
  await lookUp();
  await vi.waitFor(() => expect(container.textContent).toContain("Ada"));
  expect(container.textContent).toContain("$2.00");
  expect(container.textContent).toContain("$1.50");
  expect(container.textContent).toContain("$0.50");
  expect(container.textContent).toContain("not a payment");
  expect(api.status).toHaveBeenCalledWith("ada@example.test");
});

it("sets a dollar cap as micros and reads the status again", async () => {
  await render();
  await lookUp();
  await vi.waitFor(() => expect(button("Change cap")).toBeTruthy());
  api.set.mockResolvedValue({ ...loaded, capMicros: 2_500_000, remainingMicros: 1_000_000 });
  api.status.mockResolvedValue({ ...loaded, capMicros: 2_500_000, remainingMicros: 1_000_000 });

  await act(async () => button("Change cap").click());
  const field = container.querySelector<HTMLInputElement>("#credit-cap-amount");
  if (!field) throw new Error("Missing amount field");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, "2.5");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => field.form?.requestSubmit());

  await vi.waitFor(() => expect(api.set).toHaveBeenCalled());
  expect(api.set.mock.calls).toEqual([[{ email: "ada@example.test", capMicros: 2_500_000 }]]);
  await vi.waitFor(() => expect(container.textContent).toContain("$2.50"));
});

it("disables saving an out-of-range amount", async () => {
  await render();
  await lookUp();
  await vi.waitFor(() => expect(button("Change cap")).toBeTruthy());
  await act(async () => button("Change cap").click());
  const field = container.querySelector<HTMLInputElement>("#credit-cap-amount");
  if (!field) throw new Error("Missing amount field");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
      field,
      "10000.000001",
    );
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(button("Save cap").disabled).toBe(true);
});

it("clears an existing cap and shows none", async () => {
  await render();
  await lookUp();
  await vi.waitFor(() => expect(button("Change cap")).toBeTruthy());
  api.clear.mockResolvedValue({
    ...loaded,
    capMicros: null,
    remainingMicros: null,
  });
  api.status.mockResolvedValue({ ...loaded, capMicros: null, remainingMicros: null });

  await act(async () => button("Change cap").click());
  await act(async () => button("Remove cap").click());

  await vi.waitFor(() => expect(api.clear).toHaveBeenCalledWith({ email: "ada@example.test" }));
  await vi.waitFor(() => expect(container.textContent).toContain("No cap"));
});
