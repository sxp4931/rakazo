import { readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import { safePnpmEnvironment } from "./source-command-runner.js";
import type { Git } from "./source-git.js";
import { parseNulList, withDetail } from "./source-git.js";
import { TEST_FILE } from "./source-merge.js";
import type { SourceUpdateCommandRunner } from "./source-updater.js";

export const PNPM_TIMEOUT_MS = 20 * 60_000;
const TEST_REPORT = ".rakazo-update-tests.json";
const APPS = ["@rakazo/api", "@rakazo/worker", "@rakazo/web"];
/** Also restarted from this checkout, so a version that no longer compiles must not be installed. */
const CHECKED = [...APPS, "@rakazo/updater", "@rakazo/sandbox-supervisor"];

export function turboArgs(task: "check" | "build", filters: readonly string[] = APPS): string[] {
  return [
    "exec",
    "turbo",
    "run",
    task,
    "--concurrency=1",
    ...filters.map((filter) => `--filter=${filter}`),
  ];
}

export interface ValidationFailure {
  step: string;
  message: string;
  /** Command output for the repair prompt. */
  output: string;
}

/**
 * Proves the merged revision before it can touch the installation: it must install, type check
 * and build, and the tests covering this fork's changes must not newly fail.
 */
export async function validateCandidate(input: {
  directory: string;
  deployDir: string;
  git: Git;
  officialCommit: string;
  run: SourceUpdateCommandRunner;
}): Promise<ValidationFailure | null> {
  const touched = await input.git([
    "diff",
    "--name-only",
    "--no-renames",
    "--diff-filter=AM",
    "-z",
    input.officialCommit,
    "HEAD",
  ]);
  if (!touched.ok) {
    return failed("test", "This fork's own changes could not be listed.", touched.output);
  }
  const customFiles = parseNulList(touched.stdout);
  // The mobile app is not deployed here, but custom code in it must still compile.
  const checked = customFiles.some((file) => file.startsWith("apps/mobile/"))
    ? [...CHECKED, "@rakazo/mobile"]
    : CHECKED;
  const pnpm = (args: string[], cwd = input.directory, extra: Record<string, string> = {}) =>
    input.run("pnpm", args, {
      cwd,
      timeoutMs: PNPM_TIMEOUT_MS,
      env: { ...safePnpmEnvironment(process.env, false), ...extra },
    });

  for (const [step, args] of [
    ["install", ["install", "--frozen-lockfile", "--prod=false"]],
    ["generate", ["db:generate"]],
    ["check", turboArgs("check", checked)],
    ["build", turboArgs("build")],
  ] as const) {
    const result = await pnpm([...args]);
    if (!result.ok) {
      return failed(step, `The isolated candidate ${step} step failed.`, result.output);
    }
  }

  const tests = await customTests(input.directory, customFiles);
  if (tests.length === 0) return null;
  const candidate = await runTests(input.directory, tests);
  if (candidate.ok) return null;
  // A test that already fails on the installed version must not block every later update.
  const baseline = candidate.failures.size
    ? await runTests(input.deployDir, [
        ...new Set([...candidate.failures.keys()].map((key) => key.split("\n")[0]!)),
      ])
    : { failures: new Map<string, string>() };
  const broken = [...candidate.failures].filter(([key]) => !baseline.failures.has(key));
  if (candidate.failures.size > 0 && broken.length === 0) return null;
  const names = [...new Set(broken.map(([key]) => key.split("\n")[0]!))];
  return failed(
    "test",
    names.length
      ? `This update would break your custom features: ${names.slice(0, 3).join(", ")}.`
      : "The tests for your custom features could not run.",
    broken.map(([key, message]) => `${key}\n${message}`).join("\n\n") || candidate.output,
    names.length > 0,
  );

  /** Failures keyed by file and test name; a file that cannot load has an empty name. */
  async function runTests(directory: string, files: string[]) {
    const report = path.join(directory, ".state", TEST_REPORT);
    await rm(report, { force: true });
    // The server runs with NODE_ENV=production, under which component tests cannot run.
    const result = await pnpm(
      ["exec", "vitest", "run", "--reporter=json", `--outputFile=${report}`, ...files],
      directory,
      { NODE_ENV: "test" },
    );
    const failures = new Map<string, string>();
    try {
      const parsed = JSON.parse(await readFile(report, "utf8")) as {
        testResults?: Array<{
          name: string;
          status: string;
          message?: string;
          assertionResults?: Array<{
            fullName: string;
            status: string;
            failureMessages?: string[] | null;
          }>;
        }>;
      };
      for (const suite of parsed.testResults ?? []) {
        if (suite.status !== "failed") continue;
        const file = files.find((entry) => suite.name.endsWith(`/${entry}`)) ?? suite.name;
        const assertions = (suite.assertionResults ?? []).filter((one) => one.status === "failed");
        for (const one of assertions) {
          failures.set(`${file}\n${one.fullName}`, one.failureMessages?.[0]?.slice(0, 1_000) ?? "");
        }
        if (assertions.length === 0) failures.set(`${file}\n`, suite.message ?? "");
      }
    } catch {
      // No report: the command result alone decides.
    } finally {
      await rm(report, { force: true });
    }
    return { ok: result.ok, output: result.output, failures };
  }

  function failed(
    step: string,
    message: string,
    output: string,
    complete = false,
  ): ValidationFailure {
    return {
      step,
      message: `${complete ? message : withDetail(message, output)} The live checkout was not changed.`,
      output: output.slice(-6_000),
    };
  }
}

/** Tests this fork added or changed, and the tests beside the code it changed. */
async function customTests(directory: string, customFiles: string[]): Promise<string[]> {
  const candidates = customFiles.flatMap((file) => {
    if (TEST_FILE.test(file)) return [file];
    const source = /^(.+)\.[cm]?[jt]sx?$/.exec(file);
    return source ? [`${source[1]}.test.ts`, `${source[1]}.test.tsx`] : [];
  });
  const runnable = [...new Set(candidates)].filter(
    (file) =>
      !file.includes("/e2e/") &&
      !file.includes(".postgres.") &&
      // These need a database or running services.
      !file.startsWith("packages/testkit/"),
  );
  const present = await Promise.all(
    runnable.map(async (file) => {
      try {
        return (await stat(path.join(directory, file))).isFile();
      } catch {
        return false;
      }
    }),
  );
  return runnable.filter((_file, index) => present[index]);
}
