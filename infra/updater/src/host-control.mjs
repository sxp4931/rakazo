import { execFile } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";

const SERVICES = ["rakazo-api.service", "rakazo-worker.service", "rakazo-web.service"];
/** Runs from the same checkout where Docker computers are set up, so it is restarted too. */
const OPTIONAL_SERVICE = "rakazo-supervisor.service";
/** Long enough for a service that crashes on startup to show it. */
const SETTLE_MS = 10_000;

function actionsFor(services) {
  return new Map([
    // An update changes code and the database. Bot files, which can be large, stay untouched.
    ["/backup", ["/usr/local/sbin/rakazo-backup-laptop", ["--database-only"]]],
    ["/restart", ["/usr/bin/systemctl", ["restart", ...services]]],
    ["/reload-updater", ["/usr/bin/systemctl", ["restart", "rakazo-source-updater.service"]]],
  ]);
}

function installedServices() {
  const optional = existsSync(`/etc/systemd/system/${OPTIONAL_SERVICE}`);
  return optional ? [...SERVICES, OPTIONAL_SERVICE] : SERVICES;
}

function authorized(header, token) {
  const supplied = header?.slice(0, 7).toLowerCase() === "bearer " ? header.slice(7) : "";
  const expected = Buffer.from(token);
  const actual = Buffer.from(supplied);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function runFixedCommand(action) {
  const [program, args] = action;
  return new Promise((resolve) => {
    execFile(
      program,
      args,
      { timeout: 15 * 60_000, maxBuffer: 1024 * 1024, shell: false },
      (error, stdout, stderr) => {
        // The reason a backup or restart failed is shown to the deployment owner.
        const detail = `${stderr}${stdout}`.trim() || (error?.message ?? "");
        if (error) process.stderr.write(`${program} failed: ${detail.slice(-2_000)}\n`);
        resolve({ ok: !error, detail: detail.slice(-2_000) });
      },
    );
  });
}

export function createHostControlServer(options) {
  return createServer(createHostControlHandler(options));
}

export function createHostControlHandler({
  token,
  run = runFixedCommand,
  schedule = setTimeout,
  settle = () => new Promise((resolve) => schedule(resolve, SETTLE_MS)),
  services = installedServices(),
}) {
  if (!token) throw new Error("RAKAZO_HOST_CONTROL_TOKEN is required");
  const actions = actionsFor(services);
  const attempt = async (action) => {
    const result = await run(action);
    return typeof result === "boolean" ? { ok: result, detail: "" } : result;
  };
  return async (request, response) => {
    const action = actions.get(request.url ?? "");
    request.resume();
    if (request.method !== "POST" || !action) {
      response.writeHead(404).end();
      return;
    }
    if (!authorized(request.headers.authorization, token)) {
      response.writeHead(401).end();
      return;
    }
    // Only the updater's own restart is deferred: it must be able to read this reply first.
    if (request.url === "/reload-updater") {
      response.writeHead(202).end();
      schedule(() => {
        void attempt(action).then(({ ok }) => {
          if (!ok) process.stderr.write(`Host action failed: ${request.url}\n`);
        });
      }, 500);
      return;
    }
    try {
      let result = await attempt(action);
      if (result.ok && request.url === "/restart") {
        // Replying before the services are back would let the health check pass on the old ones.
        await settle();
        // One at a time: asked about several, `is-active` succeeds if any one is running.
        for (const service of services) {
          result = await attempt(["/usr/bin/systemctl", ["is-active", service]]);
          if (!result.ok) {
            result.detail = `${service} did not stay running: ${result.detail}`;
            break;
          }
        }
      }
      if (result.ok) response.writeHead(204).end();
      else response.writeHead(503, { "content-type": "text/plain" }).end(result.detail);
    } catch (error) {
      response.writeHead(503).end(error instanceof Error ? error.message : "");
    }
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const server = createHostControlServer({ token: process.env.RAKAZO_HOST_CONTROL_TOKEN });
  server.listen(7094, "127.0.0.1");
  const stop = () => server.close();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}
