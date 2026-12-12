import { parseEnvFlag } from "../deployment/env-flag.js";
import { ClientError } from "../primitives/client-error.js";
import { signupsOpen } from "./signup-policy.js";

const MULTIUSER_HOSTING_ENV = "RAKAZO_MULTIUSER_HOSTING";

interface MultiuserHostingRefusal {
  setting: string;
  message: string;
}

export function multiuserHostingEnabled(source: NodeJS.ProcessEnv = process.env): boolean {
  return parseEnvFlag(MULTIUSER_HOSTING_ENV, source[MULTIUSER_HOSTING_ENV], false);
}

function computerRefusals(
  source: NodeJS.ProcessEnv,
  sandboxProvider: string,
  supportedSandboxProviders: readonly string[],
): MultiuserHostingRefusal[] {
  const refusals: MultiuserHostingRefusal[] = [];
  if (source.COMPUTER_DEFAULT_MODE?.trim() !== "dedicated") {
    refusals.push({
      setting: "COMPUTER_DEFAULT_MODE",
      message:
        "COMPUTER_DEFAULT_MODE=dedicated is required; Team computers share one runtime instead of isolating each bot.",
    });
  }
  const requestedProvider = source.SANDBOX_PROVIDER?.trim();
  if (!requestedProvider) {
    refusals.push({
      setting: "SANDBOX_PROVIDER",
      message: `SANDBOX_PROVIDER must explicitly name ${supportedSandboxProviders.join(" or ")}; the default and the none fallback are refused.`,
    });
  } else if (!supportedSandboxProviders.includes(requestedProvider)) {
    refusals.push({
      setting: "SANDBOX_PROVIDER",
      message: `SANDBOX_PROVIDER must be ${supportedSandboxProviders.join(" or ")}. Host, team, local, fake, none and other providers are refused.`,
    });
  } else if (sandboxProvider !== requestedProvider) {
    refusals.push({
      setting: "SANDBOX_PROVIDER",
      message: `SANDBOX_PROVIDER=${requestedProvider} resolved to ${sandboxProvider}; a missing or unusable provider is refused instead of falling back.`,
    });
  }
  if (parseEnvFlag("COMPUTER_SETTINGS_ENABLED", source.COMPUTER_SETTINGS_ENABLED, false)) {
    refusals.push({
      setting: "COMPUTER_SETTINGS_ENABLED",
      message:
        "COMPUTER_SETTINGS_ENABLED must be false; Settings must not override the isolated provider.",
    });
  }
  if (parseEnvFlag("USER_DEVICES_ENABLED", source.USER_DEVICES_ENABLED, true)) {
    refusals.push({
      setting: "USER_DEVICES_ENABLED",
      message:
        "USER_DEVICES_ENABLED=false is required so users cannot run bots on their own computers.",
    });
  }
  if (source.SANDBOX_HOST_URL?.trim() || source.SANDBOX_HOST_TOKEN?.trim()) {
    refusals.push({
      setting: "SANDBOX_HOST_URL / SANDBOX_HOST_TOKEN",
      message: "Host computer overrides must be unset in a hosted multiuser deployment.",
    });
  }
  return refusals;
}

function accountRefusals(source: NodeJS.ProcessEnv): MultiuserHostingRefusal[] {
  const refusals: MultiuserHostingRefusal[] = [];
  if (signupsOpen(source.SIGNUPS_ENABLED)) {
    refusals.push({
      setting: "SIGNUPS_ENABLED",
      message:
        "SIGNUPS_ENABLED=false is required; open or unset signup lets anyone who reaches the server create an account.",
    });
  }
  if (parseEnvFlag("MESSAGING_OPEN_SIGNUP", source.MESSAGING_OPEN_SIGNUP, false)) {
    refusals.push({
      setting: "MESSAGING_OPEN_SIGNUP",
      message: "MESSAGING_OPEN_SIGNUP must be false; chat senders must not auto-create accounts.",
    });
  }
  if (parseEnvFlag("OIDC_ALLOW_SIGNUP_BYPASS", source.OIDC_ALLOW_SIGNUP_BYPASS, false)) {
    refusals.push({
      setting: "OIDC_ALLOW_SIGNUP_BYPASS",
      message:
        "OIDC_ALLOW_SIGNUP_BYPASS must be false; identity-provider signup must follow policy.",
    });
  }
  if (source.RAKAZO_DESKTOP_STACK_TOKEN?.trim()) {
    refusals.push({
      setting: "RAKAZO_DESKTOP_STACK_TOKEN",
      message:
        "RAKAZO_DESKTOP_STACK_TOKEN must be unset; a local desktop stack must not create accounts.",
    });
  }
  return refusals;
}

function secureOrigin(value: string | undefined, setting: string): MultiuserHostingRefusal[] {
  if (!value) return [];
  try {
    if (new URL(value).protocol === "https:") return [];
  } catch {
    // Fall through to the refusal; the caller has its own origin parser too.
  }
  return [
    {
      setting,
      message: `${setting} must be an HTTPS origin in a hosted multiuser deployment.`,
    },
  ];
}

function throwRefusals(refusals: MultiuserHostingRefusal[]): void {
  if (refusals.length === 0) return;
  throw new Error(
    `RAKAZO_MULTIUSER_HOSTING refused this configuration:\n- ${refusals
      .map((refusal) => `${refusal.setting}: ${refusal.message}`)
      .join("\n- ")}`,
  );
}

/** API-side check: computer placement, account creation policy and transport. */
export function assertMultiuserHostingConfig(input: {
  source: NodeJS.ProcessEnv;
  sandboxProvider: string;
  supportedSandboxProviders: readonly string[];
  webOrigin: string;
  authUrl: string;
}): void {
  if (!multiuserHostingEnabled(input.source)) return;
  throwRefusals([
    ...computerRefusals(input.source, input.sandboxProvider, input.supportedSandboxProviders),
    ...accountRefusals(input.source),
    ...secureOrigin(input.webOrigin, "WEB_ORIGIN"),
    ...secureOrigin(input.authUrl, "BETTER_AUTH_URL"),
  ]);
}

/** Worker-side check: the worker must not run computers on an unsafe provider either. */
export function assertMultiuserHostingComputerConfig(input: {
  source: NodeJS.ProcessEnv;
  sandboxProvider: string;
  supportedSandboxProviders: readonly string[];
}): void {
  if (!multiuserHostingEnabled(input.source)) return;
  throwRefusals(
    computerRefusals(input.source, input.sandboxProvider, input.supportedSandboxProviders),
  );
}

/** Runtime gate for a provider reference alone, used by the sandbox dispatch wrapper. */
export function assertMultiuserHostingComputerRef(
  computer: { kind: string; providerRef?: string | null },
  supportedKinds: readonly string[],
  source: NodeJS.ProcessEnv = process.env,
): void {
  if (!multiuserHostingEnabled(source)) return;
  if (!supportedKinds.includes(computer.kind))
    throw new ClientError(
      "FORBIDDEN",
      `RAKAZO_MULTIUSER_HOSTING refuses ${computer.kind || "an unknown"} computer operations; this deployment requires ${supportedKinds.join(" or ")}.`,
    );
  if (
    computer.providerRef !== undefined &&
    computer.providerRef !== null &&
    !/^rakazo-[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(computer.providerRef)
  )
    throw new ClientError(
      "FORBIDDEN",
      "RAKAZO_MULTIUSER_HOSTING refuses a legacy or unsupported computer reference until the machine is migrated.",
    );
}

/**
 * Runtime gate for a stored Computer row. Creation checks are not enough: rows made before the
 * profile was enabled still carry a Team scope, another provider kind, or a legacy/remote
 * provider reference. Refuse them before a boot, attach or execution lease can use the machine.
 */
export function assertMultiuserHostingComputerRecord(
  computer: {
    scope: string;
    kind: string;
    providerRef?: string | null;
    ownConnection?: boolean;
  },
  supportedKinds: readonly string[],
  source: NodeJS.ProcessEnv = process.env,
): void {
  if (!multiuserHostingEnabled(source)) return;
  const refusal = (message: string) => {
    throw new ClientError("FORBIDDEN", message);
  };
  if (computer.scope !== "dedicated")
    refusal(
      "This computer is not dedicated. RAKAZO_MULTIUSER_HOSTING refuses Team and shared computers until they are migrated to dedicated computers.",
    );
  if (!supportedKinds.includes(computer.kind))
    refusal(
      `This computer runs on ${computer.kind || "an unknown provider"}. RAKAZO_MULTIUSER_HOSTING refuses it until the computer is migrated to ${supportedKinds.join(" or ")}.`,
    );
  if (
    computer.providerRef !== undefined &&
    computer.providerRef !== null &&
    !/^rakazo-[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(computer.providerRef)
  )
    refusal(
      "This computer has a legacy or unsupported provider reference. RAKAZO_MULTIUSER_HOSTING refuses it until the computer is migrated.",
    );
  if (computer.ownConnection)
    refusal(
      "This computer uses an account-connected provider. RAKAZO_MULTIUSER_HOSTING requires the deployment's computer provider.",
    );
}

/**
 * Refuse an explicit Team computer request. The default mode is checked at boot; this closes
 * the per-request override that could otherwise still create a shared computer.
 */
export function assertMultiuserHostingComputerMode(
  mode: string | null | undefined,
  source: NodeJS.ProcessEnv = process.env,
): void {
  if (!multiuserHostingEnabled(source)) return;
  if (mode === "team") {
    throw new ClientError(
      "BAD_REQUEST",
      "Team computers are disabled by RAKAZO_MULTIUSER_HOSTING; create a dedicated computer instead.",
    );
  }
}
