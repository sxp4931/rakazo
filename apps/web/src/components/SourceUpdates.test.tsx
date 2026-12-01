// @vitest-environment jsdom

import type { SourceUpdatePreview, SourceUpdateRun, SourceUpdateState } from "@rakazo/contracts";
import { flush } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

const { sourceState, sourceCheck, sourceApply, sourceSetSchedule } = vi.hoisted(() => ({
  sourceState: vi.fn(),
  sourceCheck: vi.fn(),
  sourceApply: vi.fn(),
  sourceSetSchedule: vi.fn(),
}));

vi.mock("@lingui/react/macro", () => {
  const t = (strings: TemplateStringsArray, ...values: unknown[]) =>
    strings.reduce((text, part, index) => `${text}${values[index - 1] ?? ""}${part}`, "");
  return {
    useLingui: () => ({ t }),
    Trans: ({ children }: { children: ReactNode }) => children,
  };
});

vi.mock("@lingui/core/macro", () => ({
  plural: (count: number, messages: { one: string; other: string }) =>
    (count === 1 ? messages.one : messages.other).replace("#", String(count)),
}));

vi.mock("@rakazo/ui-web", () => ({
  Button: ({ children, ...props }: React.ComponentProps<"button">) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
  Input: (props: React.ComponentProps<"input">) => <input {...props} />,
  SectionHeading: ({ children }: { children: ReactNode }) => <h3>{children}</h3>,
  Switch: ({
    checked,
    onCheckedChange,
    ...props
  }: {
    checked: boolean;
    onCheckedChange: (checked: boolean) => void;
  }) => (
    <button
      {...props}
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onCheckedChange(!checked)}
    />
  ),
}));

vi.mock("../lib/query/query", async () => {
  const { useMutation, useQueryClient } = await import("@tanstack/react-query");
  const rpc = {
    sourceUpdates: { check: sourceCheck, apply: sourceApply, setSchedule: sourceSetSchedule },
  };
  return {
    useSpaceQueries: () => ({
      sourceUpdates: {
        state: {
          queryKey: () => ["sourceUpdates", "state"],
          queryOptions: () => ({ queryKey: ["sourceUpdates", "state"], queryFn: sourceState }),
        },
      },
    }),
    useSave: (options: {
      save: (input: unknown, client: typeof rpc) => Promise<unknown>;
      stale?: string[][];
      onSaved?: (saved: unknown) => void;
    }) => {
      const client = useQueryClient();
      const mutation = useMutation({
        mutationFn: (input: unknown) => options.save(input, rpc),
        onSuccess: async (saved) => {
          for (const queryKey of options.stale ?? []) {
            await client.invalidateQueries({ queryKey });
          }
          options.onSaved?.(saved);
        },
      });
      return { run: mutation.mutate, pending: mutation.isPending, error: mutation.error };
    },
  };
});

import { SourceUpdates } from "./SourceUpdates";

const currentCommit = "a".repeat(40);
const targetCommit = "b".repeat(40);
const preview: SourceUpdatePreview = {
  status: "available",
  reason: null,
  currentCommit,
  targetCommit,
  branch: "main",
  changedPaths: [],
  conflictingPaths: ["apps/api/src/service.ts"],
  commits: [{ commit: targetCommit, subject: "Add an update preview" }],
  commitCount: 1,
  changedFiles: ["apps/api/src/service.ts"],
  fileCount: 1,
};
const idle: SourceUpdateState = {
  running: false,
  lastRun: null,
  schedule: { enabled: false, time: "06:00", timeZone: "UTC" },
  nextRunAt: null,
  lastScheduled: null,
  digest: {
    generatedAt: "2030-01-01T00:00:00.000Z",
    headCommit: targetCommit,
    summary: "• Routines can run on a webhook.",
    commitCount: 1,
    pendingCount: 1,
    commits: [
      {
        commit: targetCommit,
        subject: "Add webhook routines",
        date: "2030-01-01T00:00:00Z",
        installed: false,
      },
    ],
  },
};

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

async function mount() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <SourceUpdates />
      </QueryClientProvider>,
    );
  });
  const settle = () => act(() => flush());
  await settle();
  const click = async (name: string) => {
    const button = [...container.querySelectorAll("button")].find(
      (one) => one.textContent === name || one.getAttribute("aria-label") === name,
    );
    if (!button) throw new Error(`Missing button: ${name}`);
    await act(async () => button.click());
    await settle();
  };
  return { container, click, unmount: () => act(async () => root.unmount()) };
}

it("says which files will be merged and installs the reviewed revision", async () => {
  const run: SourceUpdateRun = {
    startedAt: "2030-01-01T00:00:00.000Z",
    finishedAt: null,
    ok: false,
    currentCommit,
    targetCommit,
    stage: "merge",
    error: null,
    recovery: null,
  };
  sourceState.mockResolvedValue(idle);
  sourceCheck.mockResolvedValue(preview);
  sourceApply.mockImplementation(async () => {
    sourceState.mockResolvedValue({ ...idle, running: true, lastRun: run });
    return run;
  });
  const view = await mount();

  await view.click("Check for updates");
  expect(view.container.textContent).toContain("1 file overlaps your changes.");
  await view.click("Install update");
  expect(sourceApply).toHaveBeenCalledWith({ currentCommit, targetCommit });
  expect(view.container.textContent).toContain("Merging with your changes…");
  await view.unmount();
});

it("blocks installation and gives the reason when the update cannot be merged", async () => {
  sourceState.mockResolvedValue(idle);
  sourceCheck.mockResolvedValue({
    ...preview,
    status: "conflict",
    reason: "Database migrations overlap your custom changes.",
  });
  const view = await mount();

  await view.click("Check for updates");
  expect(view.container.querySelector('[role="alert"]')?.textContent).toBe(
    "Database migrations overlap your custom changes.",
  );
  expect(view.container.textContent).not.toContain("Install update");
  await view.unmount();
});

it("shows the past week's summary and what is not installed", async () => {
  sourceState.mockResolvedValue(idle);
  const view = await mount();

  const digest = view.container.querySelector('[data-testid="source-update-digest"]')!;
  expect(digest.textContent).toContain("• Routines can run on a webhook.");
  expect(digest.textContent).toContain("1 change, 1 not installed yet");
  await view.unmount();
});

it("turns on the daily update at the viewer's own time zone", async () => {
  sourceState.mockResolvedValue(idle);
  sourceSetSchedule.mockResolvedValue(idle);
  const view = await mount();

  await view.click("Update automatically every day");
  expect(sourceSetSchedule).toHaveBeenCalledWith({
    enabled: true,
    time: "06:00",
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  });
  await view.unmount();
});
