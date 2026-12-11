import type { ThreadEvents } from "@rakazo/db";
import { accountPreferencesChangesScope } from "@rakazo/db";
import type { Hono } from "hono";
import type { SourceUpdatesGateway } from "../source-update-client.js";
import { createOptionalSourceUpdatesGateway } from "../source-update-client.js";
import { mountSourceUpdateInternalRoutes } from "./source-update-internal-routes.js";
import type { SourceUpdateModelDeps } from "./source-update-model.js";
import { completeSourceUpdateTask, sourceUpdateOwnerId } from "./source-update-model.js";

/**
 * The app's source updater: the client the settings screens read, and the routes the updater on
 * this host calls. The router's procedures read the client when they answer, so it can be filled
 * after the router exists, where the routes are mounted.
 */
export function mountAppSourceUpdates(
  app: Hono,
  routerDeps: { sourceUpdates?: SourceUpdatesGateway },
  env: { sourceUpdaterToken: string | undefined },
  deps: Omit<SourceUpdateModelDeps, "resolveModel"> & {
    events: Pick<ThreadEvents, "publishSpaceChange">;
    executor: { resolveModel: SourceUpdateModelDeps["resolveModel"] };
  },
) {
  const token = env.sourceUpdaterToken;
  routerDeps.sourceUpdates = createOptionalSourceUpdatesGateway(token);
  const { executor, ...modelDeps } = deps;
  mountSourceUpdates(app, token, { ...modelDeps, resolveModel: executor.resolveModel });
}

/** What the source updater on this host asks of the API: model replies and change signals. */
function mountSourceUpdates(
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
