import { Trans, useLingui } from "@lingui/react/macro";
import { ORPCError } from "@orpc/client";
import type { Bot, BotConfigSnapshot, ListedBot } from "@rakazo/contracts";
import { Button, Disclosure, toast } from "@rakazo/ui-web";
import { Popover, PopoverContent, PopoverTrigger } from "@rakazo/ui-web/components/ui/popover";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { History } from "lucide-react";
import { useState } from "react";
import { Notice } from "../../../components/Notice";
import { useSave, useSpaceQueries } from "../../../lib/query/query";

type Change = { kind: "restore"; versionId: string } | { kind: "reload" };

/** The profile fields a version may restore; never credentials or runtime state. */
type Profile = BotConfigSnapshot;

/**
 * The bot's profile versions: the safe settings a later save replaced, with the changed
 * fields shown before one is put back. Kept beside the instructions history so the two
 * histories read the same way.
 */
export function ConfigHistory({ bot }: { bot: ListedBot }) {
  const { i18n, t } = useLingui();
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  const detailOptions = queries.bots.get.queryOptions({ input: { botId: bot.id } });
  const { data: detail } = useQuery({ ...detailOptions, refetchOnMount: false });
  const history = detail?.configHistory;
  const revision = detail?.configRevision;
  const [previousBot, setPreviousBot] = useState(bot);
  const [current, setCurrent] = useState<Profile>(bot);
  if (bot !== previousBot) {
    setPreviousBot(bot);
    setCurrent(bot);
  }
  const [conflict, setConflict] = useState(false);
  const change = useSave<Change, Bot>({
    save: (input, rpc) =>
      input.kind === "reload"
        ? rpc.bots.get({ botId: bot.id })
        : rpc.bots.restoreConfig({
            botId: bot.id,
            versionId: input.versionId,
            expectedConfigRevision: revision!,
          }),
    stale: (input) => (input.kind === "reload" ? [] : [queries.bots.list.key()]),
    failed: t`Could not restore profile`,
    onSaved: async (updated, input) => {
      await queryClient.cancelQueries({ queryKey: detailOptions.queryKey });
      queryClient.setQueryData(detailOptions.queryKey, updated);
      setConflict(false);
      setCurrent(updated);
      if (input.kind === "restore") toast.success(t`Profile restored`);
    },
    onFailed: (error) => {
      if (error instanceof ORPCError && error.code === "CONFLICT") setConflict(true);
    },
  });
  const pending = change.pending;
  if (!history?.length || !revision) return null;
  const onOff = (value: boolean) => (value ? t`On` : t`Off`);
  return (
    <div className="flex min-h-12 items-center" data-testid="bot-config-history">
      <Popover>
        <PopoverTrigger
          render={
            <Button
              variant="ghost"
              size="sm"
              className="gap-1.5 px-2 text-muted-foreground"
              aria-label={t`Profile history`}
              title={t`Profile history`}
            />
          }
        >
          <History className="size-4" strokeWidth={1.75} />
          <Trans>Profile history</Trans>
        </PopoverTrigger>
        <PopoverContent
          align="start"
          className="max-h-96 w-80 overflow-y-auto"
          aria-label={t`Profile history`}
        >
          {history.map((version) => {
            const fields = [
              {
                label: t`Name`,
                before: current.name || t`Not set`,
                after: version.config.name || t`Not set`,
              },
              {
                label: t`Description`,
                before: current.description || t`Not set`,
                after: version.config.description || t`Not set`,
              },
              {
                label: t`Notifications`,
                before: onOff(current.notifyOnFinish),
                after: onOff(version.config.notifyOnFinish),
              },
              {
                label: t`Read replies aloud`,
                before: onOff(current.autoSpeak),
                after: onOff(version.config.autoSpeak),
              },
            ].filter((field) => field.before !== field.after);
            return (
              <div key={version.id} className="mt-2 text-body">
                <Disclosure
                  summary={
                    <span className="inline-flex flex-wrap gap-x-2">
                      <span>{new Date(version.createdAt).toLocaleString(i18n.locale || "en")}</span>
                      <span className="text-muted-foreground">{version.reason}</span>
                    </span>
                  }
                >
                  {fields.length ? (
                    <dl className="space-y-2 py-1" data-testid="bot-config-changes">
                      {fields.map((field) => (
                        <div key={field.label}>
                          <dt className="text-label text-muted-foreground">{field.label}</dt>
                          <dd className="text-body-sm">
                            <span className="text-muted-foreground">{field.before}</span>
                            <span aria-hidden className="mx-1 text-muted-foreground">
                              →
                            </span>
                            <span>{field.after}</span>
                          </dd>
                        </div>
                      ))}
                    </dl>
                  ) : (
                    <p className="py-1 text-body-sm text-muted-foreground">
                      <Trans>No changes</Trans>
                    </p>
                  )}
                  {fields.length ? (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={pending}
                      onClick={() => change.run({ kind: "restore", versionId: version.id })}
                    >
                      <Trans>Restore</Trans>
                    </Button>
                  ) : null}
                </Disclosure>
              </div>
            );
          })}
          {conflict ? (
            <div className="mt-3 space-y-2">
              <Notice tone="warning">
                <Trans>This profile changed since it was read. Reload to compare again.</Trans>
              </Notice>
              <Button
                variant="outline"
                size="sm"
                disabled={pending}
                onClick={() => change.run({ kind: "reload" })}
              >
                <Trans>Reload</Trans>
              </Button>
            </div>
          ) : null}
        </PopoverContent>
      </Popover>
    </div>
  );
}
