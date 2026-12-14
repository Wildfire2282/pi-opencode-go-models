/**
 * pi-opencode-go-models
 *
 * On every pi startup, fetch the live OpenCode Go roster and use ALL of it to
 * replace the built-in `opencode-go` provider's model list: every chat model
 * regardless of price (the upstream price is carried into pi's cost), plus the
 * `decision` models as pi classifier models. `embedding` rows are skipped -
 * pi has no embedding model type and this provider has no embedding stream.
 * The provider's authentication and streaming implementations are preserved.
 * A local cache keeps the last good roster usable when the network fails.
 *
 * No UI is added: no slash command, notification, status item, or login entry.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Api, Model, Provider, ThinkingLevelMap } from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PROVIDER = "opencode-go";
const MODEL_URL = process.env.OPENCODE_GO_MODELS_URL ?? "https://opencode.ai/inference/go/v1/models";
const FETCH_TIMEOUT_MS = 8_000;

const EXTENSION_DIR = dirname(fileURLToPath(import.meta.url));
const CACHE_DIR = process.env.OPENCODE_GO_MODELS_CACHE_DIR ?? join(EXTENSION_DIR, ".cache");
const CACHE_FILE = join(CACHE_DIR, "models.json");
const STATUS_FILE = join(CACHE_DIR, "status.json");

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const KNOWN_EFFORTS = new Set<string>(["minimal", "low", "medium", "high", "xhigh", "max"]);

/** Upstream API block -> pi wire API. Precedence follows this order. */
const WIRE_APIS = [
  ["messages", "anthropic-messages"],
  ["responses", "openai-responses"],
  ["chat-completions", "openai-completions"],
  ["generate-content", "google-generative-ai"],
] as const;

type JsonObject = Record<string, unknown>;

type ApiBlock = { baseUrl: string };

type CostTier = {
  inputTokensAbove: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
};

type UpstreamApiKey = (typeof WIRE_APIS)[number][0] | "systemone";

type GoModel = {
  id: string;
  name?: string;
  type?: string;
  api?: Partial<Record<UpstreamApiKey, ApiBlock>>;
  cost?: {
    text?: {
      input?: { price?: number; cache?: { read?: number; write?: unknown } };
      output?: { price?: number };
      tiers?: CostTier[];
    };
  };
  limit?: { context?: number; output?: number };
  capabilities?: {
    reasoning?: { supported?: boolean; effort?: string[] };
    tools?: { supported?: boolean };
  };
  modalities?: { input?: string[] };
};

type Roster = {
  fetchedAt: string;
  source: "live" | "cache" | "unavailable";
  url: string;
  /** Chat models, exposed via getModels(). */
  models: Model<Api>[];
  /** Classifier (decision) models, exposed via getAllModels() alongside chat. */
  classifiers: Model<Api>[];
  /** Upstream ids skipped because pi has no model type for them (embeddings). */
  skipped: string[];
  error?: string;
};

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asString = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

const asNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const asBoolean = (value: unknown): boolean | undefined =>
  typeof value === "boolean" ? value : undefined;

const asStringArray = (value: unknown): string[] | undefined =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : undefined;

/** Validate only the fields this extension reads; unknown roster fields are ignored. */
function parseGoModel(value: unknown): GoModel | undefined {
  if (!isObject(value)) return undefined;
  const id = asString(value.id)?.trim();
  if (!id) return undefined;
  const model: GoModel = { id };

  const name = asString(value.name);
  if (name !== undefined) model.name = name;
  const type = asString(value.type);
  if (type !== undefined) model.type = type;

  const apiValue = value.api;
  if (isObject(apiValue)) {
    const api: NonNullable<GoModel["api"]> = {};
    for (const key of ["messages", "responses", "chat-completions", "generate-content", "systemone"] as const) {
      const block = apiValue[key];
      if (!isObject(block)) continue;
      // `base_url` comes from the upstream roster; `baseUrl` is the normalized form we cache.
      const baseUrl = asString(block.base_url) ?? asString(block.baseUrl);
      if (baseUrl) api[key] = { baseUrl };
    }
    if (Object.keys(api).length > 0) model.api = api;
  }

  const costValue = value.cost;
  if (isObject(costValue) && isObject(costValue.text)) {
    const text = costValue.text;
    const cost: NonNullable<GoModel["cost"]> = { text: {} };
    let baseInputRate = 0;
    let baseOutputRate = 0;
    let baseCacheReadRate = 0;
    let baseCacheWriteRate = 0;

    const inputValue = text.input;
    if (isObject(inputValue)) {
      const input: NonNullable<NonNullable<GoModel["cost"]>["text"]>["input"] = {};
      const price = asNumber(inputValue.price);
      if (price !== undefined) {
        input.price = price;
        baseInputRate = price;
      }
      const cacheValue = inputValue.cache;
      if (isObject(cacheValue)) {
        const cache: NonNullable<NonNullable<typeof input>["cache"]> = {};
        const read = asNumber(cacheValue.read);
        if (read !== undefined) {
          cache.read = read;
          baseCacheReadRate = read;
        }
        if (Object.hasOwn(cacheValue, "write")) {
          cache.write = cacheValue.write;
          baseCacheWriteRate = cacheWriteRateValue(cacheValue.write) ?? 0;
        }
        if (Object.keys(cache).length > 0) input.cache = cache;
      }
      if (Object.keys(input).length > 0) cost.text!.input = input;
    }

    const outputValue = text.output;
    if (isObject(outputValue)) {
      const price = asNumber(outputValue.price);
      if (price !== undefined) {
        cost.text!.output = { price };
        baseOutputRate = price;
      }
    }

    // Normalized cache rows already carry pi cost tiers.
    const cachedTiers = text.tiers;
    if (Array.isArray(cachedTiers)) {
      const tiers: CostTier[] = [];
      for (const value of cachedTiers) {
        if (!isObject(value)) continue;
        const inputTokensAbove = asNumber(value.inputTokensAbove);
        if (inputTokensAbove === undefined) continue;
        tiers.push({
          inputTokensAbove,
          input: asNumber(value.input) ?? 0,
          output: asNumber(value.output) ?? 0,
          cacheRead: asNumber(value.cacheRead) ?? 0,
          cacheWrite: asNumber(value.cacheWrite) ?? 0,
        });
      }
      if (tiers.length > 0) cost.text!.tiers = tiers;
    } else {
      // Upstream context-tiered prices live in `overrides` on both input and output.
      const overrides = new Map<number, { input?: JsonObject; output?: JsonObject }>();
      const collect = (list: unknown, slot: "input" | "output") => {
        if (!Array.isArray(list)) return;
        for (const entry of list) {
          if (!isObject(entry) || !isObject(entry.when) || !isObject(entry.when.context)) continue;
          const threshold = asNumber(entry.when.context.gt);
          if (threshold === undefined) continue;
          const bucket = overrides.get(threshold) ?? {};
          bucket[slot] = entry;
          overrides.set(threshold, bucket);
        }
      };
      if (isObject(inputValue)) collect(inputValue.overrides, "input");
      if (isObject(outputValue)) collect(outputValue.overrides, "output");

      if (overrides.size > 0) {
        const tiers: CostTier[] = [];
        for (const threshold of [...overrides.keys()].sort((a, b) => a - b)) {
          const bucket = overrides.get(threshold)!;
          const inputOverride = bucket.input;
          const outputOverride = bucket.output;
          const overrideCache = isObject(inputOverride) && isObject(inputOverride.cache)
            ? inputOverride.cache
            : undefined;
          const overrideRead = overrideCache ? asNumber(overrideCache.read) : undefined;
          const overrideWrite = overrideCache ? cacheWriteRateValue(overrideCache.write) : undefined;
          tiers.push({
            inputTokensAbove: threshold,
            input: (isObject(inputOverride) ? asNumber(inputOverride.price) : undefined) ?? baseInputRate,
            output: (isObject(outputOverride) ? asNumber(outputOverride.price) : undefined) ?? baseOutputRate,
            cacheRead: overrideRead ?? baseCacheReadRate,
            cacheWrite: overrideWrite ?? baseCacheWriteRate,
          });
        }
        if (tiers.length > 0) cost.text!.tiers = tiers;
      }
    }

    if (Object.keys(cost.text!).length > 0) model.cost = cost;
  }

  const limitValue = value.limit;
  if (isObject(limitValue)) {
    const limit: NonNullable<GoModel["limit"]> = {};
    const context = asNumber(limitValue.context);
    if (context !== undefined) limit.context = context;
    const output = asNumber(limitValue.output);
    if (output !== undefined) limit.output = output;
    if (Object.keys(limit).length > 0) model.limit = limit;
  }

  const capabilitiesValue = value.capabilities;
  if (isObject(capabilitiesValue)) {
    const capabilities: NonNullable<GoModel["capabilities"]> = {};
    const reasoningValue = capabilitiesValue.reasoning;
    if (isObject(reasoningValue)) {
      const reasoning: NonNullable<NonNullable<GoModel["capabilities"]>["reasoning"]> = {};
      const supported = asBoolean(reasoningValue.supported);
      if (supported !== undefined) reasoning.supported = supported;
      const effort = asStringArray(reasoningValue.effort);
      if (effort !== undefined) reasoning.effort = effort;
      if (Object.keys(reasoning).length > 0) capabilities.reasoning = reasoning;
    }
    const toolsValue = capabilitiesValue.tools;
    if (isObject(toolsValue)) {
      const supported = asBoolean(toolsValue.supported);
      if (supported !== undefined) capabilities.tools = { supported };
    }
    if (Object.keys(capabilities).length > 0) model.capabilities = capabilities;
  }

  const modalitiesValue = value.modalities;
  if (isObject(modalitiesValue)) {
    const input = asStringArray(modalitiesValue.input);
    if (input !== undefined) model.modalities = { input };
  }

  return model;
}

function parseRows(value: unknown): GoModel[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const rows = value.map(parseGoModel).filter((row): row is GoModel => row !== undefined);
  return rows.length > 0 ? rows : undefined;
}

function parseRowList(value: unknown): GoModel[] | undefined {
  if (!isObject(value)) return undefined;
  return parseRows(value.data);
}

/** Any chat model, whatever its price. Price is data, not a filter. */
function isChat(raw: GoModel): boolean {
  return raw.type === undefined || raw.type === "chat";
}

/** Upstream `decision` models are pi classifier models (typesafe-system-one). */
function isDecision(raw: GoModel): boolean {
  return raw.type === "decision";
}

function cacheWriteRateValue(cacheWrite: unknown): number | undefined {
  return typeof cacheWrite === "number"
    ? cacheWrite
    : isObject(cacheWrite)
      ? Object.values(cacheWrite).find((rate): rate is number => typeof rate === "number")
      : undefined;
}

function cacheWriteRateOf(raw: GoModel): number | undefined {
  return cacheWriteRateValue(raw.cost?.text?.input?.cache?.write);
}

function normalizeBaseUrl(wire: Api, baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  // pi's Anthropic client appends `/v1/messages` itself; the upstream roster
  // exposes the AI-SDK style base URL ending in `/v1`.
  if (wire === "anthropic-messages") return trimmed.replace(/\/v1$/i, "");
  return trimmed;
}

function pickWire(api: GoModel["api"]): { api: Api; baseUrl: string } | undefined {
  if (!api) return undefined;
  for (const [key, wire] of WIRE_APIS) {
    const block = api[key];
    if (block?.baseUrl) return { api: wire, baseUrl: normalizeBaseUrl(wire, block.baseUrl) };
  }
  return undefined;
}

/** Translate upstream effort levels into pi's thinking-level map. */
function thinkingLevelMapFor(raw: GoModel, bundled: Model<Api> | undefined): ThinkingLevelMap | undefined {
  const efforts = raw.capabilities?.reasoning?.effort ?? [];
  const valid = efforts.filter((effort) => KNOWN_EFFORTS.has(effort));
  if (valid.length === 0) {
    if (!efforts.includes("none")) return bundled?.thinkingLevelMap;
    return { ...(bundled?.thinkingLevelMap ?? {}), off: "none" } as ThinkingLevelMap;
  }

  const map: Record<string, string | null> = { ...(bundled?.thinkingLevelMap ?? {}) };
  for (const level of THINKING_LEVELS) {
    if (level === "off") continue;
    map[level] = valid.includes(level) ? level : null;
  }
  // Upstream spells pi's `off` level as the effort value `none`.
  if (efforts.includes("none")) map.off = "none";
  return map as ThinkingLevelMap;
}

function inputModalitiesOf(raw: GoModel, fallback: readonly string[]): string[] {
  const rawInput = raw.modalities?.input;
  if (!rawInput) return [...fallback];
  const input = new Set<string>(["text"]);
  for (const modality of rawInput) {
    if (modality === "image" || modality.startsWith("image/")) input.add("image");
  }
  return [...input];
}

function mapModel(raw: GoModel, bundledById: Map<string, Model<Api>>): Model<Api> | undefined {
  if (!isChat(raw)) return undefined;
  const wire = pickWire(raw.api);
  if (!wire) return undefined;

  // Keep pi-specific quirks (compat, inputLimits, promptCache, headers, ...) from
  // a bundled model of the same id, but only when the wire API still matches.
  const bundled = bundledById.get(raw.id);
  const bundledMatch = bundled && bundled.api === wire.api ? bundled : undefined;
  const price = raw.cost?.text;
  const cacheWriteRate = cacheWriteRateOf(raw);

  const input = inputModalitiesOf(raw, ["text"]);

  const reasoning = raw.capabilities?.reasoning?.supported === true;
  const rawTiers = raw.cost?.text?.tiers;
  const cost: Model<Api>["cost"] = {
    ...(bundledMatch?.cost ?? {}),
    input: price?.input?.price ?? bundledMatch?.cost.input ?? 0,
    output: price?.output?.price ?? bundledMatch?.cost.output ?? 0,
    cacheRead: price?.input?.cache?.read ?? bundledMatch?.cost.cacheRead ?? 0,
    cacheWrite: cacheWriteRate ?? bundledMatch?.cost.cacheWrite ?? 0,
  };
  if (rawTiers && rawTiers.length > 0) cost.tiers = rawTiers.map((tier) => ({ ...tier }));

  const model: Model<Api> = {
    ...(bundledMatch ?? {}),
    type: "chat",
    id: raw.id,
    provider: PROVIDER,
    name: raw.name || bundledMatch?.name || raw.id,
    api: wire.api,
    baseUrl: wire.baseUrl,
    reasoning,
    input: input as unknown as Model<Api>["input"],
    cost,
    contextWindow: raw.limit?.context ?? bundledMatch?.contextWindow ?? 128_000,
    maxTokens: raw.limit?.output ?? bundledMatch?.maxTokens ?? 16_384,
  };

  if (reasoning) {
    const map = thinkingLevelMapFor(raw, bundledMatch);
    if (map) model.thinkingLevelMap = map;
    else delete model.thinkingLevelMap;
  } else {
    delete model.thinkingLevelMap;
  }
  return model;
}

/**
 * Map an upstream `decision` row onto a pi classifier model. The roster carries
 * no API block for these; the wire (`typesafe-system-one`), baseUrl and compat
 * come from the bundled classifier of the same id, or from any bundled
 * classifier as a template for decision models pi does not bundle yet.
 */
function mapClassifier(
  raw: GoModel,
  bundledById: Map<string, Model<Api>>,
  bundledClassifiers: Model<Api>[],
): Model<Api> | undefined {
  if (!isDecision(raw)) return undefined;
  const bundled = bundledById.get(raw.id);
  const bundledClassifier =
    bundled && (bundled as { type?: unknown }).type === "classifier" ? bundled : undefined;
  const baseModel = bundledClassifier ?? bundledClassifiers[0];
  if (!baseModel) return undefined;

  const price = raw.cost?.text;
  const rawTiers = price?.tiers;
  const baseCost = bundledClassifier?.cost ?? {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
  };
  const cost: Model<Api>["cost"] = {
    ...baseCost,
    input: price?.input?.price ?? bundledClassifier?.cost.input ?? 0,
    output: price?.output?.price ?? bundledClassifier?.cost.output ?? 0,
    cacheRead: price?.input?.cache?.read ?? bundledClassifier?.cost.cacheRead ?? 0,
    cacheWrite: cacheWriteRateOf(raw) ?? bundledClassifier?.cost.cacheWrite ?? 0,
  };
  if (rawTiers && rawTiers.length > 0) cost.tiers = rawTiers.map((tier) => ({ ...tier }));

  const systemoneBaseUrl = raw.api?.systemone?.baseUrl;
  const fallbackInput = (bundledClassifier?.input ?? baseModel.input) as unknown as string[];
  const model: Model<Api> = {
    ...baseModel,
    type: "classifier",
    id: raw.id,
    provider: PROVIDER,
    name: raw.name || bundledClassifier?.name || raw.id,
    ...(systemoneBaseUrl ? { baseUrl: normalizeBaseUrl("typesafe-system-one", systemoneBaseUrl) } : {}),
    input: inputModalitiesOf(raw, fallbackInput) as unknown as Model<Api>["input"],
    cost,
    contextWindow: raw.limit?.context ?? bundledClassifier?.contextWindow ?? 128_000,
  };
  if (raw.limit?.output !== undefined) model.maxTokens = raw.limit.output;
  delete model.thinkingLevelMap;
  return model;
}

function buildModels(
  rows: GoModel[],
  bundledById: Map<string, Model<Api>>,
  bundledClassifiers: Model<Api>[],
): { models: Model<Api>[]; classifiers: Model<Api>[]; skipped: string[] } {
  const models = rows
    .filter(isChat)
    .map((row) => mapModel(row, bundledById))
    .filter((m): m is Model<Api> => m !== undefined);
  let classifiers = rows
    .filter(isDecision)
    .map((row) => mapClassifier(row, bundledById, bundledClassifiers))
    .filter((m): m is Model<Api> => m !== undefined);
  // A roster without decision rows must not silently drop pi's classifiers.
  if (classifiers.length === 0) classifiers = [...bundledClassifiers];
  const skipped = rows.filter((row) => !isChat(row) && !isDecision(row)).map((row) => row.id);
  return { models, classifiers, skipped };
}

export default async function piOpenCodeGoModels(pi: ExtensionAPI) {
  const base = builtinProviders().find((provider) => provider.id === PROVIDER);
  if (!base) return; // The bundled opencode-go provider is always present in pi.

  const bundledModels = base.getModels(); // chat models only
  const bundledAll = base.getAllModels?.() ?? bundledModels; // chat + classifiers
  const bundledById = new Map(bundledAll.map((model) => [model.id, model]));
  const bundledClassifiers = bundledAll.filter(
    (model) => (model as { type?: unknown }).type === "classifier",
  );

  const fetchRoster = async (): Promise<{ rows: GoModel[]; roster: Roster }> => {
    const response = await fetch(MODEL_URL, {
      headers: {
        "User-Agent": "pi-opencode-go-models/1.0",
        "x-opencode-session": `pi-go-models-${process.pid}`,
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status} from ${MODEL_URL}`);
    const rows = parseRowList(await response.json());
    if (!rows) throw new Error(`Invalid or empty model list from ${MODEL_URL}`);

    const { models, classifiers, skipped } = buildModels(rows, bundledById, bundledClassifiers);
    if (models.length === 0) throw new Error("No usable chat models in response");
    return {
      rows,
      roster: {
        fetchedAt: new Date().toISOString(),
        source: "live",
        url: MODEL_URL,
        models,
        classifiers,
        skipped,
      },
    };
  };

  const readCache = async (): Promise<Roster | null> => {
    try {
      const payload: unknown = JSON.parse(await readFile(CACHE_FILE, "utf8"));
      if (!isObject(payload) || payload.version !== 1) return null;
      const fetchedAt = asString(payload.fetchedAt);
      const url = asString(payload.url);
      const rows = parseRows(payload.data);
      if (!fetchedAt || !url || !rows) return null;
      const { models, classifiers, skipped } = buildModels(rows, bundledById, bundledClassifiers);
      if (models.length === 0) return null;
      return { fetchedAt, source: "cache", url, models, classifiers, skipped };
    } catch {
      return null;
    }
  };

  const loadRoster = async (): Promise<Roster> => {
    try {
      const fresh = await fetchRoster();
      try {
        await mkdir(CACHE_DIR, { recursive: true });
        await writeFile(
          CACHE_FILE,
          JSON.stringify(
            { version: 1, fetchedAt: fresh.roster.fetchedAt, url: fresh.roster.url, data: fresh.rows },
            null,
            2,
          ),
        );
      } catch {
        // Diagnostics only: a read-only install directory must not block registration.
      }
      return fresh.roster;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const cached = await readCache();
      if (cached) return { ...cached, error: message };
      return { fetchedAt: "", source: "unavailable", url: MODEL_URL, models: [], classifiers: [], skipped: [], error: message };
    }
  };

  const roster = await loadRoster();

  // The live roster completely replaces the built-in catalog, so every bundled
  // model absent from it is effectively removed. Without any roster (network
  // and cache both failed) there is nothing to replace with and built-ins stay.
  const liveIds = new Set(roster.models.map((model) => model.id));
  const hasRoster = roster.source !== "unavailable";
  const removed = hasRoster
    ? bundledModels.filter((model) => !liveIds.has(model.id)).map((model) => model.id)
    : [];

  try {
    await mkdir(CACHE_DIR, { recursive: true });
    await writeFile(
      STATUS_FILE,
      JSON.stringify(
        {
          at: new Date().toISOString(),
          source: roster.source,
          url: roster.url,
          fetchedAt: roster.fetchedAt,
          count: roster.models.length,
          ids: roster.models.map((model) => model.id),
          classifierCount: roster.classifiers.length,
          classifierIds: roster.classifiers.map((model) => model.id),
          skippedIds: roster.skipped,
          removed,
          error: roster.error ?? null,
        },
        null,
        2,
      ),
    );
  } catch {
    // Diagnostics only.
  }

  if (!hasRoster) return;

  const extended: Provider<Api> = {
    ...base,
    getModels: () => roster.models,
    getAllModels: () => [...roster.models, ...roster.classifiers],
  };

  // pi preserves the provider's own auth (stored /login credential or
  // OPENCODE_API_KEY), streaming implementations, classifiers, and headers.
  pi.registerProvider(extended);
}
