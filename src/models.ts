import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  buildAuthHeaders,
  getQoderBaseUrl,
  getQoderCNFriendlyModelInfo,
  getQoderMode,
  isQoderCNMode,
  logCosyRequest,
  logCosyResponse,
} from "./cosy.js";
import { isQoderDebugEnabled, logDebug } from "./debug-log.js";
import {
  getQoderGatewayModelListURLs,
  isQoderTransportError,
  reportQoderEndpointFailure,
} from "./endpoints.js";
import { withQoderHttpTimeout } from "./http.js";

export const ZERO_COST = Object.freeze({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

export interface QoderThinkingDef {
  mode: "effort";
  efforts: string[];
  defaultLevel?: string;
  /** Whether the model exposes a disabled mode (catalog `thinking_config.disabled`). */
  canDisable?: boolean;
}

/** Shape of a single entry returned by the Qoder /model/list endpoint. */
export interface QoderModelEntry {
  key?: string;
  enable?: boolean;
  display_name?: string;
  max_input_tokens?: number;
  max_output_tokens?: number;
  context_config?: Record<string, { token_count?: number; is_default?: boolean }>;
  is_vl?: boolean;
  is_reasoning?: boolean;
  /** Relative credit multiplier (× the base plan price). 0 = free, 1 = base. */
  price_factor?: number;
  thinking_config?: {
    enabled?: {
      efforts?: Record<string, { description?: string; is_default?: boolean }>;
    };
    /** Present only for models that can turn thinking off (e.g. Cantus has none). */
    disabled?: { description?: string };
  };
  source?: string;
  [key: string]: unknown;
}

/** Merge app and chat catalogs, preferring app metadata and preserving chat-only models. */
export function qoderCatalogEntries(listing: { app?: QoderModelEntry[]; chat?: QoderModelEntry[] }): QoderModelEntry[] {
  const app = Array.isArray(listing.app) ? listing.app : [];
  const chat = Array.isArray(listing.chat) ? listing.chat : [];
  const entries = [...app];
  let after = -1;
  for (const entry of chat) {
    const index = entries.findIndex((candidate) => candidate.key === entry.key);
    if (index >= 0) after = index;
    else entries.splice(++after, 0, entry);
  }
  return entries;
}

export interface QoderModelDef {
  id: string;
  name: string;
  api: "qoder-api";
  provider: "qoder" | "qoder-cn";
  baseUrl: string;
  reasoning: boolean;
  supportsEffort: boolean;
  /** Explicit thinking effort surface forwarded to the host (pi thinking levels). */
  thinking?: QoderThinkingDef;
  input: ("text" | "image")[];
  cost: typeof ZERO_COST;
  contextWindow: number;
  maxTokens: number;
  /** Relative credit multiplier from /model/list (× base plan price). */
  priceFactor?: number;
  description?: string;
}

/**
 * Format a Qoder price factor (relative credit multiplier) for display, e.g.
 * `1` -> " 1", `1.6` -> " 1.6", `0` -> " 0". Returns "" when the
 * factor is unknown so the model name stays clean.
 */
export function formatQoderPriceFactor(pf: number | undefined): string {
  if (pf === undefined || Number.isNaN(pf)) return "";
  const text = Number.isInteger(pf) ? String(pf) : pf.toFixed(2).replace(/\.?0+$/, "");
  return ` ${text}`;
}

// ---------------------------------------------------------------------------
// Static fallback catalogs (used when the live catalog is unreachable).
// Snapshot of the live /model/list response (names, ids, price factors,
// context, thinking surface). Regenerate from the local models cache when
// qoder changes its catalog; stale entries are dead options in /model.
// ---------------------------------------------------------------------------

export const staticModels: QoderModelDef[] = [
  {
    id: "auto",
    name: "Auto",
    api: "qoder-api",
    provider: "qoder",
    baseUrl: "https://api.qoder.sh/",
    reasoning: false,
    supportsEffort: false,
    input: ["text", "image"],
    cost: ZERO_COST,
    contextWindow: 1000000,
    maxTokens: 32768,
    priceFactor: 0.5,
  },
  {
    id: "ultimate",
    name: "Ultimate",
    api: "qoder-api",
    provider: "qoder",
    baseUrl: "https://api.qoder.sh/",
    reasoning: true,
    supportsEffort: true,
    thinking: { mode: "effort", efforts: ["xhigh", "high", "low", "max", "medium"], defaultLevel: "high" },
    input: ["text", "image"],
    cost: ZERO_COST,
    contextWindow: 1000000,
    maxTokens: 32768,
    priceFactor: 2,
  },
  {
    id: "efficient",
    name: "Efficient",
    api: "qoder-api",
    provider: "qoder",
    baseUrl: "https://api.qoder.sh/",
    reasoning: false,
    supportsEffort: false,
    input: ["text", "image"],
    cost: ZERO_COST,
    contextWindow: 200000,
    maxTokens: 32768,
    priceFactor: 0,
  },
  {
    id: "smodel",
    name: "Sonus",
    api: "qoder-api",
    provider: "qoder",
    baseUrl: "https://api.qoder.sh/",
    reasoning: true,
    supportsEffort: true,
    thinking: { mode: "effort", efforts: ["xhigh", "high", "low", "max", "medium"], defaultLevel: "high" },
    input: ["text", "image"],
    cost: ZERO_COST,
    contextWindow: 1000000,
    maxTokens: 32768,
    priceFactor: 8,
  },
  {
    id: "cmodel",
    name: "Cantus",
    api: "qoder-api",
    provider: "qoder",
    baseUrl: "https://api.qoder.sh/",
    reasoning: true,
    supportsEffort: true,
    thinking: { mode: "effort", efforts: ["xhigh", "high", "low", "max", "medium"], defaultLevel: "high" },
    input: ["text", "image"],
    cost: ZERO_COST,
    contextWindow: 1000000,
    maxTokens: 32768,
    priceFactor: 4,
  },
  {
    id: "qmodel_latest",
    name: "Qwen4-Max-Preview",
    api: "qoder-api",
    provider: "qoder",
    baseUrl: "https://api.qoder.sh/",
    reasoning: true,
    supportsEffort: true,
    thinking: { mode: "effort", efforts: ["xhigh", "high", "low"], defaultLevel: "xhigh", canDisable: true },
    input: ["text", "image"],
    cost: ZERO_COST,
    contextWindow: 1000000,
    maxTokens: 32768,
    priceFactor: 0.1,
  },
  {
    id: "qmodel_38max",
    name: "Qwen3.8-Max",
    api: "qoder-api",
    provider: "qoder",
    baseUrl: "https://api.qoder.sh/",
    reasoning: true,
    supportsEffort: true,
    thinking: { mode: "effort", efforts: ["xhigh", "low", "medium"], defaultLevel: "medium", canDisable: true },
    input: ["text", "image"],
    cost: ZERO_COST,
    contextWindow: 1000000,
    maxTokens: 32768,
    priceFactor: 0.5,
  },
  {
    id: "qfmodel",
    name: "Qwen3.8-Flash",
    api: "qoder-api",
    provider: "qoder",
    baseUrl: "https://api.qoder.sh/",
    reasoning: true,
    supportsEffort: true,
    thinking: { mode: "effort", efforts: ["xhigh", "low", "medium"], defaultLevel: "medium", canDisable: true },
    input: ["text", "image"],
    cost: ZERO_COST,
    contextWindow: 1000000,
    maxTokens: 32768,
    priceFactor: 0.1,
  },
  {
    id: "kmodel_latest",
    name: "Kimi-K3.1-Pro",
    api: "qoder-api",
    provider: "qoder",
    baseUrl: "https://api.qoder.sh/",
    reasoning: true,
    supportsEffort: true,
    thinking: { mode: "effort", efforts: ["high", "low", "max"], defaultLevel: "high" },
    input: ["text", "image"],
    cost: ZERO_COST,
    contextWindow: 1000000,
    maxTokens: 32768,
    priceFactor: 1,
  },
  {
    id: "kmodel",
    name: "Kimi-K2.8-Preview",
    api: "qoder-api",
    provider: "qoder",
    baseUrl: "https://api.qoder.sh/",
    reasoning: true,
    supportsEffort: true,
    thinking: { mode: "effort", efforts: ["high", "low", "max"], defaultLevel: "high" },
    input: ["text", "image"],
    cost: ZERO_COST,
    contextWindow: 1000000,
    maxTokens: 32768,
    priceFactor: 0.8,
  },
  {
    id: "gmodel",
    name: "GLM-5.3",
    api: "qoder-api",
    provider: "qoder",
    baseUrl: "https://api.qoder.sh/",
    reasoning: true,
    supportsEffort: true,
    thinking: { mode: "effort", efforts: ["high", "low", "max"], defaultLevel: "high" },
    input: ["text", "image"],
    cost: ZERO_COST,
    contextWindow: 1000000,
    maxTokens: 32768,
    priceFactor: 0.8,
  },
  {
    id: "gfmodel",
    name: "GLM-5.3-Flash",
    api: "qoder-api",
    provider: "qoder",
    baseUrl: "https://api.qoder.sh/",
    reasoning: true,
    supportsEffort: true,
    thinking: { mode: "effort", efforts: ["high", "max"], defaultLevel: "max" },
    input: ["text", "image"],
    cost: ZERO_COST,
    contextWindow: 1000000,
    maxTokens: 32768,
    priceFactor: 0.1,
  },
  {
    id: "dmodel",
    name: "DeepSeek-V4-Pro",
    api: "qoder-api",
    provider: "qoder",
    baseUrl: "https://api.qoder.sh/",
    reasoning: true,
    supportsEffort: true,
    thinking: { mode: "effort", efforts: ["high", "max"], defaultLevel: "max", canDisable: true },
    input: ["text", "image"],
    cost: ZERO_COST,
    contextWindow: 1000000,
    maxTokens: 32768,
    priceFactor: 0.5,
  },
  {
    id: "dfmodel",
    name: "DeepSeek-Flash",
    api: "qoder-api",
    provider: "qoder",
    baseUrl: "https://api.qoder.sh/",
    reasoning: true,
    supportsEffort: true,
    thinking: { mode: "effort", efforts: ["high", "max", "low"], defaultLevel: "high", canDisable: true },
    input: ["text", "image"],
    cost: ZERO_COST,
    contextWindow: 1000000,
    maxTokens: 32768,
    priceFactor: 0.1,
  },
  {
    id: "mmodel",
    name: "MiniMax-M3.1-Flash",
    api: "qoder-api",
    provider: "qoder",
    baseUrl: "https://api.qoder.sh/",
    reasoning: true,
    supportsEffort: true,
    thinking: { mode: "effort", efforts: ["xhigh", "high", "low", "max", "medium"], defaultLevel: "xhigh" },
    input: ["text", "image"],
    cost: ZERO_COST,
    contextWindow: 1000000,
    maxTokens: 32768,
    priceFactor: 0.1,
  },
];

export const staticCnModels: QoderModelDef[] = [
  {
    id: "auto",
    name: "Auto · Qoder CN",
    api: "qoder-api",
    provider: "qoder-cn",
    baseUrl: getQoderBaseUrl("cn"),
    reasoning: true,
    supportsEffort: false,
    input: ["text", "image"],
    cost: ZERO_COST,
    contextWindow: 180000,
    maxTokens: 32768,
    priceFactor: 1,
    description: "Qoder CN smart routing; live catalog reports 180K max input.",
  },
  {
    id: "qwen3.7-max",
    name: "Qwen 3.7 Max · Qoder CN",
    api: "qoder-api",
    provider: "qoder-cn",
    baseUrl: getQoderBaseUrl("cn"),
    reasoning: true,
    supportsEffort: false,
    input: ["text", "image"],
    cost: ZERO_COST,
    contextWindow: 1000000,
    maxTokens: 32768,
    priceFactor: 0.5,
    description: "Qoder CN qmodel_latest; context options 200K/400K/1M.",
  },
  {
    id: "qwen3.7-plus",
    name: "Qwen 3.7 Plus · Qoder CN",
    api: "qoder-api",
    provider: "qoder-cn",
    baseUrl: getQoderBaseUrl("cn"),
    reasoning: true,
    supportsEffort: false,
    input: ["text"],
    cost: ZERO_COST,
    contextWindow: 1000000,
    maxTokens: 32768,
    priceFactor: 0.1,
    description: "Qoder CN qmodel; context options 200K/400K/1M.",
  },
  {
    id: "qwen3.6-flash",
    name: "Qwen 3.6 Flash · Qoder CN",
    api: "qoder-api",
    provider: "qoder-cn",
    baseUrl: getQoderBaseUrl("cn"),
    reasoning: true,
    supportsEffort: false,
    input: ["text"],
    cost: ZERO_COST,
    contextWindow: 1000000,
    maxTokens: 32768,
    priceFactor: 0.1,
    description: "Qoder CN q36fmodel; context options 200K/400K/1M.",
  },
  {
    id: "deepseek-v4-pro",
    name: "DeepSeek V4 Pro · Qoder CN",
    api: "qoder-api",
    provider: "qoder-cn",
    baseUrl: getQoderBaseUrl("cn"),
    reasoning: true,
    supportsEffort: true,
    thinking: { mode: "effort", efforts: ["high", "max"], defaultLevel: "max" },
    input: ["text"],
    cost: ZERO_COST,
    contextWindow: 1000000,
    maxTokens: 32768,
    priceFactor: 0.8,
    description: "Qoder CN dmodel; context options 200K/400K/1M.",
  },
  {
    id: "deepseek-v4-flash",
    name: "DeepSeek V4 Flash · Qoder CN",
    api: "qoder-api",
    provider: "qoder-cn",
    baseUrl: getQoderBaseUrl("cn"),
    reasoning: true,
    supportsEffort: true,
    thinking: { mode: "effort", efforts: ["high", "max"], defaultLevel: "max" },
    input: ["text"],
    cost: ZERO_COST,
    contextWindow: 1000000,
    maxTokens: 32768,
    priceFactor: 0.3,
    description: "Qoder CN dfmodel; context options 200K/400K/1M.",
  },
  {
    id: "glm-5.2",
    name: "GLM 5.2 · Qoder CN",
    api: "qoder-api",
    provider: "qoder-cn",
    baseUrl: getQoderBaseUrl("cn"),
    reasoning: true,
    supportsEffort: false,
    input: ["text", "image"],
    cost: ZERO_COST,
    contextWindow: 200000,
    maxTokens: 32768,
    priceFactor: 0.5,
    description: "Qoder CN gm51model; live catalog currently displays GLM-5.2 with 200K context.",
  },
  {
    id: "kimi-k2.6",
    name: "Kimi K2.6 · Qoder CN",
    api: "qoder-api",
    provider: "qoder-cn",
    baseUrl: getQoderBaseUrl("cn"),
    reasoning: true,
    supportsEffort: false,
    input: ["text", "image"],
    cost: ZERO_COST,
    contextWindow: 256000,
    maxTokens: 32768,
    priceFactor: 0.3,
    description: "Qoder CN kmodel; context option 256K.",
  },
  {
    id: "minimax-m2.7",
    name: "MiniMax M2.7 · Qoder CN",
    api: "qoder-api",
    provider: "qoder-cn",
    baseUrl: getQoderBaseUrl("cn"),
    reasoning: false,
    supportsEffort: false,
    input: ["text"],
    cost: ZERO_COST,
    contextWindow: 200000,
    maxTokens: 32768,
    priceFactor: 0.2,
    description: "Qoder CN mmodel; live catalog reports 200K context.",
  },
];

// ---------------------------------------------------------------------------
// Local model cache
// ---------------------------------------------------------------------------

function getQoderCachePath(mode?: string): string {
  return join(
    homedir(),
    ".pi",
    "agent",
    isQoderCNMode(mode) ? "qoder-cn-models-cache.json" : "qoder-models-cache.json",
  );
}

/**
 * Forward the upstream thinking effort surface (e.g. `high`/`max` for
 * DeepSeek V4) as explicit model metadata so the host offers exactly the
 * wire-supported levels instead of inferring a generic fallback ladder.
 */
export function deriveQoderThinking(entry: QoderModelEntry, isReasoning: boolean): QoderThinkingDef | undefined {
  if (!isReasoning) return undefined;
  const effortsObj = entry.thinking_config?.enabled?.efforts;
  if (!effortsObj || typeof effortsObj !== "object") return undefined;
  const efforts = Object.keys(effortsObj);
  if (efforts.length === 0) return undefined;
  const defaultEffort = Object.entries(effortsObj).find(([, cfg]) => cfg?.is_default)?.[0];
  return {
    mode: "effort",
    efforts,
    canDisable: !!entry.thinking_config?.disabled,
    ...(defaultEffort ? { defaultLevel: defaultEffort } : {}),
  };
}

/**
 * Build a pi `thinkingLevelMap` from the qoder-supplied effort surface.
 *
 * `off` is available only when the model exposes a disabled mode (catalog
 * `thinking_config.disabled`, sent as effort `"none"`); models without it (e.g.
 * Cantus) reject that effort with `provider_error`, so the host hides the level
 * instead of offering one that cannot be honoured. For every pi level that qoder
 * actually exposes (from `thinking_config.enabled.efforts`, e.g. `["high","max"]`
 * for DeepSeek V4), map it to its qoder wire value; levels qoder does not support
 * are set to `null` so the host hides them. This makes the /model selector show
 * exactly what qoder returns, not a generic pi ladder.
 */
export function qoderThinkingLevelMap(m: QoderModelDef): Record<string, string | null> {
  const def = m.thinking;
  if (!def) return {};
  const efforts = new Set(def.efforts);
  // pi level -> qoder wire value (same name, except "off" -> "none")
  const piLevels = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
  const map: Record<string, string | null> = { off: def.canDisable ? "none" : null };
  for (const level of piLevels) {
    map[level] = efforts.has(level) ? level : null;
  }
  return map;
}

export function getCachedModels(mode?: string): QoderModelDef[] {
  const cachePath = getQoderCachePath(mode);
  if (existsSync(cachePath)) {
    try {
      const data = JSON.parse(readFileSync(cachePath, "utf8"));
      if (data && Array.isArray(data.models)) return data.models;
    } catch {}
  }
  return isQoderCNMode(mode) ? staticCnModels : staticModels;
}

export function getCachedModelConfig(modelKey: string, mode?: string): QoderModelEntry | null {
  const cachePath = getQoderCachePath(mode);
  if (existsSync(cachePath)) {
    try {
      const data = JSON.parse(readFileSync(cachePath, "utf8"));
      if (data?.configs?.[modelKey]) {
        return withMaxContextAsDefault(data.configs[modelKey] as QoderModelEntry);
      }
    } catch {}
  }

  if (isQoderCNMode(mode)) {
    const reasoningModels = new Set([
      "qoder-cn",
      "auto",
      "qmodel_latest",
      "qmodel",
      "q36fmodel",
      "qfmodel",
      "dmodel",
      "gm51model",
      "kmodel",
      "qwen3.7-max",
      "qwen3.7-plus",
      "qwen3.6-plus",
      "qwen3.6-flash",
      "deepseek-v4-pro",
      "glm-5.2",
      "glm-5.1",
      "kimi-k2.6",
    ]);
    return {
      key: modelKey,
      is_reasoning: reasoningModels.has(modelKey),
      max_output_tokens: 32768,
      source: "system",
    };
  }

  return null;
}

/** Prefer the largest context option when Qoder exposes selectable contexts. */
function withMaxContextAsDefault(entry: QoderModelEntry): QoderModelEntry {
  const contextConfig = entry.context_config;
  if (!contextConfig || typeof contextConfig !== "object") return entry;

  const maxTokenCount = Math.max(
    ...Object.values(contextConfig).map((config) => (typeof config?.token_count === "number" ? config.token_count : 0)),
  );
  if (maxTokenCount <= 0) return entry;

  return {
    ...entry,
    context_config: Object.fromEntries(
      Object.entries(contextConfig).map(([name, config]) => [
        name,
        { ...config, is_default: config.token_count === maxTokenCount },
      ]),
    ),
  };
}

export function isCacheStale(mode?: string): boolean {
  const cachePath = getQoderCachePath(mode);
  if (!existsSync(cachePath)) return true;
  try {
    const data = JSON.parse(readFileSync(cachePath, "utf8"));
    if (!data || typeof data.updatedAt !== "number") return true;
    return Date.now() - data.updatedAt > 3600_000; // stale if older than 1 hour
  } catch {
    return true;
  }
}

export async function updateQoderModelsCache(
  authToken: string,
  userID: string,
  name: string,
  email: string,
  mode: string = getQoderMode(),
): Promise<void> {
  const modelListURLs = await getQoderGatewayModelListURLs(mode);
  const startedAt = Date.now();
  try {
    let resData: { app?: QoderModelEntry[]; chat?: QoderModelEntry[] } | null | undefined;
    for (let i = 0; i < modelListURLs.length; i++) {
      const modelListURL = modelListURLs[i];
      if (isQoderDebugEnabled()) logDebug("models", { event: "request", mode, url: modelListURL });
      try {
        const headers = buildAuthHeaders(null, modelListURL, { userID, authToken, name, email });
        logCosyRequest("GET", modelListURL, headers);

        resData = await withQoderHttpTimeout("model list request", undefined, async (signal) => {
          const response = await fetch(modelListURL, {
            method: "GET",
            headers: { Accept: "application/json", ...headers },
            signal,
          });
          await logCosyResponse(modelListURL, response);
          if (isQoderDebugEnabled()) {
            logDebug("models", {
              event: "response",
              mode,
              status: response.status,
              elapsedMs: Date.now() - startedAt,
            });
          }
          if (response.status === 502 || response.status === 503 || response.status === 504) return undefined;
          if (!response.ok) return null;
          return (await response.json()) as { app?: QoderModelEntry[]; chat?: QoderModelEntry[] };
        });
        if (resData !== undefined) break;
        reportQoderEndpointFailure(modelListURL);
      } catch (error) {
        if (i === modelListURLs.length - 1 || !isQoderTransportError(error)) throw error;
        reportQoderEndpointFailure(modelListURL);
      }
    }
    if (!resData) return;

    const catalogModels = qoderCatalogEntries(resData);
    if (catalogModels.length === 0) return;

    const newModels: QoderModelDef[] = [];
    const configs: Record<string, QoderModelEntry> = {};

    for (const entry of catalogModels) {
      const key = entry.key;
      if (!key || !entry.enable) continue;

      const display = entry.display_name || key;
      let ctxLen = entry.max_input_tokens || 180000;
      if (entry.context_config && typeof entry.context_config === "object") {
        for (const configVal of Object.values(entry.context_config)) {
          if (configVal && typeof configVal === "object" && typeof configVal.token_count === "number") {
            if (configVal.token_count > ctxLen) ctxLen = configVal.token_count;
          }
        }
      }

      const isVL = !!entry.is_vl;
      const isReasoning = !!entry.is_reasoning || !!entry.thinking_config;
      const supportsEffort = !!entry.thinking_config?.enabled?.efforts;
      const thinking = deriveQoderThinking(entry, isReasoning);
      const priceFactor = typeof entry.price_factor === "number" ? entry.price_factor : undefined;
      const modelInfo = isQoderCNMode(mode) ? getQoderCNFriendlyModelInfo(key, display) : { id: key, name: display };

      configs[key] = entry;
      if (modelInfo.id !== key) configs[modelInfo.id] = entry;

      newModels.push({
        id: modelInfo.id,
        name: modelInfo.name,
        api: "qoder-api",
        provider: isQoderCNMode(mode) ? "qoder-cn" : "qoder",
        baseUrl: getQoderBaseUrl(mode),
        reasoning: isReasoning,
        supportsEffort,
        thinking,
        input: isVL ? ["text", "image"] : ["text"],
        cost: ZERO_COST,
        // Stored raw: the transport clamp is applied by getCachedModels.
        contextWindow: ctxLen,
        maxTokens: entry.max_output_tokens || 32768,
        ...(priceFactor !== undefined ? { priceFactor } : {}),
      });
    }

    // Ensure auto is present.
    if (!newModels.some((m) => m.id === "auto")) {
      newModels.unshift({
        id: "auto",
        name: isQoderCNMode(mode) ? "Auto · Qoder CN" : "Qoder Auto",
        api: "qoder-api",
        provider: isQoderCNMode(mode) ? "qoder-cn" : "qoder",
        baseUrl: getQoderBaseUrl(mode),
        reasoning: true,
        supportsEffort: false,
        input: ["text", "image"],
        cost: ZERO_COST,
        contextWindow: 180000,
        maxTokens: 32768,
        priceFactor: 1,
      });
    }

    if (newModels.length === 0) return;

    const cacheData = { updatedAt: Date.now(), models: newModels, configs };
    const cachePath = getQoderCachePath(mode);
    mkdirSync(dirname(cachePath), { recursive: true });
    writeFileSync(cachePath, JSON.stringify(cacheData, null, 2), "utf-8");
    if (isQoderDebugEnabled()) {
      logDebug("models", {
        event: "cache-updated",
        mode,
        modelCount: newModels.length,
        elapsedMs: Date.now() - startedAt,
      });
    }
  } catch (error) {
    if (isQoderDebugEnabled()) {
      logDebug("models", {
        event: "error",
        mode,
        elapsedMs: Date.now() - startedAt,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
