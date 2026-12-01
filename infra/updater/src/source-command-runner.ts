import { execFile } from "node:child_process";
import { request as httpRequest } from "node:http";
import os from "node:os";
import { pollUntil } from "@rakazo/core";
import type { CommandResult } from "./index.js";
import type { SourceUpdateCommandRunner } from "./source-updater.js";

export function safePnpmEnvironment(
  source: NodeJS.ProcessEnv,
  includeDatabase: boolean,
): Record<string, string> {
  const keys = [
    "PATH",
    "LANG",
    "LC_ALL",
    "NODE_ENV",
    "COREPACK_ENABLE_DOWNLOAD_PROMPT",
    "PNPM_HOME",
    "XDG_CACHE_HOME",
    "XDG_STATE_HOME",
    "API_URL",
    "WEB_ORIGIN",
    "RAKAZO_HOST",
    "API_PORT",
    "WEB_PORT",
    "API_PROXY_TARGET",
  ];
  if (includeDatabase) keys.push("DATABASE_URL", "DATABASE_MIGRATION_URL");
  return {
    ...Object.fromEntries(keys.flatMap((key) => (source[key] ? [[key, source[key]!]] : []))),
    HOME: os.homedir(),
    // There is no terminal to answer a prompt, such as before replacing node_modules.
    CI: "true",
  };
}

export function createSourceUpdaterCommandRunner(
  source: NodeJS.ProcessEnv,
): SourceUpdateCommandRunner {
  return async (command, args, options) => {
    if (command === "git" || command === "pnpm") {
      const env = options.env ?? safeGitEnvironment(source);
      return execFileResult(command, args, { cwd: options.cwd, timeoutMs: options.timeoutMs, env });
    }
    const actions = {
      backup: "backup",
      restart: "restart",
      "reload-helper": "reload-updater",
    } as const;
    if (command === "health") return waitForApiHealth(options.timeoutMs);
    return hostControlRequest(source, actions[command], options.timeoutMs);
  };
}

/**
 * Uses `node:http` because `fetch` gives up after five minutes without a response, which a
 * large backup can exceed. The reply body carries the reason an action failed.
 */
function hostControlRequest(
  source: NodeJS.ProcessEnv,
  action: "backup" | "restart" | "reload-updater",
  timeoutMs: number,
): Promise<CommandResult> {
  const failed = (output: string, exitCode: number | null = null): CommandResult => ({
    ok: false,
    exitCode,
    stdout: "",
    output,
  });
  const token = source.RAKAZO_HOST_CONTROL_TOKEN;
  if (!token) return Promise.resolve(failed("Host control is unavailable."));
  return new Promise((resolve) => {
    const unreachable = (error: Error) =>
      resolve(failed(`Host control could not be reached: ${error.message}`));
    const outgoing = httpRequest(
      {
        host: "127.0.0.1",
        port: 7094,
        path: `/${action}`,
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(timeoutMs),
      },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          body = `${body}${chunk}`.slice(-4_000);
        });
        response.on("error", unreachable);
        response.on("end", () => {
          const status = response.statusCode ?? 0;
          resolve(
            status >= 200 && status < 300
              ? { ok: true, exitCode: 0, stdout: "", output: "" }
              : failed(body.trim() || `Host control refused the action (${status}).`, status),
          );
        });
      },
    );
    outgoing.on("error", unreachable);
    outgoing.end();
  });
}

function safeGitEnvironment(source: NodeJS.ProcessEnv): Record<string, string> {
  const keys = [
    "PATH",
    "HOME",
    "LANG",
    "LC_ALL",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
  ];
  return {
    ...Object.fromEntries(keys.flatMap((key) => (source[key] ? [[key, source[key]!]] : []))),
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "true",
    CI: "1",
  };
}

async function waitForApiHealth(timeoutMs: number): Promise<CommandResult> {
  return pollUntil(
    async () => {
      try {
        const response = await fetch("http://127.0.0.1:3100/ready", {
          signal: AbortSignal.timeout(5_000),
        });
        return response.ok ? { ok: true, exitCode: 0, stdout: "", output: "" } : undefined;
      } catch {
        return undefined;
      }
    },
    {
      intervalMs: 2_000,
      timeoutMs,
      onTimeout: () => ({
        ok: false,
        exitCode: null,
        stdout: "",
        output: "The API readiness check timed out.",
      }),
    },
  );
}

function execFileResult(
  command: string,
  args: string[],
  options: {
    cwd: string;
    timeoutMs: number;
    env?: Record<string, string>;
  },
): Promise<CommandResult> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      {
        cwd: options.cwd,
        timeout: options.timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
        shell: false,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: process.env.LANG, ...options.env },
      },
      (error, stdout, stderr) => {
        const outputStdout = String(stdout);
        const output = `${outputStdout}${stderr}`.trimEnd();
        resolve({
          ok: !error,
          exitCode: error && typeof error.code === "number" ? error.code : error ? null : 0,
          stdout: outputStdout,
          output: output.length > 8_000 ? output.slice(-8_000) : output,
        });
      },
    );
  });
}
