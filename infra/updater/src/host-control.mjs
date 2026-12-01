import { execFile } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";

const SERVICES = ["rakazo-api.service", "rakazo-worker.service", "rakazo-web.service"];
/** Long enough for a service that crashes on startup to show it. */
const SETTLE_MS = 10_000;

const ACTIONS = new Map([
  ["/backup", ["/usr/local/sbin/rakazo-backup-laptop", []]],
  ["/restart", ["/usr/bin/systemctl", ["restart", ...SERVICES]]],
  ["/reload-updater", ["/usr/bin/systemctl", ["restart", "rakazo-source-updater.service"]]],
]);
/** One per service: asked about several, `is-active` succeeds if any one of them is running. */
const VERIFY_RUNNING = SERVICES.map((service) => ["/usr/bin/systemctl", ["is-active", service]]);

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
}) {
  if (!token) throw new Error("RAKAZO_HOST_CONTROL_TOKEN is required");
  const attempt = async (action) => {
    const result = await run(action);
    return typeof result === "boolean" ? { ok: result, detail: "" } : result;
  };
  return async (request, response) => {
    const action = ACTIONS.get(request.url ?? "");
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
        for (const verify of VERIFY_RUNNING) {
          result = await attempt(verify);
          if (!result.ok) {
            result.detail = `${verify[1][1]} did not stay running: ${result.detail}`;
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
