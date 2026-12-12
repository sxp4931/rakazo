import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  SourceUpdateDigest,
  SourceUpdateRun,
  SourceUpdateSchedule,
  SourceUpdateScheduledResult,
  SourceUpdateState,
} from "@rakazo/contracts";
import {
  SourceUpdateDigestSchema,
  SourceUpdateRunSchema,
  SourceUpdateScheduledResultSchema,
  SourceUpdateScheduleSchema,
} from "@rakazo/contracts";
import { isGitCommit, nextCronDate, OFFICIAL_REPO_URL } from "@rakazo/core";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { CommandResult } from "./index.js";
import { createSourceUpdaterCommandRunner, safePnpmEnvironment } from "./source-command-runner.js";
import { collectDigest } from "./source-digest.js";
import { digestPrompt } from "./source-digest.prompt.js";
import type { Git } from "./source-git.js";
import { withDetail } from "./source-git.js";
import type { MergeContext } from "./source-merge.js";
import { mergeSources, repairLockfile, repairMerge } from "./source-merge.js";
import type { SourceModel } from "./source-model-client.js";
import {
  inspectCheckout,
  localChanges,
  planUpdate,
  previewConflicts,
  unavailable,
  withCandidate,
} from "./source-plan.js";
import { PNPM_TIMEOUT_MS, turboArgs, validateCandidate } from "./source-validate.js";

export { createSourceUpdaterCommandRunner } from "./source-command-runner.js";
export { isPreservedRuntimePath } from "./source-git.js";

const GIT_TIMEOUT_MS = 3 * 60_000;
const BACKUP_TIMEOUT_MS = 15 * 60_000;
const DEFAULT_UPDATE_BRANCH = "main";
const REPAIR_ROUNDS = 2;
const KEPT_BUNDLES = 3;
const DEFAULT_SCHEDULE: SourceUpdateSchedule = { enabled: false, time: "06:00", timeZone: "UTC" };

export type SourceUpdateCommand =
  | "git"
  | "pnpm"
  | "backup"
  | "restart"
  | "health"
  | "reload-helper";

export type SourceUpdateCommandRunner = (
  command: SourceUpdateCommand,
  args: string[],
  options: {
    cwd: string;
    timeoutMs: number;
    env?: Record<string, string>;
  },
) => Promise<CommandResult>;

export interface SourceUpdateCandidate {
  status: "unavailable" | "dirty" | "up-to-date" | "available" | "conflict" | "running";
  reason: string | null;
  currentCommit: string | null;
  targetCommit: string | null;
  branch: string | null;
  changedPaths: string[];
  conflictingPaths: string[];
  commits: Array<{ commit: string; subject: string }>;
  commitCount: number;
  changedFiles: string[];
  fileCount: number;
  forkCommit?: string;
}

export interface SourceUpdaterConfig {
  deployDir: string;
  statePath: string;
  backupDir?: string;
  /** Where temporary candidate checkouts are built. It needs room for a full install. */
  workDir?: string;
  officialRepoUrl?: string;
  branch?: string;
  /** Opt-in branch in the checkout's origin. Its contents are trusted deployment source. */
  forkBranch?: string;
  run?: SourceUpdateCommandRunner;
  /** Merges conflicting changes and writes the weekly summary. */
  model?: SourceModel;
  onChange?: () => void;
  now?: () => Date;
}

export interface ReviewedRevision {
  currentCommit: string;
  targetCommit: string;
  forkCommit?: string;
}

export function createSourceUpdater(config: SourceUpdaterConfig) {
  const run = config.run ?? createSourceUpdaterCommandRunner(process.env);
  const now = config.now ?? (() => new Date());
  const repoUrl = config.officialRepoUrl ?? OFFICIAL_REPO_URL;
  const branch = config.branch ?? DEFAULT_UPDATE_BRANCH;
  const forkRef = config.forkBranch ? `refs/heads/${config.forkBranch}` : undefined;
  const workDir = config.workDir ?? os.tmpdir();
  let running = false;
  let lastRun: SourceUpdateRun | null = null;
  let schedule = DEFAULT_SCHEDULE;
  /** The next daily run is the first matching time after this. */
  let scheduleAnchor = now().toISOString();
  let lastScheduled: SourceUpdateScheduledResult | null = null;
  let digest: SourceUpdateDigest | null = null;
  let summarizing: Promise<void> | null = null;
  let background: Promise<unknown> = Promise.resolve();
  let writes: Promise<void> = Promise.resolve();

  function nextRunAt(): Date | null {
    if (!schedule.enabled) return null;
    const [hour, minute] = schedule.time.split(":").map(Number);
    return nextCronDate(`${minute} ${hour} * * *`, new Date(scheduleAnchor), schedule.timeZone);
  }

  function state(): SourceUpdateState {
    return {
      running,
      lastRun,
      schedule,
      nextRunAt: nextRunAt()?.toISOString() ?? null,
      lastScheduled,
      digest,
    };
  }

  async function check(): Promise<SourceUpdateCandidate> {
    if (running) return unavailable("An update is already running.", { status: "running" });
    return preview();
  }

  async function preview(): Promise<SourceUpdateCandidate> {
    const checkout = await inspectCheckout(config.deployDir, git);
    if (!checkout.ok) {
      await bestEffort("invalidate the source update digest", invalidateDigest());
      return checkout.preview;
    }
    try {
      return await withCandidate(candidateOptions(), async (_directory, candidateGit) => {
        const plan = await planFor(candidateGit, checkout);
        let result = plan.preview;
        if (result.status === "available") {
          result = await previewConflicts(candidateGit, plan, config.model !== undefined);
          if (result.status === "unavailable") {
            await invalidateDigest();
            return result;
          }
        }
        // A verified plan keeps its counts even when the update itself is blocked, such as by a
        // shallow backup; officialHead is only set once the comparison was proven.
        if (plan.officialHead) {
          await refreshDigest(candidateGit, plan.officialHead, checkout.currentCommit);
        } else {
          await invalidateDigest();
        }
        return result;
      });
    } catch (error) {
      await bestEffort("invalidate the source update digest", invalidateDigest());
      getLogger().error("source update check failed", error);
      return unavailable(
        withDetail("The update check failed.", error instanceof Error ? error.message : ""),
        { currentCommit: checkout.currentCommit, branch: checkout.branch },
      );
    }
  }

  function planFor(
    candidateGit: Git,
    checkout: Extract<Awaited<ReturnType<typeof inspectCheckout>>, { ok: true }>,
    pinned?: { targetCommit: string; forkCommit?: string },
  ) {
    return planUpdate({
      git: candidateGit,
      liveGit: git,
      checkout,
      repoUrl,
      branch,
      forkRef,
      pinned,
    });
  }

  function candidateOptions() {
    return {
      deployDir: config.deployDir,
      workDir,
      git: (cwd: string, args: string[]) => run("git", args, { cwd, timeoutMs: GIT_TIMEOUT_MS }),
    };
  }

  async function refreshDigest(candidateGit: Git, head: string, installed: string) {
    const collected = await collectDigest(candidateGit, {
      head,
      installed,
      previous: digest,
      now: now(),
    });
    if (!collected) {
      await invalidateDigest();
      return;
    }
    digest = collected.digest;
    await persist();
    const { model } = config;
    if (digest.summary || digest.commitCount === 0 || !model || summarizing) return;
    // The summary takes a while, so a check does not wait for it.
    summarizing = (async () => {
      const reply = await model.complete(
        "digest",
        digestPrompt(collected.subjects, collected.digest.commitCount),
      );
      if (reply.ok && reply.text.trim() && digest?.headCommit === head) {
        digest = { ...digest, summary: reply.text.trim().slice(0, 4_000) };
        await persist();
      }
    })()
      .catch((error: unknown) => getLogger().warn("weekly update summary failed", { error }))
      .finally(() => {
        summarizing = null;
      });
  }

  /** Stale counts must not outlive a check that could not compare the source histories. */
  async function invalidateDigest() {
    if (digest === null) return;
    digest = null;
    await persist();
  }

  /** Accepts a reviewed update and runs it; `done` settles when the run has finished. */
  function begin(input: ReviewedRevision, trigger: "manual" | "scheduled") {
    if (running) throw new Error("An update is already running.");
    if (
      !isGitCommit(input.currentCommit) ||
      !isGitCommit(input.targetCommit) ||
      (input.forkCommit !== undefined && !isGitCommit(input.forkCommit))
    ) {
      throw new Error("The reviewed source revision is invalid.");
    }
    running = true;
    const record: SourceUpdateRun = {
      startedAt: now().toISOString(),
      finishedAt: null,
      ok: false,
      currentCommit: input.currentCommit,
      targetCommit: input.targetCommit,
      ...(input.forkCommit ? { forkCommit: input.forkCommit } : {}),
      stage: "checking",
      error: null,
      recovery: null,
      trigger,
    };
    lastRun = record;
    const done = execute(record, input);
    background = done.catch((error: unknown) =>
      getLogger().error("source update run failed", error),
    );
    return { accepted: { ...record }, done };
  }

  async function execute(record: SourceUpdateRun, input: ReviewedRevision) {
    const progress = { sourceBackup: false, dataBackup: false };
    let forkUrl: string | undefined;
    try {
      await persist();
      const checkout = await inspectCheckout(config.deployDir, git);
      if (!checkout.ok) throw new Error(checkout.preview.reason ?? "The checkout is unavailable.");
      if (checkout.currentCommit !== input.currentCommit) {
        throw new Error("The checkout changed after review. Check again.");
      }
      await withCandidate(candidateOptions(), async (directory, candidateGit) => {
        const plan = await planFor(candidateGit, checkout, input);
        if (plan.preview.status !== "available") {
          throw new Error(plan.preview.reason ?? "There is nothing new to install. Check again.");
        }
        forkUrl = plan.forkUrl;
        const mergeCommit = await prepare(record, directory, candidateGit, plan.sources);
        await backUp(record, input.currentCommit, progress);
        await activate(record, input.currentCommit, directory, mergeCommit);
      });
      record.ok = true;
      if (digest?.headCommit === record.targetCommit) {
        digest = {
          ...digest,
          pendingCount: 0,
          commits: digest.commits.map((commit) => ({ ...commit, installed: true })),
        };
      }
      await syncFork(record, forkUrl);
    } catch (error) {
      record.ok = false;
      record.error = (error instanceof Error ? error.message : "The source update failed.").slice(
        0,
        500,
      );
      await recoverFrom(record, progress);
    } finally {
      record.finishedAt = now().toISOString();
      running = false;
      lastRun = record;
      if (record.trigger === "scheduled") {
        recordScheduled(record.ok ? "updated" : "failed", record.error);
      }
      await persist();
    }

    if (record.ok) {
      // The completed run is on disk before the unprivileged service loads the new checkout.
      const reloaded = await run("reload-helper", [], {
        cwd: config.deployDir,
        timeoutMs: 120_000,
      });
      if (!reloaded.ok) {
        record.recovery ??=
          "The update completed; the source updater will reload after its next restart.";
        await persist();
      }
    }
    return record;
  }

  /** Merges and proves the update in the candidate checkout. */
  async function prepare(
    record: SourceUpdateRun,
    directory: string,
    candidateGit: Git,
    sources: Array<{ commit: string; fork: boolean }>,
  ): Promise<string> {
    await setStage(record, "merge");
    const checkedOut = await candidateGit(["checkout", "--detach", record.currentCommit]);
    if (!checkedOut.ok) {
      throw new Error(
        withDetail("A temporary review checkout could not be prepared.", checkedOut.output),
      );
    }
    const context: MergeContext = {
      directory,
      git: candidateGit,
      model: config.model,
      officialCommit: record.targetCommit,
      refreshLockfile: () =>
        run("pnpm", ["install", "--lockfile-only", "--no-frozen-lockfile"], {
          cwd: directory,
          timeoutMs: PNPM_TIMEOUT_MS,
          env: safePnpmEnvironment(process.env, false),
        }),
    };
    const merged = await mergeSources(context, sources);
    const resolved = new Set(merged.resolvedPaths);

    await setStage(record, "test");
    const validate = () =>
      validateCandidate({
        directory,
        deployDir: config.deployDir,
        git: candidateGit,
        officialCommit: record.targetCommit,
        run,
      });
    let failure = await validate();
    for (let round = 0; failure && round < REPAIR_ROUNDS; round += 1) {
      let repaired: string[] = [];
      if (failure.step === "install") {
        // Packages, which rewriting custom code cannot fix. A stale lockfile can be rebuilt.
        if (!failure.output.includes("ERR_PNPM_OUTDATED_LOCKFILE")) break;
        if (await repairLockfile(context)) repaired = ["pnpm-lock.yaml"];
      } else {
        repaired = await repairMerge(context, failure.output);
      }
      if (repaired.length === 0) break;
      for (const file of repaired) resolved.add(file);
      failure = await validate();
    }
    if (failure) throw new Error(failure.message);
    if (resolved.size > 0) record.resolvedPaths = [...resolved].slice(0, 100);
    const head = await candidateGit(["rev-parse", "HEAD"]);
    const mergeCommit = head.stdout.trim();
    if (!head.ok || !isGitCommit(mergeCommit)) {
      throw new Error("The isolated merge commit could not be verified.");
    }
    return mergeCommit;
  }

  async function backUp(
    record: SourceUpdateRun,
    current: string,
    progress: { sourceBackup: boolean; dataBackup: boolean },
  ) {
    await setStage(record, "backup");
    const backupDir =
      config.backupDir ?? path.join(config.deployDir, ".state", "source-update-backups");
    await mkdir(backupDir, { recursive: true, mode: 0o700 });
    const bundle = path.join(
      backupDir,
      `source-${now().getTime()}-${randomBytes(4).toString("hex")}.bundle`,
    );
    await assertHead(current);
    const created = await git(["bundle", "create", bundle, "HEAD"]);
    if (!created.ok) {
      throw new Error(withDetail("Could not create a source recovery bundle.", created.output));
    }
    const verified = await git(["bundle", "verify", bundle]);
    if (!verified.ok) {
      throw new Error(
        withDetail("The source recovery bundle could not be verified.", verified.output),
      );
    }
    progress.sourceBackup = true;
    await pruneBundles(backupDir);
    const database = await run("backup", [], {
      cwd: config.deployDir,
      timeoutMs: BACKUP_TIMEOUT_MS,
    });
    if (!database.ok) {
      throw new Error(
        withDetail("The database and data backup did not complete.", database.output),
      );
    }
    progress.dataBackup = true;
  }

  /** Each bundle holds the whole history, so old ones are removed before they fill the disk. */
  async function pruneBundles(backupDir: string) {
    const bundles = (await readdir(backupDir))
      .filter((file) => /^source-\d+-[0-9a-f]+\.bundle$/.test(file))
      .sort();
    for (const file of bundles.slice(0, -KEPT_BUNDLES)) {
      await rm(path.join(backupDir, file), { force: true });
    }
  }

  async function assertHead(expected: string) {
    const head = await git(["rev-parse", "HEAD"]);
    if (!head.ok || head.stdout.trim() !== expected) {
      throw new Error("The checkout changed after review. Check again before applying.");
    }
  }

  async function activate(
    record: SourceUpdateRun,
    current: string,
    directory: string,
    mergeCommit: string,
  ) {
    await assertHead(current);
    const changes = await localChanges(git);
    if (changes === null) {
      throw new Error(
        "The source checkout could not be read before activation. Check that the service account can read the Git index, then check again.",
      );
    }
    if (changes.length > 0 || (await git(["rev-parse", "--verify", "MERGE_HEAD"])).ok) {
      throw new Error(
        "The checkout changed during the candidate build. Review the local changes and check again.",
      );
    }
    const fetched = await git([
      "fetch",
      "--no-tags",
      "--no-recurse-submodules",
      "--",
      directory,
      "HEAD",
    ]);
    const imported = fetched.ok ? await git(["rev-parse", "FETCH_HEAD"]) : null;
    if (!imported?.ok || imported.stdout.trim() !== mergeCommit) {
      throw new Error(
        withDetail("The prepared source merge could not be imported safely.", fetched.output),
      );
    }
    // Saved before the checkout moves, so a crash from here on can be rolled back.
    record.mergeCommit = mergeCommit;
    await setStage(record, "merging");
    const advanced = await git([
      "merge",
      "--ff-only",
      "--no-overwrite-ignore",
      "--no-edit",
      mergeCommit,
    ]);
    if (!advanced.ok) {
      throw new Error(
        "The checkout changed during the candidate build. Review local changes and check again.",
      );
    }
    await assertHead(mergeCommit);
    const after = await localChanges(git);
    if (after === null) {
      throw new Error(
        "The source checkout could not be read after activation. Check that the service account can read the Git index, then check again.",
      );
    }
    if (after.length > 0) {
      throw new Error("Local files changed as the prepared source revision was activated.");
    }
    for (const [step, args] of [
      ["install", ["install", "--frozen-lockfile", "--prod=false"]],
      ["generate", ["db:generate"]],
      ["build", turboArgs("build")],
      ["migrate", ["db:migrate"]],
    ] as const) {
      await setStage(record, step);
      const result = await livePnpm([...args], step === "migrate");
      if (!result.ok) throw new Error(withDetail(`The ${step} step failed.`, result.output));
    }
    await setStage(record, "restart");
    const restarted = await run("restart", [], { cwd: config.deployDir, timeoutMs: 120_000 });
    if (!restarted.ok) {
      throw new Error(
        withDetail("The new source built, but services did not restart.", restarted.output),
      );
    }
    await setStage(record, "health");
    const healthy = await run("health", [], { cwd: config.deployDir, timeoutMs: 160_000 });
    if (!healthy.ok) {
      throw new Error(
        withDetail("The API did not become ready after the restart.", healthy.output),
      );
    }
  }

  function livePnpm(args: string[], includeDatabase = false) {
    return run("pnpm", args, {
      cwd: config.deployDir,
      timeoutMs: PNPM_TIMEOUT_MS,
      env: safePnpmEnvironment(process.env, includeDatabase),
    });
  }

  async function syncFork(record: SourceUpdateRun, forkUrl: string | undefined) {
    if (!forkRef || !forkUrl || !record.mergeCommit) return;
    let pushed: CommandResult | undefined;
    try {
      pushed = await git([
        "-c",
        "core.hooksPath=/dev/null",
        "push",
        "--",
        forkUrl,
        `${record.mergeCommit}:${forkRef}`,
      ]);
    } catch (error) {
      getLogger().warn("source update branch push failed", { error });
    }
    if (!pushed?.ok) {
      record.recovery = withDetail("Could not sync your update branch.", pushed?.output).slice(
        0,
        500,
      );
    }
  }

  /** Puts the previous version back if the failed run had already moved the live checkout. */
  async function recoverFrom(
    record: SourceUpdateRun,
    progress: { sourceBackup: boolean; dataBackup: boolean },
  ) {
    const unchanged = () => {
      delete record.mergeCommit;
      record.recovery = progress.dataBackup
        ? "The live source was not changed. The source bundle and database backup are available."
        : progress.sourceBackup
          ? "The live source was not changed. The source bundle remains available; the database backup did not complete."
          : "Nothing was changed.";
    };
    if (!record.mergeCommit) return unchanged();
    const head = await git(["rev-parse", "HEAD"]);
    if (head.ok && head.stdout.trim() === record.currentCommit) return unchanged();
    if (!head.ok || head.stdout.trim() !== record.mergeCommit) {
      record.stage = "recovery-failed";
      record.recovery =
        "The checkout moved during the update. The source bundle and database backup are available.";
      return;
    }
    await restore(record);
  }

  /** Returns the exact installed revision, rebuilds it and restarts. */
  async function restore(record: SourceUpdateRun) {
    const head = await git(["rev-parse", "HEAD"]);
    if (head.stdout.trim() !== record.currentCommit) {
      const reset = await git(["reset", "--keep", record.currentCommit]);
      if (!reset.ok) {
        record.stage = "recovery-failed";
        record.recovery = withDetail(
          "The source bundle and database backup are available; automatic source recovery failed.",
          reset.output,
        ).slice(0, 500);
        return;
      }
    }
    // A full disk may be why the update failed. Not saving the stage must not stop the rebuild.
    await bestEffort("save the rollback stage", setStage(record, "rolled-back"));
    let failed: CommandResult | undefined;
    for (const args of [
      ["install", "--frozen-lockfile", "--prod=false"],
      ["db:generate"],
      turboArgs("build"),
    ]) {
      const result = await livePnpm(args);
      if (!result.ok) {
        failed = result;
        break;
      }
    }
    for (const command of ["restart", "health"] as const) {
      if (failed) break;
      const result = await run(command, [], { cwd: config.deployDir, timeoutMs: 160_000 });
      if (!result.ok) failed = result;
    }
    record.recovery = failed
      ? withDetail(
          "The previous source was restored, but services may need a manual restart.",
          failed.output,
        ).slice(0, 500)
      : "The previous version was restored and services restarted. Database migrations are not reversed.";
  }

  function recordScheduled(outcome: SourceUpdateScheduledResult["outcome"], reason: string | null) {
    lastScheduled = { at: now().toISOString(), outcome, reason: reason?.slice(0, 500) ?? null };
  }

  async function runScheduled() {
    const found = await check();
    if (found.status === "running") return;
    if (found.status !== "available" || !found.currentCommit || !found.targetCommit) {
      recordScheduled(found.status === "up-to-date" ? "up-to-date" : "blocked", found.reason);
      await persist();
      return;
    }
    // A failed update is retried only once something about it has changed.
    if (
      lastRun &&
      !lastRun.ok &&
      lastRun.currentCommit === found.currentCommit &&
      lastRun.targetCommit === found.targetCommit &&
      lastRun.forkCommit === found.forkCommit
    ) {
      recordScheduled("failed", lastRun.error);
      await persist();
      return;
    }
    if (running) return;
    await begin(
      {
        currentCommit: found.currentCommit,
        targetCommit: found.targetCommit,
        ...(found.forkCommit ? { forkCommit: found.forkCommit } : {}),
      },
      "scheduled",
    ).done;
  }

  async function setStage(record: SourceUpdateRun, stage: string) {
    record.stage = stage;
    await persist();
  }

  function git(args: string[]) {
    return run("git", args, { cwd: config.deployDir, timeoutMs: GIT_TIMEOUT_MS });
  }

  /** Writes run one at a time, so an older snapshot never lands after a newer one. */
  function persist(): Promise<void> {
    const write = async () => {
      await mkdir(path.dirname(config.statePath), { recursive: true, mode: 0o700 });
      const temporary = `${config.statePath}.tmp-${randomBytes(4).toString("hex")}`;
      await writeFile(
        temporary,
        JSON.stringify({ running, lastRun, schedule, scheduleAnchor, lastScheduled, digest }),
        { mode: 0o600 },
      );
      await rename(temporary, config.statePath);
      config.onChange?.();
    };
    writes = writes.then(write, write);
    return writes;
  }

  async function loadState() {
    let saved: Record<string, unknown>;
    try {
      saved = JSON.parse(await readFile(config.statePath, "utf8")) as Record<string, unknown>;
    } catch {
      return;
    }
    lastRun = SourceUpdateRunSchema.nullable()
      .catch(null)
      .parse(saved.lastRun ?? null);
    schedule = SourceUpdateScheduleSchema.catch(DEFAULT_SCHEDULE).parse(saved.schedule);
    if (typeof saved.scheduleAnchor === "string" && Date.parse(saved.scheduleAnchor)) {
      scheduleAnchor = saved.scheduleAnchor;
    }
    lastScheduled = SourceUpdateScheduledResultSchema.nullable()
      .catch(null)
      .parse(saved.lastScheduled ?? null);
    digest = SourceUpdateDigestSchema.nullable()
      .catch(null)
      .parse(saved.digest ?? null);
    if (!saved.running || !lastRun || lastRun.finishedAt) return persist();
    // The service stopped in the middle of a run.
    const interrupted: SourceUpdateRun = {
      ...lastRun,
      ok: false,
      error: "The update service restarted before the run finished.",
    };
    lastRun = interrupted;
    const head = await git(["rev-parse", "HEAD"]);
    const activated =
      interrupted.mergeCommit &&
      [interrupted.mergeCommit, interrupted.currentCommit].includes(head.stdout.trim());
    if (!activated) {
      interrupted.stage = "interrupted";
      interrupted.finishedAt = now().toISOString();
      interrupted.recovery = "Check for updates again.";
      return persist();
    }
    // Stopping while the checkout moved can leave a mix of both versions, which must not be built.
    const changes = await localChanges(git);
    if (head.stdout.trim() === interrupted.currentCommit && changes?.length !== 0) {
      interrupted.stage = "recovery-failed";
      interrupted.finishedAt = now().toISOString();
      interrupted.recovery =
        "The checkout was left partly updated, so services were not rebuilt. Run git status on the server.";
      return persist();
    }
    // The live checkout may be half installed, so finish by restoring the previous version.
    running = true;
    await persist();
    background = (async () => {
      try {
        await restore(interrupted);
      } finally {
        interrupted.finishedAt = now().toISOString();
        running = false;
        await persist();
      }
    })().catch((error: unknown) => getLogger().error("source update recovery failed", error));
  }

  return {
    state,
    check,
    loadState,
    /** Accepts the update and returns at once; the run continues in this process. */
    start(input: ReviewedRevision): SourceUpdateRun {
      return begin(input, "manual").accepted;
    },
    /** Like `start`, but waits for the run to finish. */
    async apply(input: ReviewedRevision): Promise<SourceUpdateRun> {
      return begin(input, "manual").done;
    },
    async setSchedule(next: SourceUpdateSchedule): Promise<SourceUpdateState> {
      schedule = SourceUpdateScheduleSchema.parse(next);
      // Turning it on after today's time waits for tomorrow instead of running at once.
      scheduleAnchor = now().toISOString();
      await persist();
      return state();
    },
    /** Runs the daily update if its time has passed, including one missed while offline. */
    async runDueSchedule(): Promise<void> {
      const due = nextRunAt();
      if (running || !due || due.getTime() > now().getTime()) return;
      scheduleAnchor = now().toISOString();
      await persist();
      try {
        await runScheduled();
      } catch (error) {
        recordScheduled("failed", error instanceof Error ? error.message : null);
        await persist();
        throw error;
      }
    },
    /** Settles once background work has finished. */
    async idle(): Promise<void> {
      await background;
      await summarizing;
      await writes;
    },
  };
}
