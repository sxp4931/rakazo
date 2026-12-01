import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import type {
  SourceUpdateDigest,
  SourceUpdatePreview,
  SourceUpdateRun,
  SourceUpdateSchedule,
  SourceUpdateState,
} from "@rakazo/contracts";
import { Button, Input, SectionHeading, Switch } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useSave, useSpaceQueries } from "../lib/query/query";

export function SourceUpdates() {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  // The server signals every change, including when it is back after a restart.
  const status = useQuery({
    ...queries.sourceUpdates.state.queryOptions(),
    refetchOnWindowFocus: "always",
  });
  const stale = [queries.sourceUpdates.state.queryKey()];
  const [preview, setPreview] = useState<SourceUpdatePreview | null>(null);
  const check = useSave({
    save: (_input: undefined, rpc) => rpc.sourceUpdates.check(),
    stale,
    onSaved: setPreview,
  });
  const install = useSave({
    save: (input: { currentCommit: string; targetCommit: string; forkCommit?: string }, rpc) =>
      rpc.sourceUpdates.apply(input),
    stale,
  });
  const state = status.data;
  const running = state?.running === true;
  const busy = check.pending || install.pending || running;

  function installReviewed(reviewed: SourceUpdatePreview) {
    const { currentCommit, targetCommit, forkCommit } = reviewed;
    if (!currentCommit || !targetCommit) return;
    setPreview(null);
    install.run({ currentCommit, targetCommit, ...(forkCommit ? { forkCommit } : {}) });
  }

  return (
    <section
      data-testid="source-update-settings"
      className="mt-5 rounded-xl border border-border px-4 py-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SectionHeading>
          <Trans>Source updates</Trans>
        </SectionHeading>
        <Button
          variant="outline"
          disabled={busy}
          onClick={() => {
            setPreview(null);
            check.run(undefined);
          }}
        >
          {check.pending ? <Trans>Checking…</Trans> : <Trans>Check for updates</Trans>}
        </Button>
      </div>

      {running && state.lastRun ? (
        <p role="status" className="mt-3 text-body text-muted-foreground">
          <Stage stage={state.lastRun.stage} />
        </p>
      ) : state?.lastRun && !preview ? (
        <LastRun run={state.lastRun} />
      ) : null}

      {status.isError && !state ? (
        <p role="alert" className="mt-3 text-body text-destructive">
          {t`Could not load update status.`}
        </p>
      ) : null}
      {check.error ? (
        <p role="alert" className="mt-3 text-body text-destructive">
          {t`Could not check for updates. Try again.`}
        </p>
      ) : null}
      {install.error ? (
        <p role="alert" className="mt-3 text-body text-destructive">
          {t`Could not start the update. Check again.`}
        </p>
      ) : null}

      {preview && !running ? <Preview preview={preview} /> : null}
      {preview?.status === "available" && !running ? (
        <div className="mt-3 flex justify-end">
          <Button disabled={busy} onClick={() => installReviewed(preview)}>
            <Trans>Install update</Trans>
          </Button>
        </div>
      ) : null}

      {state?.schedule ? <AutoUpdate state={state} schedule={state.schedule} /> : null}
      {state?.digest ? <PastWeek digest={state.digest} /> : null}
    </section>
  );
}

function Stage({ stage }: { stage: string }) {
  if (stage === "checking") return <Trans>Checking changes…</Trans>;
  if (stage === "merge") return <Trans>Merging with your changes…</Trans>;
  if (stage === "test") return <Trans>Testing the merged version…</Trans>;
  if (stage === "backup") return <Trans>Backing up…</Trans>;
  if (stage === "restart" || stage === "health") return <Trans>Restarting…</Trans>;
  if (stage === "rolled-back") return <Trans>Restoring the previous version…</Trans>;
  return <Trans>Installing update…</Trans>;
}

function LastRun({ run }: { run: SourceUpdateRun }) {
  const { t } = useLingui();
  const merged = run.resolvedPaths ?? [];
  const mergedCount = t`${plural(merged.length, {
    one: "# file merged automatically",
    other: "# files merged automatically",
  })}`;
  return (
    <div role={run.ok ? "status" : "alert"} className="mt-3 text-body text-muted-foreground">
      <p>{run.ok ? t`Update complete.` : (run.error ?? t`The update failed.`)}</p>
      {run.recovery ? <p className="mt-1">{run.recovery}</p> : null}
      {run.ok && merged.length > 0 ? (
        <details className="mt-1">
          <summary className="cursor-pointer">{mergedCount}</summary>
          <PathList paths={merged} />
        </details>
      ) : null}
    </div>
  );
}

function AutoUpdate({
  state,
  schedule,
}: {
  state: SourceUpdateState;
  schedule: SourceUpdateSchedule;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const save = useSave({
    save: (next: SourceUpdateSchedule, rpc) => rpc.sourceUpdates.setSchedule(next),
    stale: [queries.sourceUpdates.state.queryKey()],
  });
  // The time means this person's own clock, whatever zone the server runs in.
  const timeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
  const last = state.lastScheduled;
  const next = state.nextRunAt ? formatWhen(state.nextRunAt) : null;

  return (
    <div className="mt-4 flex flex-col gap-2 border-t border-border pt-4 text-body">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-foreground">
          <Trans>Update automatically every day</Trans>
        </span>
        <div className="flex items-center gap-3">
          {schedule.enabled ? (
            <Input
              key={schedule.time}
              type="time"
              className="w-auto"
              aria-label={t`Daily update time`}
              defaultValue={schedule.time}
              disabled={save.pending}
              onBlur={(event) => {
                const time = event.currentTarget.value;
                if (time && time !== schedule.time) {
                  save.run({ enabled: true, time, timeZone: timeZone() });
                }
              }}
            />
          ) : null}
          <Switch
            aria-label={t`Update automatically every day`}
            checked={schedule.enabled}
            disabled={save.pending}
            onCheckedChange={(enabled) =>
              save.run({ enabled, time: schedule.time, timeZone: timeZone() })
            }
          />
        </div>
      </div>
      {schedule.enabled && next ? (
        <p className="text-muted-foreground">{t`Next update: ${next}`}</p>
      ) : null}
      {schedule.enabled && last?.outcome === "blocked" ? (
        <p role="alert" className="text-destructive">
          {last.reason ?? t`The last automatic update could not run.`}
        </p>
      ) : schedule.enabled && last?.outcome === "up-to-date" ? (
        <p className="text-muted-foreground">{t`Already up to date on ${formatWhen(last.at)}`}</p>
      ) : null}
      {save.error ? (
        <p role="alert" className="text-destructive">
          {t`Could not save`}
        </p>
      ) : null}
    </div>
  );
}

function PastWeek({ digest }: { digest: SourceUpdateDigest }) {
  const { t } = useLingui();
  const changes = t`${plural(digest.commitCount, { one: "# change", other: "# changes" })}`;
  const pending = t`${plural(digest.pendingCount, {
    one: "# not installed yet",
    other: "# not installed yet",
  })}`;
  return (
    <div
      data-testid="source-update-digest"
      className="mt-4 flex flex-col gap-2 border-t border-border pt-4 text-body"
    >
      <SectionHeading>
        <Trans>New in the past 7 days</Trans>
      </SectionHeading>
      {digest.commitCount === 0 ? (
        <p className="text-muted-foreground">
          <Trans>No official changes.</Trans>
        </p>
      ) : (
        <>
          {digest.summary ? (
            <p className="whitespace-pre-line text-foreground">{digest.summary}</p>
          ) : (
            <ul className="list-disc space-y-1 pl-5 text-foreground">
              {digest.commits.slice(0, 5).map(({ commit, subject }) => (
                <li key={commit}>{subject}</li>
              ))}
            </ul>
          )}
          <details className="text-muted-foreground">
            <summary className="cursor-pointer">
              {digest.pendingCount > 0 ? `${changes}, ${pending}` : changes}
            </summary>
            <ul className="mt-2 flex list-disc flex-col gap-1 pl-5">
              {digest.commits.map(({ commit, subject, installed }) => (
                <li key={commit}>
                  {subject}
                  {installed ? null : (
                    <span className="ml-2 text-label">
                      <Trans>Not installed</Trans>
                    </span>
                  )}
                </li>
              ))}
            </ul>
          </details>
        </>
      )}
    </div>
  );
}

function formatWhen(value: string): string {
  return new Date(value).toLocaleString(undefined, {
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
  });
}

function PathList({ paths, className = "" }: { paths: string[]; className?: string }) {
  return (
    <ul className={`mt-1 flex list-disc flex-col gap-1 pl-5 ${className}`}>
      {paths.map((path) => (
        <li key={path} className="break-all font-mono text-label">
          {path}
        </li>
      ))}
    </ul>
  );
}

function Preview({ preview }: { preview: SourceUpdatePreview }) {
  const { t } = useLingui();
  const commitCount = t`${plural(preview.commitCount, {
    one: "# commit",
    other: "# commits",
  })}`;
  const fileCount = t`${plural(preview.fileCount, {
    one: "# file changed",
    other: "# files changed",
  })}`;
  const overlap = t`${plural(preview.conflictingPaths.length, {
    one: "# file overlaps your changes. It will be merged and tested before installing.",
    other: "# files overlap your changes. They will be merged and tested before installing.",
  })}`;
  const changedFiles =
    preview.changedFiles.length > 0 ? preview.changedFiles : preview.changedPaths;

  return (
    <div className="mt-3 flex flex-col gap-3 text-body">
      {preview.status === "up-to-date" ? (
        <p role="status" className="text-muted-foreground">
          <Trans>Rakazo is up to date.</Trans>
        </p>
      ) : preview.status === "conflict" ? (
        <p role="alert" className="text-destructive">
          {preview.reason ?? t`This update has conflicts and cannot be applied.`}
        </p>
      ) : preview.status === "running" ? (
        <p role="status" className="text-muted-foreground">
          <Trans>The update is in progress.</Trans>
        </p>
      ) : preview.status !== "available" ? (
        <p role="status" className="text-muted-foreground">
          {preview.reason ??
            (preview.status === "dirty"
              ? t`Local source changes must be resolved before updating.`
              : t`Official source updates are unavailable.`)}
        </p>
      ) : (
        <p role="status" className="text-foreground">
          {preview.conflictingPaths.length > 0 ? overlap : t`Update ready: ${commitCount}`}
        </p>
      )}

      {preview.commitCount > 0 || preview.fileCount > 0 ? (
        <details className="rounded-lg border border-border px-3 py-2">
          <summary className="cursor-pointer font-medium text-foreground">
            <Trans>Review changes</Trans>
          </summary>
          <div className="mt-3 flex flex-col gap-3 text-muted-foreground">
            <div>
              <p>{preview.commitCount > 0 ? commitCount : t`No commits`}</p>
              {preview.fileCount > 0 ? <p>{fileCount}</p> : null}
            </div>
            {preview.conflictingPaths.length > 0 ? (
              <div>
                <p className="font-medium text-foreground">
                  <Trans>Overlapping files</Trans>
                </p>
                <PathList paths={preview.conflictingPaths} />
              </div>
            ) : null}
            {preview.commits.length > 0 ? (
              <ul className="flex list-disc flex-col gap-1 pl-5">
                {preview.commits.map((commit) => (
                  <li key={commit.commit}>{commit.subject}</li>
                ))}
              </ul>
            ) : null}
            {changedFiles.length > 0 ? (
              <div>
                <p className="font-medium text-foreground">
                  <Trans>Changed files</Trans>
                </p>
                <PathList paths={changedFiles} />
              </div>
            ) : null}
          </div>
        </details>
      ) : null}
    </div>
  );
}
