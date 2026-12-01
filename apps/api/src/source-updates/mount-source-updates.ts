import type { ThreadEvents } from "@rakazo/db";
import { accountPreferencesChangesScope } from "@rakazo/db";
import type { Hono } from "hono";
import { mountSourceUpdateInternalRoutes } from "./source-update-internal-routes.js";
import type { SourceUpdateModelDeps } from "./source-update-model.js";
import { completeSourceUpdateTask, sourceUpdateOwnerId } from "./source-update-model.js";

/** What the source updater on this host asks of the API: model replies and change signals. */
export function mountSourceUpdates(
  app: Hono,
  token: string | undefined,
  deps: SourceUpdateModelDeps & { events: Pick<ThreadEvents, "publishSpaceChange"> },
) {
  mountSourceUpdateInternalRoutes(app, {
    token,
    handlers: token
      ? {
          complete: (task, prompt) => completeSourceUpdateTask(deps, task, prompt),
          changed: async () => {
            const ownerId = await sourceUpdateOwnerId(deps.prisma);
            if (!ownerId) return;
            await deps.events.publishSpaceChange?.(
              accountPreferencesChangesScope(ownerId),
              "sourceUpdates",
            );
          },
        }
      : undefined,
  });
}
