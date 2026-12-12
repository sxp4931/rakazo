// @vitest-environment jsdom
import { i18n } from "@lingui/core";
import { ORPCError } from "@orpc/client";
import type { Bot } from "@rakazo/contracts";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  restoreConfig: vi.fn(),
  get: vi.fn(),
  list: vi.fn(),
}));
vi.mock("../../../lib/query/rpc", () => {
  const rpc = { bots: api };
  return { rpc, rpcForSpace: () => rpc, createSpaceRpc: () => rpc, selectedSpaceId: () => null };
});

import { useSpaceQueries } from "../../../lib/query/query";
import { ConfigHistory } from "./config-history";

/** Another screen that lists the space's bots, so a restore's stale read is observable. */
function Roster() {
  useQuery(useSpaceQueries().bots.list.queryOptions());
  return null;
}

const revision = "a".repeat(64);
const nextRevision = "b".repeat(64);
const detail = {
  id: "fixture",
  name: "Ada",
  description: "Billing",
  notifyOnFinish: true,
  autoSpeak: false,
  configRevision: revision,
  configHistory: [
    {
      id: "version",
      config: {
        name: "Grace",
        description: "Billing",
        notifyOnFinish: false,
        autoSpeak: true,
        // Runtime and secret state never belongs in a profile version or its preview.
        modelId: "private-model",
        webhookUrl: "https://secret.example",
      },
      reason: "Name change",
      createdAt: "2026-10-01T00:00:00Z",
    },
  ],
} as unknown as Bot;

const { configHistory: _history, configRevision: _revision, ...bot } = detail;

let host: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  i18n.loadAndActivate({ locale: "en", messages: {} });
  for (const call of Object.values(api)) call.mockReset();
  api.list.mockResolvedValue([bot]);
  api.get.mockResolvedValue(detail);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <ConfigHistory bot={bot} />
        <Roster />
      </QueryClientProvider>,
    ),
  );
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function openHistory() {
  const trigger = await vi.waitFor(() => {
    const button = host.querySelector<HTMLButtonElement>("button");
    expect(button?.textContent).toContain("Profile history");
    return button!;
  });
  await act(async () => trigger.click());
  const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
  return dialog;
}

async function openVersion(dialog: HTMLElement) {
  const version = [...dialog.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("Name change"),
  )!;
  await act(async () => version.click());
}

it("previews only the safe profile fields that differ", async () => {
  const dialog = await openHistory();
  expect(dialog.getAttribute("aria-label")).toBe("Profile history");
  await openVersion(dialog);
  const preview = dialog.querySelector('[data-testid="bot-config-changes"]')!;
  expect(preview.textContent).toContain("Name");
  expect(preview.textContent).toContain("Ada");
  expect(preview.textContent).toContain("Grace");
  expect(preview.textContent).toContain("Notifications");
  expect(preview.textContent).toContain("Read replies aloud");
  // A field whose value did not change earns no row.
  expect(preview.textContent).not.toContain("Description");
  // Runtime and secret state is neither stored nor shown.
  expect(dialog.textContent).not.toContain("private-model");
  expect(dialog.textContent).not.toContain("secret.example");
});

it("restores with the revision the history was read at", async () => {
  const dialog = await openHistory();
  await openVersion(dialog);
  api.restoreConfig.mockResolvedValue({ ...detail, name: "Grace", configRevision: nextRevision });
  await act(async () =>
    [...dialog.querySelectorAll("button")]
      .find((button) => button.textContent === "Restore")!
      .click(),
  );
  expect(api.restoreConfig).toHaveBeenCalledWith({
    botId: "fixture",
    versionId: "version",
    expectedConfigRevision: revision,
  });
  expect(api.list).toHaveBeenCalledTimes(2);
});

it("explains a conflict and reloads the profile on request", async () => {
  const dialog = await openHistory();
  await openVersion(dialog);
  api.restoreConfig.mockRejectedValue(new ORPCError("CONFLICT", { message: "Profile changed" }));
  await act(async () =>
    [...dialog.querySelectorAll("button")]
      .find((button) => button.textContent === "Restore")!
      .click(),
  );
  const warning = await vi.waitFor(() => {
    const notice = dialog.querySelector('[role="status"]');
    expect(notice?.textContent).toContain("changed");
    return notice!;
  });
  expect(warning).not.toBeNull();
  expect(dialog.textContent).toContain("Reload");

  api.get.mockResolvedValue({
    ...detail,
    name: "Grace",
    configRevision: nextRevision,
    configHistory: [],
  });
  await act(async () =>
    [...dialog.querySelectorAll("button")]
      .find((button) => button.textContent === "Reload")!
      .click(),
  );
  await vi.waitFor(() => expect(api.get).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(host.textContent).not.toContain("Profile history"));
});

it("dates the history in the app language", async () => {
  i18n.loadAndActivate({ locale: "fr", messages: {} });
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <ConfigHistory bot={{ ...bot }} />
      </QueryClientProvider>,
    ),
  );
  const dialog = await openHistory();
  const created = new Date("2026-10-01T00:00:00Z");
  expect(dialog.textContent).toContain(created.toLocaleString("fr"));
  expect(created.toLocaleString("fr")).not.toBe(created.toLocaleString("en"));
});

it("shows nothing when the bot has no profile history", async () => {
  api.get.mockResolvedValue({ ...detail, configHistory: [] });
  await act(async () => queryClient.resetQueries());
  await vi.waitFor(() => expect(host.textContent).not.toContain("Profile history"));
});
