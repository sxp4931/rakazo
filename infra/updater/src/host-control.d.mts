import type { IncomingMessage, Server, ServerResponse } from "node:http";

export interface HostControlOptions {
  token: string | undefined;
  run?: (action: [string, string[]]) => Promise<boolean | { ok: boolean; detail: string }>;
  schedule?: (work: () => void, delay: number) => unknown;
  settle?: () => Promise<unknown>;
  services?: string[];
}

export function createHostControlServer(options: HostControlOptions): Server;
export function createHostControlHandler(
  options: HostControlOptions,
): (request: IncomingMessage, response: ServerResponse) => Promise<void>;
