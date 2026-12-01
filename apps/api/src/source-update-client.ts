import type {
  SourceUpdatePreview,
  SourceUpdateRun,
  SourceUpdateSchedule,
  SourceUpdateState,
} from "@rakazo/contracts";
import {
  SourceUpdatePreviewSchema,
  SourceUpdateRunSchema,
  SourceUpdateStateSchema,
} from "@rakazo/contracts";
import { getLogger } from "@rakazo/logging";

export interface SourceUpdatesGateway {
  state(): Promise<SourceUpdateState>;
  check(): Promise<SourceUpdatePreview>;
  apply(input: {
    currentCommit: string;
    targetCommit: string;
    forkCommit?: string;
  }): Promise<SourceUpdateRun>;
  setSchedule(schedule: SourceUpdateSchedule): Promise<SourceUpdateState>;
}

export function createOptionalSourceUpdatesGateway(
  token: string | undefined,
): SourceUpdatesGateway | undefined {
  return token ? createSourceUpdatesGateway({ token }) : undefined;
}

export function createSourceUpdatesGateway(deps: {
  token: string;
  fetch?: typeof fetch;
  baseUrl?: string;
}): SourceUpdatesGateway {
  const request = deps.fetch ?? fetch;
  const baseUrl = deps.baseUrl ?? "http://127.0.0.1:7093";

  return {
    async state() {
      return SourceUpdateStateSchema.parse(await call("/source/state", { method: "GET" }, 10_000));
    },
    async check() {
      try {
        // Under the five minutes Node waits for a response to begin.
        return SourceUpdatePreviewSchema.parse(
          await call("/source/check", { method: "POST" }, 280_000),
        );
      } catch (error) {
        getLogger().warn("source update check failed", { error });
        return unavailablePreview(
          "The source updater did not answer. Check that its service is running.",
        );
      }
    },
    async apply(input) {
      // The updater accepts the run and answers at once; progress arrives as state changes.
      return SourceUpdateRunSchema.parse(
        await call("/source/apply", { method: "POST", body: JSON.stringify(input) }, 30_000),
      );
    },
    async setSchedule(schedule) {
      return SourceUpdateStateSchema.parse(
        await call("/source/schedule", { method: "POST", body: JSON.stringify(schedule) }, 10_000),
      );
    },
  };

  async function call(path: string, init: RequestInit, timeoutMs: number): Promise<unknown> {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${deps.token}`);
    if (init.body) headers.set("content-type", "application/json");
    const response = await request(`${baseUrl}${path}`, {
      ...init,
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      throw new Error(`The source updater request failed (${response.status}).`);
    }
    return response.json();
  }
}

function unavailablePreview(reason: string): SourceUpdatePreview {
  return {
    status: "unavailable",
    reason,
    currentCommit: null,
    targetCommit: null,
    branch: null,
    changedPaths: [],
    conflictingPaths: [],
    commits: [],
    commitCount: 0,
    changedFiles: [],
    fileCount: 0,
  };
}
