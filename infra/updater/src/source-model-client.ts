import { bestEffort } from "@rakazo/logging";

export type SourceModelTask = "resolve" | "repair" | "digest";

export type SourceModelReply = { ok: true; text: string } | { ok: false; reason: string };

/** The deployment owner's connected model, reached through the API. */
export interface SourceModel {
  complete(task: SourceModelTask, prompt: string): Promise<SourceModelReply>;
}

/** Stays under the five minutes Node waits for a response to begin. */
const MODEL_TIMEOUT_MS = 270_000;
const NOTIFY_TIMEOUT_MS = 5_000;

export function createSourceApiClient(options: {
  baseUrl: string;
  token: string;
  fetch?: typeof fetch;
}): SourceModel & { changed(): Promise<void> } {
  const request = options.fetch ?? fetch;
  const post = (route: string, body: unknown, timeoutMs: number) =>
    request(`${options.baseUrl}/internal/source-update/${route}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${options.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  return {
    async complete(task, prompt) {
      try {
        const response = await post("model", { task, prompt }, MODEL_TIMEOUT_MS);
        const body = (await response.json()) as { text?: unknown; error?: unknown };
        if (response.ok && typeof body.text === "string") return { ok: true, text: body.text };
        return {
          ok: false,
          reason: typeof body.error === "string" ? body.error : "the model request failed",
        };
      } catch {
        return { ok: false, reason: "the model could not be reached" };
      }
    },
    /** Tells open apps to read the update status again. The API is down during a restart. */
    async changed() {
      await bestEffort(
        "signal a source update change",
        post("changed", {}, NOTIFY_TIMEOUT_MS).then(async (response) => {
          await response.body?.cancel();
        }),
      );
    },
  };
}
