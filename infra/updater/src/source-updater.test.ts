import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SourceModel, SourceModelTask } from "./source-model-client.js";
import type { SourceUpdateCommand, SourceUpdateCommandRunner } from "./source-updater.js";
import { createSourceUpdater } from "./source-updater.js";

const runFile = promisify(execFile);
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("official source updates", () => {
  it("previews large updates without checking out files or collecting a patch", async () => {
    const fixture = await makeFixture();
    await writeFile(path.join(fixture.upstream, "large.txt"), Buffer.alloc(5 * 1024 * 1024, 97));
    await git(fixture.upstream, ["add", "large.txt"]);
    await git(fixture.upstream, ["commit", "-m", "large official change"]);
    await git(fixture.upstream, ["push", "origin", "main"]);
    const targetCommit = (await git(fixture.upstream, ["rev-parse", "HEAD"])).trim();

    const commands: string[][] = [];
    const runner = commandRunner();
    const updater = createSourceUpdater(
      fixture.config({
        run: (command, args, options) => {
          if (command === "git") commands.push(args);
          return runner(command, args, options);
        },
      }),
    );
    const preview = await updater.check();

    expect(preview.status, preview.reason ?? "").toBe("available");
    expect(preview.targetCommit).toBe(targetCommit);
    expect(preview.changedFiles).toContain("large.txt");
    expect(commands.some(([command]) => command === "checkout")).toBe(false);
    expect(commands.some((args) => args.includes("--unified=2"))).toBe(false);
  });

  it("merges upstream into local commits and verifies a recovery bundle without changing origin", async () => {
    const fixture = await makeFixture();
    const installs: string[][] = [];
    const candidatePnpm: string[][] = [];
    const updater = createSourceUpdater(
      fixture.config({
        run: commandRunner((args, cwd) => {
          if (args[0] === "install") installs.push(args);
          if (cwd.endsWith(`${path.sep}candidate`)) candidatePnpm.push(args);
        }),
      }),
    );
    const preview = await updater.check();
    expect(preview.status, JSON.stringify(preview)).toBe("available");
    expect(preview.currentCommit).toBe(fixture.localHead);
    expect(preview.targetCommit).toBe(fixture.upstreamHead);
    expect((await git(fixture.repo, ["remote", "get-url", "origin"])).trim()).toBe(fixture.forkUrl);
    expect((await git(fixture.repo, ["rev-parse", "HEAD"])).trim()).toBe(fixture.localHead);

    const applied = await updater.apply({
      currentCommit: fixture.localHead,
      targetCommit: fixture.upstreamHead,
    });
    expect(applied.ok).toBe(true);
    expect(installs.length).toBeGreaterThanOrEqual(2);
    expect(installs.every((args) => args.includes("--prod=false"))).toBe(true);
    expect(candidatePnpm).toEqual([
      ["install", "--frozen-lockfile", "--prod=false"],
      ["db:generate"],
      [
        "exec",
        "turbo",
        "run",
        "check",
        "--concurrency=1",
        "--filter=@rakazo/api",
        "--filter=@rakazo/worker",
        "--filter=@rakazo/web",
        "--filter=@rakazo/updater",
        "--filter=@rakazo/sandbox-supervisor",
      ],
      [
        "exec",
        "turbo",
        "run",
        "build",
        "--concurrency=1",
        "--filter=@rakazo/api",
        "--filter=@rakazo/worker",
        "--filter=@rakazo/web",
      ],
    ]);
    expect(await readFile(path.join(fixture.repo, "local.txt"), "utf8")).toBe("custom\n");
    expect(await readFile(path.join(fixture.repo, "upstream.txt"), "utf8")).toBe("official\n");
    expect(
      await git(fixture.repo, ["merge-base", "--is-ancestor", fixture.localHead, "HEAD"]),
    ).toBe("");
    expect((await git(fixture.repo, ["remote", "get-url", "origin"])).trim()).toBe(fixture.forkUrl);

    const bundles = await readdir(fixture.backupDir);
    expect(bundles).toHaveLength(1);
    expect(bundles[0]).toMatch(/\.bundle$/);
    await git(fixture.repo, ["bundle", "verify", path.join(fixture.backupDir, bundles[0]!)]);

    // `bundle verify` also accepts a shallow bundle, so prove a blank repository gets full history.
    const restore = path.join(path.dirname(fixture.repo), "restore");
    await git(path.dirname(fixture.repo), ["init", restore]);
    await git(restore, [
      "fetch",
      "--no-tags",
      "--",
      path.join(fixture.backupDir, bundles[0]!),
      "HEAD",
    ]);
    expect((await git(restore, ["rev-parse", "FETCH_HEAD"])).trim()).toBe(fixture.localHead);
    expect((await git(restore, ["rev-list", "--count", "FETCH_HEAD"])).trim()).toBe(
      (await git(fixture.repo, ["rev-list", "--count", fixture.localHead])).trim(),
    );

    const restartedUpdater = createSourceUpdater(fixture.config({ run: commandRunner() }));
    await restartedUpdater.loadState();
    expect(restartedUpdater.state().lastRun?.ok).toBe(true);
  });

  it("does not back up or activate a candidate that fails its scoped type checks", async () => {
    const fixture = await makeFixture();
    const baseRunner = commandRunner();
    const run: SourceUpdateCommandRunner = async (command, args, options) => {
      if (
        command === "pnpm" &&
        args[0] === "exec" &&
        args[1] === "turbo" &&
        args[2] === "run" &&
        args[3] === "check"
      ) {
        return { ok: false, exitCode: 1, stdout: "", output: "candidate type check failed" };
      }
      return baseRunner(command, args, options);
    };
    const updater = createSourceUpdater(fixture.config({ run }));
    const result = await updater.apply({
      currentCommit: fixture.localHead,
      targetCommit: fixture.upstreamHead,
    });

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/isolated candidate check step failed/i);
    expect((await git(fixture.repo, ["rev-parse", "HEAD"])).trim()).toBe(fixture.localHead);
    await expect(readdir(fixture.backupDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses a merge conflict without changing the live checkout", async () => {
    const fixture = await makeFixture({ conflict: true });
    const updater = createSourceUpdater(fixture.config({ run: commandRunner() }));
    const preview = await updater.check();
    expect(preview.status, preview.reason ?? "").toBe("conflict");
    expect(preview.conflictingPaths).toContain("README.md");
    expect((await git(fixture.repo, ["rev-parse", "HEAD"])).trim()).toBe(fixture.localHead);
    // A conflict is still a verified comparison, so the digest describes it.
    expect(updater.state().digest).toMatchObject({
      headCommit: fixture.upstreamHead,
      pendingCount: 1,
    });
  });

  it.each([
    ["exit 128", 128],
    ["no exit code", null],
  ])("fails closed when ancestry cannot be read (%s)", async (_label, exitCode) => {
    const fixture = await makeFixture();
    const baseRunner = commandRunner();
    const run: SourceUpdateCommandRunner = async (command, args, options) => {
      if (
        command === "git" &&
        args[0] === "merge-base" &&
        args[1] !== "--is-ancestor" &&
        options.cwd.includes("rakazo-source-update-")
      ) {
        return {
          ok: false,
          exitCode,
          stdout: "",
          output: "fatal: unable to read history\nREADME.md\nlocal.txt",
        };
      }
      return baseRunner(command, args, options);
    };
    const updater = createSourceUpdater(fixture.config({ run }));

    const preview = await updater.check();
    expect(preview.status).toBe("unavailable");
    expect(preview.reason).toMatch(/source history could not be read/i);
    expect(preview.reason).toMatch(/merge-base/);
    expect(preview.reason).not.toMatch(/no common commit/i);
    expect(preview.reason).not.toContain("README.md");
    expect(preview.reason).not.toContain("local.txt");

    const applied = await updater.apply({
      currentCommit: fixture.localHead,
      targetCommit: fixture.upstreamHead,
    });
    expect(applied.ok).toBe(false);
    expect(applied.error).toMatch(/source history could not be read/i);
    expect((await git(fixture.repo, ["rev-parse", "HEAD"])).trim()).toBe(fixture.localHead);
    await expect(readdir(fixture.backupDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("fails closed when an ancestor check cannot be read", async () => {
    const fixture = await makeFixture();
    const baseRunner = commandRunner();
    const run: SourceUpdateCommandRunner = async (command, args, options) => {
      if (
        command === "git" &&
        args[0] === "merge-base" &&
        args[1] === "--is-ancestor" &&
        options.cwd.includes("rakazo-source-update-")
      ) {
        return { ok: false, exitCode: 128, stdout: "", output: "fatal: bad object" };
      }
      return baseRunner(command, args, options);
    };
    const updater = createSourceUpdater(fixture.config({ run }));

    const preview = await updater.check();
    expect(preview.status).toBe("unavailable");
    expect(preview.reason).toMatch(/source history could not be read/i);
    expect(preview.reason).toMatch(/--is-ancestor/);
    expect((await git(fixture.repo, ["rev-parse", "HEAD"])).trim()).toBe(fixture.localHead);
  });

  it("refuses genuinely unrelated histories without changing the live checkout", async () => {
    const fixture = await makeFixture();
    await git(fixture.repo, ["checkout", "--orphan", "unrelated"]);
    await git(fixture.repo, ["add", "-A"]);
    await git(fixture.repo, ["commit", "-m", "unrelated local"]);
    const localHead = (await git(fixture.repo, ["rev-parse", "HEAD"])).trim();
    const updater = createSourceUpdater(fixture.config({ run: commandRunner() }));

    const preview = await updater.check();
    expect(preview.status).toBe("unavailable");
    expect(preview.reason).toMatch(/no common commit/i);
    expect(preview.reason).not.toMatch(/shallow|unshallow/i);

    const applied = await updater.apply({
      currentCommit: localHead,
      targetCommit: fixture.upstreamHead,
    });
    expect(applied.ok).toBe(false);
    expect(applied.error).toMatch(/no common commit/i);
    expect((await git(fixture.repo, ["rev-parse", "HEAD"])).trim()).toBe(localHead);
    await expect(readdir(fixture.backupDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("asks for full history when a shallow checkout hides the common base", async () => {
    const fixture = await makeFixture();
    await makeShallow(fixture.repo, 1);
    expect((await git(fixture.repo, ["rev-parse", "--is-shallow-repository"])).trim()).toBe("true");
    const baseRunner = commandRunner();
    const gitCalls: Array<{ args: string[]; cwd: string }> = [];
    const updater = createSourceUpdater(
      fixture.config({
        run: (command, args, options) => {
          if (command === "git") gitCalls.push({ args, cwd: options.cwd });
          return baseRunner(command, args, options);
        },
      }),
    );

    const preview = await updater.check();
    expect(preview.status).toBe("unavailable");
    expect(preview.reason).toMatch(/shallow history/i);
    expect(preview.reason).toMatch(/fetch --unshallow/);
    expect(preview.reason).not.toMatch(/no common commit/i);
    expect(gitCalls.some((call) => call.cwd === fixture.repo && call.args[0] === "fetch")).toBe(
      false,
    );
    expect((await git(fixture.repo, ["rev-parse", "HEAD"])).trim()).toBe(fixture.localHead);

    const applied = await updater.apply({
      currentCommit: fixture.localHead,
      targetCommit: fixture.upstreamHead,
    });
    expect(applied.ok).toBe(false);
    expect(applied.error).toMatch(/shallow history/i);
    expect((await git(fixture.repo, ["rev-parse", "HEAD"])).trim()).toBe(fixture.localHead);
    await expect(readdir(fixture.backupDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("blocks a shallow checkout after a verified comparison but keeps its digest", async () => {
    const fixture = await makeFixture();
    await makeShallow(fixture.repo, 2);
    expect((await git(fixture.repo, ["rev-parse", "--is-shallow-repository"])).trim()).toBe("true");
    const baseRunner = commandRunner();
    const commands: SourceUpdateCommand[] = [];
    const updater = createSourceUpdater(
      fixture.config({
        run: (command, args, options) => {
          commands.push(command);
          return baseRunner(command, args, options);
        },
      }),
    );

    const preview = await updater.check();
    expect(preview.status).toBe("unavailable");
    expect(preview.reason).toMatch(/shallow history/i);
    expect(preview.reason).toMatch(/backup/i);
    expect(preview.reason).toMatch(/origin/i);
    expect(preview.reason).toMatch(/service account/i);
    expect(preview.reason).not.toMatch(/unrelated|no common commit/i);
    expect(preview.currentCommit).toBe(fixture.localHead);
    expect(preview.targetCommit).toBe(fixture.upstreamHead);
    expect(preview.commitCount).toBe(1);
    expect(preview.changedFiles).toContain("upstream.txt");
    expect(updater.state().digest).toMatchObject({
      headCommit: fixture.upstreamHead,
      pendingCount: 1,
    });
    expect((await git(fixture.repo, ["rev-parse", "HEAD"])).trim()).toBe(fixture.localHead);
    expect((await git(fixture.repo, ["rev-parse", "--is-shallow-repository"])).trim()).toBe("true");

    commands.length = 0;
    const applied = await updater.apply({
      currentCommit: fixture.localHead,
      targetCommit: fixture.upstreamHead,
    });
    expect(applied.ok).toBe(false);
    expect(applied.error).toMatch(/shallow history/i);
    expect(commands).not.toContain("pnpm");
    expect((await git(fixture.repo, ["rev-parse", "HEAD"])).trim()).toBe(fixture.localHead);
    await expect(readdir(fixture.backupDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([
    { label: "fails", exitCode: 128, stdout: "" },
    { label: "is malformed", exitCode: 0, stdout: "sometimes\n" },
  ])("fails closed when the shallow probe $label", async ({ exitCode, stdout }) => {
    const fixture = await makeFixture();
    const baseRunner = commandRunner();
    const run: SourceUpdateCommandRunner = async (command, args, options) => {
      if (
        command === "git" &&
        args[0] === "rev-parse" &&
        args[1] === "--is-shallow-repository" &&
        options.cwd === fixture.repo
      ) {
        return exitCode === 0
          ? { ok: true, exitCode, stdout, output: stdout }
          : { ok: false, exitCode, stdout: "", output: "fatal: unreadable\nREADME.md" };
      }
      return baseRunner(command, args, options);
    };
    const updater = createSourceUpdater(fixture.config({ run }));

    const preview = await updater.check();
    expect(preview.status).toBe("unavailable");
    expect(preview.reason).toMatch(/history depth|source history could not be read/i);
    expect(preview.reason).not.toContain("README.md");
    expect(preview.targetCommit).toBe(fixture.upstreamHead);
    expect((await git(fixture.repo, ["rev-parse", "HEAD"])).trim()).toBe(fixture.localHead);

    const applied = await updater.apply({
      currentCommit: fixture.localHead,
      targetCommit: fixture.upstreamHead,
    });
    expect(applied.ok).toBe(false);
    expect((await git(fixture.repo, ["rev-parse", "HEAD"])).trim()).toBe(fixture.localHead);
  });

  it("retries a blocked shallow scheduled update after full history is fetched", async () => {
    const fixture = await makeFixture();
    const full = await makeShallow(fixture.repo, 2);
    let time = new Date("2030-01-01T12:00:00.000Z");
    const updater = createSourceUpdater({
      ...fixture.config({ run: commandRunner() }),
      now: () => time,
    });
    await updater.setSchedule({ enabled: true, time: "06:00", timeZone: "UTC" });

    time = new Date("2030-01-02T06:01:00.000Z");
    await updater.runDueSchedule();
    await updater.idle();
    expect(updater.state().lastRun).toBeNull();
    expect(updater.state().lastScheduled).toMatchObject({ outcome: "blocked" });
    expect(updater.state().lastScheduled?.reason).toMatch(/shallow history/i);
    expect((await git(fixture.repo, ["rev-parse", "HEAD"])).trim()).toBe(fixture.localHead);
    await expect(readdir(fixture.backupDir)).rejects.toMatchObject({ code: "ENOENT" });

    await git(fixture.repo, ["fetch", "--no-tags", "--unshallow", full]);
    expect((await git(fixture.repo, ["rev-parse", "--is-shallow-repository"])).trim()).toBe(
      "false",
    );
    time = new Date("2030-01-03T06:01:00.000Z");
    await updater.runDueSchedule();
    await updater.idle();
    expect(updater.state()).toMatchObject({
      lastRun: {
        ok: true,
        trigger: "scheduled",
        currentCommit: fixture.localHead,
        targetCommit: fixture.upstreamHead,
      },
      lastScheduled: { outcome: "updated" },
    });
    await git(fixture.repo, ["merge-base", "--is-ancestor", fixture.upstreamHead, "HEAD"]);
    expect(await readFile(path.join(fixture.repo, "upstream.txt"), "utf8")).toBe("official\n");
  });

  it("keeps an up-to-date shallow checkout up to date without a backup", async () => {
    const fixture = await makeFixture();
    await git(fixture.repo, ["fetch", "--no-tags", "--", fixture.official, "refs/heads/main"]);
    await git(fixture.repo, ["reset", "--hard", fixture.upstreamHead]);
    await makeShallow(fixture.repo, 1);
    const updater = createSourceUpdater(fixture.config({ run: commandRunner() }));

    const preview = await updater.check();
    expect(preview).toMatchObject({
      status: "up-to-date",
      currentCommit: fixture.upstreamHead,
      targetCommit: fixture.upstreamHead,
    });
    expect(updater.state().digest?.pendingCount).toBe(0);
    expect((await git(fixture.repo, ["rev-parse", "--is-shallow-repository"])).trim()).toBe("true");
  });

  it("installs the reviewed fork resolution and preserves the fork's exact history", async () => {
    const fixture = await makeFixture({ conflict: true });
    const { fork, editor } = await makeFork(fixture.repo);
    await git(editor, ["fetch", fixture.official, "main"]);
    await expect(git(editor, ["merge", "--no-edit", "FETCH_HEAD"])).rejects.toThrow();
    await writeFile(path.join(editor, "README.md"), "custom and official\n");
    await git(editor, ["add", "README.md"]);
    await git(editor, ["commit", "-m", "Keep both updates"]);
    await git(editor, ["push", "origin", "custom"]);
    const forkCommit = (await git(editor, ["rev-parse", "HEAD"])).trim();
    const updater = createSourceUpdater({
      ...fixture.config({ run: commandRunner() }),
      forkBranch: "custom",
    });

    const preview = await updater.check();
    expect(preview).toMatchObject({
      status: "available",
      targetCommit: fixture.upstreamHead,
      forkCommit,
    });

    await writeFile(path.join(editor, "README.md"), "custom and official, reviewed\n");
    await git(editor, ["commit", "-am", "Finish the resolution"]);
    await git(editor, ["push", "origin", "custom"]);
    const newerForkCommit = (await git(editor, ["rev-parse", "HEAD"])).trim();
    const stale = await updater.apply({
      currentCommit: fixture.localHead,
      targetCommit: fixture.upstreamHead,
      forkCommit,
    });
    expect(stale.ok).toBe(false);
    expect(stale.error).toMatch(/changed after review/i);
    expect((await git(fixture.repo, ["rev-parse", "HEAD"])).trim()).toBe(fixture.localHead);
    expect(await updater.check()).toMatchObject({
      status: "available",
      forkCommit: newerForkCommit,
    });

    const applied = await updater.apply({
      currentCommit: fixture.localHead,
      targetCommit: fixture.upstreamHead,
      forkCommit: newerForkCommit,
    });
    expect(applied.ok, applied.error ?? "").toBe(true);
    expect((await git(fixture.repo, ["rev-parse", "HEAD"])).trim()).toBe(newerForkCommit);
    expect((await git(fork, ["rev-parse", "custom"])).trim()).toBe(newerForkCommit);
    expect(await readFile(path.join(fixture.repo, "README.md"), "utf8")).toBe(
      "custom and official, reviewed\n",
    );
  });

  it("syncs a clean merge to the configured fork after checking live health", async () => {
    const fixture = await makeFixture();
    const { fork } = await makeFork(fixture.repo);
    const events: string[] = [];
    const runner = commandRunner();
    const updater = createSourceUpdater({
      ...fixture.config({
        run: (command, args, options) => {
          if (command === "health" || (command === "git" && args.includes("push"))) {
            events.push(command);
          }
          return runner(command, args, options);
        },
      }),
      forkBranch: "custom",
    });
    expect((await updater.check()).status).toBe("available");
    const applied = await updater.apply({
      currentCommit: fixture.localHead,
      targetCommit: fixture.upstreamHead,
    });
    expect(applied.ok, applied.error ?? "").toBe(true);
    expect(applied.recovery).toBeNull();
    expect(events).toEqual(["health", "git"]);
    expect(await git(fork, ["rev-parse", "custom"])).toBe(
      await git(fixture.repo, ["rev-parse", "HEAD"]),
    );
  });

  it("restores the exact installed revision and leaves the fork alone when health checks fail", async () => {
    const fixture = await makeFixture();
    const { fork } = await makeFork(fixture.repo);
    const runner = commandRunner();
    let healthChecks = 0;
    const updater = createSourceUpdater({
      ...fixture.config({
        run: (command, args, options) => {
          if (command === "health" && ++healthChecks === 1) {
            return Promise.resolve({ ok: false, exitCode: 1, stdout: "", output: "" });
          }
          return runner(command, args, options);
        },
      }),
      forkBranch: "custom",
    });
    const applied = await updater.apply({
      currentCommit: fixture.localHead,
      targetCommit: fixture.upstreamHead,
    });
    expect(applied).toMatchObject({ ok: false, stage: "rolled-back" });
    expect(healthChecks).toBe(2);
    expect((await git(fixture.repo, ["rev-parse", "HEAD"])).trim()).toBe(fixture.localHead);
    expect((await git(fork, ["rev-parse", "custom"])).trim()).toBe(fixture.localHead);
  });

  it("allows preserved runtime files unless upstream changes the same path", async () => {
    const allowed = await makeFixture();
    await mkdir(path.join(allowed.repo, ".corepack"), { recursive: true });
    await writeFile(path.join(allowed.repo, ".corepack/pnpm"), "package manager cache\n");
    await mkdir(path.join(allowed.repo, ".state"), { recursive: true });
    await writeFile(path.join(allowed.repo, ".state/preferences.json"), "local runtime\n");
    await ignorePath(allowed.repo, ".state/");
    const allowedUpdater = createSourceUpdater(allowed.config({ run: commandRunner() }));
    const allowedPreview = await allowedUpdater.check();
    expect(allowedPreview.status, allowedPreview.reason ?? "").toBe("available");

    const conflict = await makeFixture({ upstreamPath: ".state/preferences.json" });
    await mkdir(path.join(conflict.repo, ".state"), { recursive: true });
    await writeFile(path.join(conflict.repo, ".state/preferences.json"), "local runtime\n");
    await ignorePath(conflict.repo, ".state/");
    const conflictUpdater = createSourceUpdater(conflict.config({ run: commandRunner() }));
    const preview = await conflictUpdater.check();
    expect(preview.status).toBe("conflict");
    expect(preview.conflictingPaths).toContain(".state/preferences.json");
    expect((await git(conflict.repo, ["rev-parse", "HEAD"])).trim()).toBe(conflict.localHead);
  });

  it("rechecks for edits made during the isolated candidate build", async () => {
    const fixture = await makeFixture();
    const baseRunner = commandRunner();
    let edited = false;
    const run: SourceUpdateCommandRunner = async (command, args, options) => {
      const result = await baseRunner(command, args, options);
      if (
        !edited &&
        command === "pnpm" &&
        args[0] === "exec" &&
        options.cwd.includes("rakazo-source-update-")
      ) {
        edited = true;
        await writeFile(path.join(fixture.repo, "during-build.txt"), "keep me\n");
      }
      return result;
    };
    const updater = createSourceUpdater(fixture.config({ run }));
    const result = await updater.apply({
      currentCommit: fixture.localHead,
      targetCommit: fixture.upstreamHead,
    });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/changed during the candidate build/i);
    expect(await readFile(path.join(fixture.repo, "during-build.txt"), "utf8")).toBe("keep me\n");
    expect((await git(fixture.repo, ["rev-parse", "HEAD"])).trim()).toBe(fixture.localHead);
  });

  it.each([
    { phase: "before", call: 2, stage: null },
    { phase: "after", call: 3, stage: "rolled-back" },
  ])("reports an unreadable checkout $phase activation", async ({ phase, call, stage }) => {
    const fixture = await makeFixture();
    const baseRunner = commandRunner();
    let liveStatuses = 0;
    const run: SourceUpdateCommandRunner = async (command, args, options) => {
      if (command === "git" && args[0] === "status" && options.cwd === fixture.repo) {
        liveStatuses += 1;
        if (liveStatuses === call) {
          return {
            ok: false,
            exitCode: 128,
            stdout: "",
            output: "fatal: unable to read index",
          };
        }
      }
      return baseRunner(command, args, options);
    };
    const updater = createSourceUpdater(fixture.config({ run }));

    const applied = await updater.apply({
      currentCommit: fixture.localHead,
      targetCommit: fixture.upstreamHead,
    });
    expect(applied.ok).toBe(false);
    expect(applied.error).toMatch(new RegExp(`could not be read ${phase} activation`, "i"));
    expect(applied.error).not.toMatch(/changed during the candidate build/i);
    expect((await git(fixture.repo, ["rev-parse", "HEAD"])).trim()).toBe(fixture.localHead);
    if (stage) {
      expect(applied.stage).toBe(stage);
      expect(applied.recovery).toMatch(/previous version was restored/i);
    }
  });

  it("separates an unreadable checkout index from real local changes", async () => {
    const fixture = await makeFixture();
    const baseRunner = commandRunner();
    let failIndex = true;
    const run: SourceUpdateCommandRunner = async (command, args, options) => {
      if (failIndex && command === "git" && args[0] === "status" && options.cwd === fixture.repo) {
        return {
          ok: false,
          exitCode: 128,
          stdout: "",
          output: "fatal: unable to read index\nREADME.md\nlocal.txt",
        };
      }
      return baseRunner(command, args, options);
    };
    const updater = createSourceUpdater(fixture.config({ run }));

    const unreadable = await updater.check();
    expect(unreadable.status).toBe("unavailable");
    expect(unreadable.reason).toMatch(/could not be read/i);
    expect(unreadable.reason).toMatch(/Git index/i);
    expect(unreadable.reason).not.toContain("README.md");
    expect(unreadable.changedPaths).toEqual([]);

    failIndex = false;
    expect((await updater.check()).status).toBe("available");
    expect(updater.state().digest).not.toBeNull();
    await writeFile(path.join(fixture.repo, "local-edit.txt"), "mine\n");
    const dirty = await updater.check();
    expect(dirty.status).toBe("dirty");
    expect(dirty.changedPaths).toContain("local-edit.txt");
    expect(dirty.reason).toMatch(/Commit or move these local changes first/);
    expect(updater.state().digest).toBeNull();
  });
  it("preserves an ignored runtime file created during the candidate build", async () => {
    const fixture = await makeFixture({ upstreamPath: ".state/preferences.json" });
    await ignorePath(fixture.repo, ".state/");
    const baseRunner = commandRunner();
    let created = false;
    const run: SourceUpdateCommandRunner = async (command, args, options) => {
      const result = await baseRunner(command, args, options);
      if (
        !created &&
        command === "pnpm" &&
        args.includes("build") &&
        options.cwd.includes("rakazo-source-update-")
      ) {
        created = true;
        await mkdir(path.join(fixture.repo, ".state"), { recursive: true });
        await writeFile(
          path.join(fixture.repo, ".state/preferences.json"),
          "keep runtime settings\n",
        );
      }
      return result;
    };
    const updater = createSourceUpdater(fixture.config({ run }));
    const result = await updater.apply({
      currentCommit: fixture.localHead,
      targetCommit: fixture.upstreamHead,
    });
    expect(created).toBe(true);
    expect(result.ok).toBe(false);
    expect(await readFile(path.join(fixture.repo, ".state/preferences.json"), "utf8")).toBe(
      "keep runtime settings\n",
    );
    expect((await git(fixture.repo, ["rev-parse", "HEAD"])).trim()).toBe(fixture.localHead);
  });

  it("restores the installed revision after a failed restart and lets a person retry", async () => {
    const fixture = await makeFixture();
    let restarts = 0;
    const run: SourceUpdateCommandRunner = async (command, args, options) => {
      if (command === "restart" && ++restarts === 1) {
        return { ok: false, exitCode: 1, stdout: "", output: "web did not stay running" };
      }
      return commandRunner()(command, args, options);
    };
    const updater = createSourceUpdater(fixture.config({ run }));
    const failed = await updater.apply({
      currentCommit: fixture.localHead,
      targetCommit: fixture.upstreamHead,
    });
    expect(failed).toMatchObject({ ok: false, stage: "rolled-back" });
    expect(failed.error).toContain("web did not stay running");
    // A revert commit would hide the official changes from every later merge.
    expect((await git(fixture.repo, ["rev-parse", "HEAD"])).trim()).toBe(fixture.localHead);

    expect((await updater.check()).status).toBe("available");
    const retried = await updater.apply({
      currentCommit: fixture.localHead,
      targetCommit: fixture.upstreamHead,
    });
    expect(retried.ok, retried.error ?? "").toBe(true);
    expect(await readFile(path.join(fixture.repo, "upstream.txt"), "utf8")).toBe("official\n");
  });

  it("restores the previous version when the service stopped while installing", async () => {
    const fixture = await makeFixture();
    const mergeCommit = await mergeUpstreamIntoFixture(fixture);
    await writeInterruptedRun(fixture, { stage: "build", mergeCommit });
    const commands: string[] = [];
    const runner = commandRunner();
    const updater = createSourceUpdater(
      fixture.config({
        run: (command, args, options) => {
          if (command !== "git") commands.push(command);
          return runner(command, args, options);
        },
      }),
    );
    await updater.loadState();
    await updater.idle();

    expect(updater.state()).toMatchObject({
      running: false,
      lastRun: { ok: false, stage: "rolled-back" },
    });
    expect((await git(fixture.repo, ["rev-parse", "HEAD"])).trim()).toBe(fixture.localHead);
    expect(commands).toEqual(["pnpm", "pnpm", "pnpm", "restart", "health"]);
    expect((await updater.check()).status).toBe("available");
  });

  it("does not stay blocked after a run that stopped before changing anything", async () => {
    const fixture = await makeFixture();
    await writeInterruptedRun(fixture, { stage: "test" });
    const updater = createSourceUpdater(fixture.config({ run: commandRunner() }));
    await updater.loadState();

    expect(updater.state().lastRun?.stage).toBe("interrupted");
    expect((await updater.check()).status).toBe("available");
  });

  it("answers a start at once and finishes the run in the background", async () => {
    const fixture = await makeFixture();
    const updater = createSourceUpdater(fixture.config({ run: commandRunner() }));
    const accepted = updater.start({
      currentCommit: fixture.localHead,
      targetCommit: fixture.upstreamHead,
    });
    expect(accepted.finishedAt).toBeNull();
    expect(updater.state().running).toBe(true);
    await updater.idle();
    expect(updater.state()).toMatchObject({ running: false, lastRun: { ok: true } });
  });

  it("has the model merge only the conflicting lines and keeps the rest of the file", async () => {
    const fixture = await makeFixture({ conflict: true });
    const prompts: string[] = [];
    const updater = createSourceUpdater({
      ...fixture.config({ run: commandRunner() }),
      model: fakeModel((task, prompt) => {
        if (task !== "resolve") return "• A new official feature";
        prompts.push(prompt);
        return "@@RESOLVED 1@@\ncustom and official\n@@END 1@@";
      }),
    });
    const preview = await updater.check();
    expect(preview).toMatchObject({ status: "available", conflictingPaths: ["README.md"] });

    const applied = await updater.apply({
      currentCommit: fixture.localHead,
      targetCommit: fixture.upstreamHead,
    });
    expect(applied.ok, applied.error ?? "").toBe(true);
    expect(applied.resolvedPaths).toEqual(["README.md"]);
    expect(await readFile(path.join(fixture.repo, "README.md"), "utf8")).toBe(
      "shared\ncustom and official\nfooter\n",
    );
    expect(prompts[0]).toContain("custom readme");
    for (const parent of [fixture.localHead, fixture.upstreamHead]) {
      await git(fixture.repo, ["merge-base", "--is-ancestor", parent, "HEAD"]);
    }
  });

  it("leaves the installation alone when the model cannot produce a merge", async () => {
    const fixture = await makeFixture({ conflict: true });
    const updater = createSourceUpdater({
      ...fixture.config({ run: commandRunner() }),
      model: fakeModel(() => "I think you should keep both."),
    });
    const applied = await updater.apply({
      currentCommit: fixture.localHead,
      targetCommit: fixture.upstreamHead,
    });
    expect(applied.ok).toBe(false);
    expect(applied.error).toMatch(/README\.md could not be merged/);
    expect((await git(fixture.repo, ["rev-parse", "HEAD"])).trim()).toBe(fixture.localHead);
  });

  it("never lets the model merge a database migration", async () => {
    const migration = "packages/db/prisma/migrations/0001_init/migration.sql";
    const fixture = await makeFixture({ conflict: true, conflictPath: migration });
    const updater = createSourceUpdater({
      ...fixture.config({ run: commandRunner() }),
      model: fakeModel(() => "@@RESOLVED 1@@\nmerged\n@@END 1@@"),
    });
    const preview = await updater.check();
    expect(preview.status).toBe("conflict");
    expect(preview.reason).toMatch(/database migration/i);
  });

  it("repairs custom code that merged cleanly but no longer type checks", async () => {
    const fixture = await makeFixture({ customPath: "apps/api/src/custom.ts" });
    let checks = 0;
    const runner = commandRunner();
    const updater = createSourceUpdater({
      ...fixture.config({
        run: async (command, args, options) => {
          if (command === "pnpm" && args.includes("check") && ++checks === 1) {
            return {
              ok: false,
              exitCode: 1,
              stdout: "",
              output: "src/custom.ts(1,1): error TS2305: renamed export",
            };
          }
          return runner(command, args, options);
        },
      }),
      model: fakeModel((task) =>
        task === "repair" ? "@@FILE apps/api/src/custom.ts@@\nrepaired\n@@END FILE@@" : "• summary",
      ),
    });
    const applied = await updater.apply({
      currentCommit: fixture.localHead,
      targetCommit: fixture.upstreamHead,
    });
    expect(applied.ok, applied.error ?? "").toBe(true);
    expect(applied.resolvedPaths).toEqual(["apps/api/src/custom.ts"]);
    expect(await readFile(path.join(fixture.repo, "apps/api/src/custom.ts"), "utf8")).toBe(
      "repaired\n",
    );
  });

  it.each([
    ["newly fails", [] as string[], false],
    ["already failed before the update", ["keeps the feature"], true],
  ])("judges a custom test that %s", async (_name, failingBefore, installs) => {
    const testFile = "apps/web/src/custom.test.ts";
    const fixture = await makeFixture({ customPath: testFile });
    const runner = commandRunner();
    const updater = createSourceUpdater(
      fixture.config({
        run: async (command, args, options) => {
          if (command !== "pnpm" || !args.includes("vitest")) {
            return runner(command, args, options);
          }
          const failing = options.cwd === fixture.repo ? failingBefore : ["keeps the feature"];
          const report = args.find((arg) => arg.startsWith("--outputFile="))!.split("=")[1]!;
          await mkdir(path.dirname(report), { recursive: true });
          await writeFile(
            report,
            JSON.stringify({
              testResults: [
                {
                  name: path.join(options.cwd, testFile),
                  status: failing.length ? "failed" : "passed",
                  assertionResults: failing.map((fullName) => ({
                    fullName,
                    status: "failed",
                  })),
                },
              ],
            }),
          );
          return { ok: failing.length === 0, exitCode: 1, stdout: "", output: "" };
        },
      }),
    );
    const applied = await updater.apply({
      currentCommit: fixture.localHead,
      targetCommit: fixture.upstreamHead,
    });
    expect(applied.ok, applied.error ?? "").toBe(installs);
    if (!installs) expect(applied.error).toContain(testFile);
  });

  it("runs the existing test beside code this fork changed", async () => {
    const fixture = await makeFixture({
      customPath: "apps/web/src/card.tsx",
      sharedPath: "apps/web/src/card.test.tsx",
    });
    const tested: Array<[string, string | undefined]> = [];
    const runner = commandRunner();
    // As on the server, where component tests could not run under this value.
    vi.stubEnv("NODE_ENV", "production");
    const updater = createSourceUpdater(
      fixture.config({
        run: (command, args, options) => {
          if (command === "pnpm" && args.includes("vitest")) {
            tested.push([args.at(-1)!, options.env?.NODE_ENV]);
          }
          return runner(command, args, options);
        },
      }),
    );
    await updater.apply({
      currentCommit: fixture.localHead,
      targetCommit: fixture.upstreamHead,
    });
    expect(tested).toEqual([["apps/web/src/card.test.tsx", "test"]]);
  });

  it("summarizes the past week and marks what is not installed", async () => {
    const fixture = await makeFixture();
    const updater = createSourceUpdater({
      ...fixture.config({ run: commandRunner() }),
      model: fakeModel(() => "• A new official feature"),
    });
    await updater.check();
    await updater.idle();
    expect(updater.state().digest).toMatchObject({
      headCommit: fixture.upstreamHead,
      summary: "• A new official feature",
      pendingCount: 1,
      commits: [
        { subject: "official update", installed: false },
        { subject: "base", installed: true },
      ],
    });

    await updater.apply({
      currentCommit: fixture.localHead,
      targetCommit: fixture.upstreamHead,
    });
    expect(updater.state().digest?.pendingCount).toBe(0);
  });

  it("publishes the digest only for a verified comparison and restores it afterwards", async () => {
    const fixture = await makeFixture();
    const baseRunner = commandRunner();
    let failComparison = false;
    const run: SourceUpdateCommandRunner = async (command, args, options) => {
      if (
        failComparison &&
        command === "git" &&
        args[0] === "merge-base" &&
        args[1] !== "--is-ancestor" &&
        options.cwd.includes("rakazo-source-update-")
      ) {
        return { ok: false, exitCode: 128, stdout: "", output: "fatal: bad object" };
      }
      return baseRunner(command, args, options);
    };
    const updater = createSourceUpdater(fixture.config({ run }));
    expect((await updater.check()).status).toBe("available");
    expect(updater.state().digest).toMatchObject({
      headCommit: fixture.upstreamHead,
      pendingCount: 1,
    });
    expect(JSON.parse(await readFile(fixture.statePath, "utf8")).digest.pendingCount).toBe(1);

    failComparison = true;
    const failed = await updater.check();
    expect(failed.status).toBe("unavailable");
    expect(updater.state().digest).toBeNull();
    expect(JSON.parse(await readFile(fixture.statePath, "utf8")).digest).toBeNull();

    failComparison = false;
    expect((await updater.check()).status).toBe("available");
    expect(updater.state().digest?.pendingCount).toBe(1);

    await git(fixture.repo, ["fetch", "--no-tags", "--", fixture.official, "refs/heads/main"]);
    await git(fixture.repo, ["reset", "--hard", fixture.upstreamHead]);
    const current = await updater.check();
    expect(current.status).toBe("up-to-date");
    expect(updater.state().digest).toMatchObject({
      headCommit: fixture.upstreamHead,
      pendingCount: 0,
    });
  });

  it("clears a verified digest when the merge check fails", async () => {
    const fixture = await makeFixture({ conflict: true });
    const baseRunner = commandRunner();
    let failMergeTree = false;
    const run: SourceUpdateCommandRunner = async (command, args, options) => {
      if (
        failMergeTree &&
        command === "git" &&
        args[0] === "merge-tree" &&
        options.cwd.includes("rakazo-source-update-")
      ) {
        return { ok: false, exitCode: 128, stdout: "", output: "fatal: bad tree" };
      }
      return baseRunner(command, args, options);
    };
    const updater = createSourceUpdater(fixture.config({ run }));
    expect((await updater.check()).status).toBe("conflict");
    expect(updater.state().digest?.pendingCount).toBe(1);

    failMergeTree = true;
    const failed = await updater.check();
    expect(failed.status).toBe("unavailable");
    expect(failed.reason).toMatch(/merge safely/i);
    expect(updater.state().digest).toBeNull();
    expect(JSON.parse(await readFile(fixture.statePath, "utf8")).digest).toBeNull();
  });

  it("installs on its own once the daily time arrives, and only once", async () => {
    const fixture = await makeFixture();
    let time = new Date("2030-01-01T12:00:00.000Z");
    const updater = createSourceUpdater({
      ...fixture.config({ run: commandRunner() }),
      now: () => time,
    });
    const scheduled = await updater.setSchedule({
      enabled: true,
      time: "06:00",
      timeZone: "America/New_York",
    });
    // 06:00 has already passed there today.
    expect(scheduled.nextRunAt).toBe("2030-01-02T11:00:00.000Z");

    time = new Date("2030-01-02T10:59:00.000Z");
    await updater.runDueSchedule();
    expect(updater.state().lastRun).toBeNull();

    time = new Date("2030-01-02T11:00:30.000Z");
    await updater.runDueSchedule();
    await updater.idle();
    expect(updater.state()).toMatchObject({
      lastRun: { ok: true, trigger: "scheduled" },
      lastScheduled: { outcome: "updated" },
      nextRunAt: "2030-01-03T11:00:00.000Z",
    });
  });

  it("does not retry an unchanged failing update on the next scheduled run", async () => {
    const fixture = await makeFixture();
    let time = new Date("2030-01-01T00:00:00.000Z");
    let builds = 0;
    const runner = commandRunner();
    const updater = createSourceUpdater({
      ...fixture.config({
        run: async (command, args, options) => {
          if (command === "pnpm" && args.includes("build")) {
            builds += 1;
            return { ok: false, exitCode: 1, stdout: "", output: "out of memory" };
          }
          return runner(command, args, options);
        },
      }),
      now: () => time,
    });
    await updater.setSchedule({ enabled: true, time: "06:00", timeZone: "UTC" });
    for (const day of ["01", "02"]) {
      time = new Date(`2030-01-${day}T06:01:00.000Z`);
      await updater.runDueSchedule();
    }
    expect(builds).toBe(1);
    expect(updater.state().lastScheduled).toMatchObject({ outcome: "failed" });
  });
});

function fakeModel(reply: (task: SourceModelTask, prompt: string) => string): SourceModel {
  return { complete: async (task, prompt) => ({ ok: true, text: reply(task, prompt) }) };
}

async function mergeUpstreamIntoFixture(fixture: Awaited<ReturnType<typeof makeFixture>>) {
  await git(fixture.repo, ["fetch", "--no-tags", "--", fixture.official, "refs/heads/main"]);
  await git(fixture.repo, ["merge", "--no-ff", "--no-edit", fixture.upstreamHead]);
  return (await git(fixture.repo, ["rev-parse", "HEAD"])).trim();
}

async function writeInterruptedRun(
  fixture: Awaited<ReturnType<typeof makeFixture>>,
  run: { stage: string; mergeCommit?: string },
) {
  await writeFile(
    fixture.statePath,
    JSON.stringify({
      running: true,
      lastRun: {
        startedAt: new Date().toISOString(),
        finishedAt: null,
        ok: false,
        currentCommit: fixture.localHead,
        targetCommit: fixture.upstreamHead,
        error: null,
        recovery: null,
        ...run,
      },
    }),
  );
}

async function makeFixture(
  options: {
    conflict?: boolean;
    conflictPath?: string;
    customPath?: string;
    /** A file both sides already have before they diverge. */
    sharedPath?: string;
    upstreamPath?: string;
  } = {},
) {
  const root = await mkdtemp(path.join(tmpdir(), "rakazo-source-update-test-"));
  roots.push(root);
  const repo = path.join(root, "checkout");
  const official = path.join(root, "official.git");
  const upstream = path.join(root, "upstream");
  const backupDir = path.join(root, "backups");
  const statePath = path.join(root, "state.json");
  const forkUrl = "https://example.invalid/fork/rakazo.git";
  await git(root, ["init", "--bare", official]);
  await git(root, ["init", "--initial-branch=main", repo]);
  await git(repo, ["config", "user.name", "Fixture"]);
  await git(repo, ["config", "user.email", "fixture@example.invalid"]);
  const conflictPath = options.conflictPath ?? "README.md";
  const shared = (line: string) => `shared\n${line}\nfooter\n`;
  await mkdir(path.dirname(path.join(repo, conflictPath)), { recursive: true });
  await writeFile(path.join(repo, conflictPath), shared("base"));
  await git(repo, ["add", conflictPath]);
  if (options.sharedPath) {
    await mkdir(path.dirname(path.join(repo, options.sharedPath)), { recursive: true });
    await writeFile(path.join(repo, options.sharedPath), "shared test\n");
    await git(repo, ["add", options.sharedPath]);
  }
  await git(repo, ["commit", "-m", "base"]);
  await git(repo, ["remote", "add", "seed", official]);
  await git(repo, ["push", "seed", "main"]);
  await git(official, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  await git(repo, ["remote", "remove", "seed"]);
  await git(repo, ["remote", "add", "origin", forkUrl]);
  await git(root, ["clone", official, upstream]);
  await git(upstream, ["config", "user.name", "Official"]);
  await git(upstream, ["config", "user.email", "official@example.invalid"]);
  if (options.conflict) {
    await writeFile(path.join(repo, conflictPath), shared("custom"));
    await git(repo, ["add", conflictPath]);
    await git(repo, ["commit", "-m", "custom readme"]);
    await writeFile(path.join(upstream, conflictPath), shared("official"));
  } else {
    const customPath = options.customPath ?? "local.txt";
    await mkdir(path.dirname(path.join(repo, customPath)), { recursive: true });
    await writeFile(path.join(repo, customPath), "custom\n");
    await git(repo, ["add", customPath]);
    await git(repo, ["commit", "-m", "custom local file"]);
    const upstreamPath = options.upstreamPath ?? "upstream.txt";
    await mkdir(path.dirname(path.join(upstream, upstreamPath)), { recursive: true });
    await writeFile(path.join(upstream, upstreamPath), "official\n");
  }
  const localHead = (await git(repo, ["rev-parse", "HEAD"])).trim();
  const upstreamPath = options.upstreamPath ?? "upstream.txt";
  await git(upstream, ["add", "--", options.conflict ? conflictPath : upstreamPath]);
  await git(upstream, ["commit", "-m", "official update"]);
  await git(upstream, ["push", "origin", "main"]);
  const upstreamHead = (await git(upstream, ["rev-parse", "HEAD"])).trim();
  return {
    repo,
    official,
    upstream,
    backupDir,
    statePath,
    localHead,
    upstreamHead,
    forkUrl,
    config(overrides: { run?: SourceUpdateCommandRunner } = {}) {
      return {
        deployDir: repo,
        statePath,
        backupDir,
        officialRepoUrl: official,
        branch: "main",
        ...overrides,
      };
    },
  };
}

/** Replaces the live checkout with a shallow clone and returns the untouched full checkout. */
async function makeShallow(repo: string, depth: number) {
  const full = `${repo}-full`;
  await rename(repo, full);
  await git(path.dirname(repo), ["clone", "--depth", String(depth), `file://${full}`, repo]);
  await git(repo, ["config", "user.name", "Fixture"]);
  await git(repo, ["config", "user.email", "fixture@example.invalid"]);
  await git(repo, ["remote", "set-url", "origin", "https://example.invalid/fork/rakazo.git"]);
  return full;
}

function commandRunner(afterPnpm?: (args: string[], cwd: string) => void | Promise<void>) {
  return async (command: SourceUpdateCommand, args: string[], options: { cwd: string }) => {
    if (command === "git") {
      try {
        const result = await runFile("git", args, {
          cwd: options.cwd,
          env: {
            ...process.env,
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_TERMINAL_PROMPT: "0",
          },
        });
        return { ok: true, exitCode: 0, stdout: result.stdout, output: result.stdout };
      } catch (error) {
        const failure = error as Error & { code?: number; stdout?: string; stderr?: string };
        return {
          ok: false,
          exitCode: typeof failure.code === "number" ? failure.code : 1,
          stdout: failure.stdout ?? "",
          output: `${failure.stdout ?? ""}${failure.stderr ?? failure.message}`,
        };
      }
    }
    if (command === "pnpm") await afterPnpm?.(args, options.cwd);
    return { ok: true, exitCode: 0, stdout: "", output: "" };
  };
}

async function makeFork(repo: string) {
  const root = path.dirname(repo);
  const fork = path.join(root, "fork.git");
  const editor = path.join(root, "editor");
  await git(root, ["init", "--bare", fork]);
  await git(repo, ["remote", "set-url", "origin", fork]);
  await git(repo, ["push", "origin", "HEAD:refs/heads/custom"]);
  await git(root, ["clone", "--branch", "custom", fork, editor]);
  await git(editor, ["config", "user.name", "Editor"]);
  await git(editor, ["config", "user.email", "editor@example.invalid"]);
  return { fork, editor };
}

async function git(cwd: string, args: string[]): Promise<string> {
  const result = await runFile("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
  return result.stdout;
}

async function ignorePath(repo: string, entry: string) {
  const exclude = path.join(repo, ".git", "info", "exclude");
  const existing = await readFile(exclude, "utf8");
  await writeFile(exclude, `${existing}${entry}\n`);
}
