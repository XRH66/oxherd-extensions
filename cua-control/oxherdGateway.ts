// extensions/cua-control/oxherdGateway.ts
// Talks to the Oxherd UI-control gateway. The state file is read on every request because a restarted gateway
// writes a new key; without a running Oxherd UI a call answers no_window instead of throwing.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export type Outcome<T = unknown> = { ok: true; data: T } | { ok: false; error: { code: string; message: string } };

export interface Tab {
  id: string;
  kind: "web" | "file" | "panel" | "software";
  title: string;
  url?: string;
  path?: string;
  shown: boolean;
  loading?: boolean;
}

export interface PageRead {
  tab?: string;
  title: string;
  url: string;
  /** Something never finished loading and was stopped, so the text may be incomplete. */
  cut?: boolean;
  lines: string[];
  refs: Record<string, string>;
  more: number;
  next: number;
}

export interface Change {
  url?: string;
  title?: string;
  added: string[];
  removed: number;
  refs: Record<string, string>;
  page?: PageRead;
}

export type Step =
  | { click: number | [number, number] }
  | { fill: number; text: string; enter?: boolean }
  | { select: number; text: string }
  | { press: string }
  | { scroll: "down" | "up" | "top" | "bottom" | number }
  | { drag: [number, number, number, number] }
  | { waitFor: string }
  | { hover: number };

export interface GateOptions {
  session: string;
  need: "desktop" | "any";
  signal?: AbortSignal;
  timeoutMs?: number;
}

export const NO_WINDOW_MESSAGE = "Oxherd 没有在运行，操作不了界面。";
const CUT_OFF_MESSAGE = "操作途中和 Oxherd 断开了，不确定做完没有。先用 oxherd_look 看一眼再继续。";
const RUN_PATH = "/api/x-harness/ui-control/run";
const RETRY_MS = 1_000;

/** Same state root as software mode: XHARNESS_STATE_DIR wins, otherwise the local app data folder. */
export function stateRoot(): string {
  const env = process.env;
  return env.XHARNESS_STATE_DIR || path.join(env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "pi-web-win11");
}

export function gatewayFile(): string {
  return path.join(stateRoot(), "ui-control", "gateway.json");
}

/** A sub-agent works for the conversation that started it. */
export function sessionOf(ctx: { sessionManager: { getSessionId(): string } }): string {
  const parent = process.env.PI_SUBAGENT_CHILD === "1" ? process.env.PI_SUBAGENT_PARENT_SESSION?.trim() || undefined : undefined;
  return parent ?? ctx.sessionManager.getSessionId();
}

const noWindow = (): Outcome<never> => ({ ok: false, error: { code: "no_window", message: NO_WINDOW_MESSAGE } });

function readGateway(): { url: string; key: string } | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(gatewayFile(), "utf8")) as { url?: unknown; key?: unknown } | null;
    if (!parsed || typeof parsed.url !== "string" || parsed.url === "" || typeof parsed.key !== "string" || parsed.key === "") return null;
    return { url: parsed.url, key: parsed.key };
  } catch {
    return null;
  }
}

/** Only a refused connection is tried again: once the request is out, a second one could click or submit twice. */
const refused = (err: unknown): boolean => (err as { cause?: { code?: string } })?.cause?.code === "ECONNREFUSED";

export async function call<T = unknown>(action: string, args: Record<string, unknown>, options: GateOptions): Promise<Outcome<T>> {
  const { session, need, signal, timeoutMs } = options;
  for (let attempt = 0; ; attempt += 1) {
    signal?.throwIfAborted();
    const gateway = readGateway();
    if (gateway === null) return noWindow();
    try {
      const response = await fetch(gateway.url + RUN_PATH, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Oxherd-Key": gateway.key },
        body: JSON.stringify({ session, action, args, need, timeoutMs }),
        signal,
      });
      return response.ok ? (await response.json()) as Outcome<T> : noWindow();
    } catch (err) {
      signal?.throwIfAborted();
      if (!refused(err)) return { ok: false, error: { code: "window_gone", message: CUT_OFF_MESSAGE } };
      if (attempt > 0) return noWindow();
      await delay(RETRY_MS, undefined, { signal });
    }
  }
}
