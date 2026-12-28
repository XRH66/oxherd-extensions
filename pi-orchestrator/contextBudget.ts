// Where the context is compacted, and when to say that it is getting large. Pi compacts at "window minus a reserve", and
// that reserve is set per model in settings.json, so a new account or model would run on until its window is full. Here
// one setting (contextLimit) gives the reserve for every model. Pi still decides when to look and does the compacting.

import { type ExtensionContext, SettingsManager } from "@earendil-works/pi-coding-agent";

/** What the user picked: a number of tokens, or all the model takes. */
export type ContextLimit = "400000" | "max";

const COMPACT_SHARE = 0.9;
/** Room for the reply; Pi keeps the same. */
const MIN_RESERVE_TOKENS = 16_384;
const FIRST_HINT_SHARE = 0.6;
const REPEAT_SHARE = 0.15;
/** Even a model with a huge window gets slower and more expensive past this. */
const FIRST_HINT_MAX_TOKENS = 200_000;
/** Survives a reload of this file, so Pi's own method is never wrapped twice. */
const ORIGINAL = Symbol.for("pi-orchestrator:getCompactionSettings");

export function compactionPoint(limit: ContextLimit, window: number): number {
  const top = limit === "max" ? window : Math.min(Number(limit), window);
  return Math.floor(Math.min(top * COMPACT_SHARE, window - Math.min(MIN_RESERVE_TOKENS, window / 4)));
}

/** Every session of this process asks through here from now on, open ones included; a changed limit counts at once. */
export function applyContextLimit(readLimit: () => ContextLimit, log: (message: string) => void): void {
  const proto = SettingsManager.prototype as any;
  const original = (proto[ORIGINAL] ??= proto.getCompactionSettings);
  if (typeof original !== "function") {
    log("[pi-orchestrator] 这个版本的 Pi 没有 getCompactionSettings，上下文上限没有生效");
    return;
  }
  proto.getCompactionSettings = function (model?: { api?: string; contextWindow?: number }) {
    const settings = original.call(this, model);
    const window = model?.contextWindow ?? 0;
    // A virtual model is not the one that answers, so its window says nothing.
    if (window <= 0 || model?.api === "pi-virtual") return settings;
    return { ...settings, reserveTokens: window - compactionPoint(readLimit(), window) };
  };
}

export interface ContextBudget {
  /** Tokens at which Pi compacts. */
  compactAt: number;
  firstHint: number;
  repeatEvery: number;
}

export function contextBudget(ctx: ExtensionContext, limit: ContextLimit): ContextBudget {
  const compactAt = compactionPoint(limit, ctx.getContextUsage()?.contextWindow || 400_000);
  const firstHint = Math.min(compactAt * FIRST_HINT_SHARE, FIRST_HINT_MAX_TOKENS);
  return { compactAt, firstHint, repeatEvery: (firstHint * REPEAT_SHARE) / FIRST_HINT_SHARE };
}
