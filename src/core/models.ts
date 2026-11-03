import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/** Compact view: just enough to name and pass a model to agent_create/agent_config. */
export interface ModelSummary {
  /** `provider/id`, the exact value agent_create and agent_config accept. */
  ref: string;
  /** Present only on the model the asking session itself is running — the default a child inherits. */
  current?: true;
  /** Present only when the user scoped this model via `enabledModels`/`--models`. */
  scoped?: true;
}

/** Detail view adds everything the catalog knows about the model. */
export interface ModelDetail extends ModelSummary {
  name?: string;
  /** User-configured thinking level for this model (`modelThinkingLevels` in settings). */
  thinkingLevel?: string;
  reasoning?: boolean;
  contextWindow?: number;
  maxTokens?: number;
  input?: string[];
  inputLimits?: unknown;
  /** USD per million tokens; omitted when unknown or zero. */
  cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
}

type CatalogModel = {
  provider: string;
  id: string;
  name?: string;
  reasoning?: boolean;
  contextWindow?: number;
  maxTokens?: number;
  input?: string[];
  inputLimits?: unknown;
  cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
};

/** Caller-supplied user preferences so the tool can surface the models they already chose. */
export interface ModelPreferences {
  /** Refs (`provider/id`) resolved from `enabledModels`/`--models`; empty means unscoped. */
  scopedRefs: ReadonlySet<string>;
  /** `modelThinkingLevels` keyed by `provider/id`. */
  thinkingLevels: ReadonlyMap<string, string>;
}

export function modelPreferences(scopedModels: readonly { model: { provider: string; id: string } }[], settings: { modelThinkingLevels?: Record<string, string> }): ModelPreferences {
  // Scope resolution already happened upstream: `scopedModels` is the resolved set, so
  // this only needs to map refs and pull thinking levels — `enabledModels` patterns
  // ("sonnet:high") are not refs and are deliberately not read here.
  const scopedRefs = new Set(scopedModels.map((entry) => `${entry.model.provider}/${entry.model.id}`));
  const thinkingLevels = new Map(Object.entries(settings.modelThinkingLevels ?? {}));
  return { scopedRefs, thinkingLevels };
}

function summarize(model: CatalogModel, current: boolean, prefs: ModelPreferences, detail: boolean): ModelSummary {
  const ref = `${model.provider}/${model.id}`;
  const summary: ModelSummary = { ref };
  if (current) summary.current = true;
  if (prefs.scopedRefs.has(ref)) summary.scoped = true;
  if (detail) {
    const extra = summary as ModelDetail;
    if (model.name && model.name !== model.id) extra.name = model.name;
    const thinking = prefs.thinkingLevels.get(ref);
    if (thinking) extra.thinkingLevel = thinking;
    if (model.reasoning !== undefined) extra.reasoning = model.reasoning;
    if (model.contextWindow !== undefined) extra.contextWindow = model.contextWindow;
    if (model.maxTokens !== undefined) extra.maxTokens = model.maxTokens;
    if (model.input?.length) extra.input = model.input;
    if (model.inputLimits !== undefined) extra.inputLimits = model.inputLimits;
    if (model.cost && [model.cost.input, model.cost.output, model.cost.cacheRead, model.cost.cacheWrite].some((rate) => typeof rate === "number" && rate > 0)) {
      extra.cost = {};
      for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) {
        const rate = model.cost[key];
        if (typeof rate === "number" && rate > 0) extra.cost[key] = rate;
      }
    }
  }
  return summary;
}

export type ModelQuery = { provider?: string; query?: string; all?: boolean; type?: "chat" | "classifier" | "image"; detail?: boolean; currentRef?: string };

/** Loose word match for model picking: punctuation/space-insensitive AND of every query word
 * against ref + display name, so "sonnet 5.5" hits `claude-sonnet-5-5` and "swe 2" hits `provider/swe-2`. */
function queryMatcher(query: string | undefined): ((model: CatalogModel) => boolean) {
  const words = (query ?? "").toLowerCase().split(/[\s,]+/).map((word) => word.replace(/[^a-z0-9]/g, "")).filter(Boolean);
  if (!words.length) return () => true;
  return (model) => {
    const haystack = `${model.provider}/${model.id} ${model.name ?? ""}`.toLowerCase().replace(/[^a-z0-9]/g, "");
    return words.every((word) => haystack.includes(word));
  };
}

/**
 * Read the root session's model registry. Default searches the user's configured scope
 * (`enabledModels`/`--models`); `all` searches every usable catalog entry with scoped
 * models flagged and ranked first. With nothing scoped the default is already the full
 * usable list. Providers without credentials never show.
 * `query` filters ref+name with a word-wise loose match — pass the user's own phrasing
 * ("sonnet 5.5", "swe 2") and pick the `ref` verbatim rather than guessing an id.
 * `detail` widens each entry with the catalog capability fields (reasoning, maxTokens,
 * input modalities and limits).
 */
export async function listModels(ctx: ExtensionContext, query: ModelQuery, prefs: ModelPreferences = { scopedRefs: new Set(), thinkingLevels: new Map() }): Promise<{ models: ModelSummary[]; total: number; matched: number; hidden?: number }> {
  const registry = ctx.modelRegistry;
  const type = query.type ?? "chat";
  const provider = query.provider;
  const showAll = query.all === true;
  const matches = queryMatcher(query.query);
  // `current` marks the caller's own model — root uses ctx.model, a child passes its own ref
  // over the bridge so the flag always means "the model the asking session is running".
  const currentRef = query.currentRef ?? (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined);
  const isCurrent = (model: CatalogModel) => `${model.provider}/${model.id}` === currentRef;
  // Two views: default searches the user's configured scope (enabledModels); all:true
  // searches every usable catalog entry with scoped models ranked first. An empty scope
  // means the user configured nothing — default degrades to the same usable list.
  const inScope = (model: CatalogModel) => prefs.scopedRefs.size === 0 || prefs.scopedRefs.has(`${model.provider}/${model.id}`);
  // The caller's own model is always visible — a child on an unscoped model still sees
  // itself flagged, rather than learning nothing about what it's running.
  const pinned = (model: CatalogModel) => inScope(model) || isCurrent(model);
  const rank = (a: ModelSummary, b: ModelSummary) => Number(b.scoped ?? false) - Number(a.scoped ?? false) || Number(b.current ?? false) - Number(a.current ?? false) || a.ref.localeCompare(b.ref);
  const toSummary = (model: CatalogModel) => summarize(model, isCurrent(model), prefs, query.detail === true);
  // getAvailable()/getAll() are the chat catalog; typed lists cover classifier/image.
  if (type === "chat") {
    const usable = registry.getAvailable().filter((model) => (!provider || model.provider === provider) && matches(model));
    const models = usable.filter((model) => showAll || pinned(model)).map(toSummary);
    models.sort(rank);
    const hidden = showAll ? 0 : usable.length - models.length;
    return { models, total: usable.length, matched: models.length, ...(hidden > 0 ? { hidden } : {}) };
  }
  const typedUsable = (await registry.getAvailableOfType(type, provider)).filter(matches);
  const models = typedUsable.filter((model) => showAll || pinned(model as CatalogModel)).map(toSummary);
  models.sort(rank);
  const hidden = showAll ? 0 : typedUsable.length - models.length;
  return { models, total: typedUsable.length, matched: models.length, ...(hidden > 0 ? { hidden } : {}) };
}
