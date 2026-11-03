import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { listModels, modelPreferences } from "../src/core/models.ts";

function ctxWith(models: { provider: string; id: string; name?: string; reasoning?: boolean; contextWindow?: number }[], configured: string[] = [], currentRef?: string, typed: Record<string, { provider: string; id: string }[]> = {}) {
  const configuredSet = new Set(configured);
  const current = currentRef ? models.find((m) => `${m.provider}/${m.id}` === currentRef) : undefined;
  return {
    model: current,
    scopedModels: [],
    modelRegistry: {
      getAll: () => models,
      getAvailable: () => models.filter((m) => configuredSet.has(m.provider)),
      getModelsOfType: (type: string) => typed[type] ?? [],
      getAvailableOfType: async (type: string) => (typed[type] ?? []).filter((m) => configuredSet.has(m.provider)),
    },
  } as unknown as ExtensionContext;
}

test("default searches only the configured scope; all lists every usable model scoped-first", async () => {
  const models = [
    { provider: "fixture", id: "group/model-alpha-1-5", name: "Model Alpha 1.5" },
    { provider: "fixture", id: "auto/model-alpha-1-5", name: "Model Alpha 1.5" },
    { provider: "fixture", id: "lab/beta-2", name: "Beta-2" },
    { provider: "fixture", id: "lab/beta-2-fast", name: "Beta-2 Fast" },
    { provider: "unconfigured", id: "model-alpha-1-5", name: "Model Alpha 1.5" },
  ];
  const ctx = ctxWith(models, ["fixture"], "fixture/lab/beta-2");
  const prefs = modelPreferences([{ model: { provider: "fixture", id: "group/model-alpha-1-5" } }], {});
  const result = await listModels(ctx, { query: "alpha 1.5" }, prefs);
  assert.equal(result.matched, 1);
  assert.equal(result.models[0]!.ref, "fixture/group/model-alpha-1-5");
  assert.equal(result.models[0]!.scoped, true);
  const all = await listModels(ctx, { query: "alpha 1.5", all: true }, prefs);
  // Scoped first, then the other usable channel variants; unauthenticated providers never show.
  assert.deepEqual(all.models.map((m) => m.ref), ["fixture/group/model-alpha-1-5", "fixture/auto/model-alpha-1-5"]);
  assert.equal(all.models[0]!.scoped, true);
  assert.equal(all.models[1]!.scoped, undefined);
  assert.equal(all.models.some((m) => m.ref.startsWith("unconfigured/")), false);
});

test("no scope configured falls back to all usable models", async () => {
  const models = [
    { provider: "fixture", id: "a/m1" },
    { provider: "fixture", id: "b/m2" },
    { provider: "unconfigured", id: "c/m3" },
  ];
  const ctx = ctxWith(models, ["fixture"]);
  const prefs = modelPreferences([], {});
  const result = await listModels(ctx, {}, prefs);
  assert.deepEqual(result.models.map((m) => m.ref).sort(), ["fixture/a/m1", "fixture/b/m2"]);
});

test("query matches loosely across punctuation and display name", async () => {
  const models = [{ provider: "fixture", id: "lab/beta-2", name: "Beta-2" }, { provider: "fixture", id: "lab/beta-2-fast", name: "Beta-2 Fast" }];
  const ctx = ctxWith(models, ["fixture"]);
  const prefs = modelPreferences([], {});
  for (const query of ["beta 2", "beta-2", "BETA2", "lab beta"]) {
    const result = await listModels(ctx, { query, all: true }, prefs);
    assert.equal(result.matched, 2, query);
  }
  const result = await listModels(ctx, { query: "fast", all: true }, prefs);
  assert.equal(result.models[0]!.ref, "fixture/lab/beta-2-fast");
});

test("detail widens entries with capability fields", async () => {
  const models = [{ provider: "fixture", id: "lab/beta-2", reasoning: true, maxTokens: 128000, input: ["text", "image"], inputLimits: { images: { maxWidth: 2000 } } }];
  const ctx = ctxWith(models, ["fixture"]);
  const prefs = modelPreferences([], {});
  const compact = (await listModels(ctx, { all: true }, prefs)).models[0]!;
  assert.equal("reasoning" in compact, false);
  assert.equal("maxTokens" in compact, false);
  const detail = (await listModels(ctx, { all: true, detail: true }, prefs)).models[0]! as import("../src/core/models.ts").ModelDetail;
  assert.equal(detail.reasoning, true);
  assert.equal(detail.maxTokens, 128000);
  assert.deepEqual(detail.input, ["text", "image"]);
  assert.deepEqual(detail.inputLimits, { images: { maxWidth: 2000 } });
});

test("provider filter narrows both branches; type switches to the typed catalog", async () => {
  const chat = [
    { provider: "fixture", id: "a/m1" },
    { provider: "fixture", id: "b/m2" },
    { provider: "secondary", id: "c/m3" },
  ];
  const classifiers = [{ provider: "classifier-provider", id: "classifier-1" }, { provider: "other", id: "off" }];
  const ctx = ctxWith(chat, ["fixture", "secondary", "classifier-provider"], undefined, { classifier: classifiers });
  const prefs = modelPreferences([], {});
  const filtered = await listModels(ctx, { provider: "fixture", all: true }, prefs);
  assert.deepEqual(filtered.models.map((m) => m.ref).sort(), ["fixture/a/m1", "fixture/b/m2"]);
  const cls = await listModels(ctx, { type: "classifier", all: true }, prefs);
  assert.deepEqual(cls.models.map((m) => m.ref), ["classifier-provider/classifier-1"]);
});

test("currentRef overrides the session model — a child's own model gets the flag", async () => {
  const models = [{ provider: "fixture", id: "lab/beta-2" }, { provider: "fixture", id: "auto/other" }];
  // Root is on beta-2; a child running auto/other asks — its own model gets `current`.
  const ctx = ctxWith(models, ["fixture"], "fixture/lab/beta-2");
  const prefs = modelPreferences([], {});
  const result = await listModels(ctx, { all: true, currentRef: "fixture/auto/other" }, prefs);
  assert.equal(result.models.find((m) => m.ref === "fixture/auto/other")?.current, true);
  assert.equal(result.models.find((m) => m.ref === "fixture/lab/beta-2")?.current, undefined);
});

test("hidden counts usable matches the scope filter dropped", async () => {
  const models = [
    { provider: "fixture", id: "group/model-alpha-1-5" },
    { provider: "fixture", id: "auto/model-alpha-1-5" },
    { provider: "secondary", id: "other" },
  ];
  const ctx = ctxWith(models, ["fixture", "secondary"]);
  const prefs = modelPreferences([{ model: { provider: "fixture", id: "group/model-alpha-1-5" } }], {});
  const scoped = await listModels(ctx, { query: "alpha 1.5" }, prefs);
  // One scoped hit, one usable hit the scope hid — the caller learns to retry with all.
  assert.equal(scoped.matched, 1);
  assert.equal(scoped.hidden, 1);
  const all = await listModels(ctx, { query: "alpha 1.5", all: true }, prefs);
  assert.equal(all.hidden, undefined);
});

test("the caller's own model stays visible even outside the scope", async () => {
  const models = [{ provider: "fixture", id: "scoped/one" }, { provider: "secondary", id: "unscoped/self" }];
  const ctx = ctxWith(models, ["fixture", "secondary"], "secondary/unscoped/self");
  const prefs = modelPreferences([{ model: { provider: "fixture", id: "scoped/one" } }], {});
  const result = await listModels(ctx, {}, prefs);
  assert.equal(result.models.find((m) => m.ref === "secondary/unscoped/self")?.current, true);
});

test("modelThinkingLevels surfaces on the summary; scope gates the default view", async () => {
  const models = [{ provider: "fixture", id: "lab/beta-2" }, { provider: "fixture", id: "other/gamma-1" }];
  const ctx = ctxWith(models, ["fixture"], "fixture/lab/beta-2");
  const prefs = modelPreferences([{ model: { provider: "fixture", id: "lab/beta-2" } }], {
    modelThinkingLevels: { "fixture/lab/beta-2": "max" },
  });
  const result = await listModels(ctx, {}, prefs);
  const currentModel = result.models.find((m) => m.ref === "fixture/lab/beta-2")!;
  assert.equal(currentModel.scoped, true);
  assert.equal(currentModel.current, true);
  // thinkingLevel rides the detail view, not the compact picking row.
  assert.equal("thinkingLevel" in currentModel, false);
  const detail = await listModels(ctx, { detail: true }, prefs);
  assert.equal((detail.models.find((m) => m.ref === "fixture/lab/beta-2") as import("../src/core/models.ts").ModelDetail)?.thinkingLevel, "max");
  // A usable model outside the scope is excluded from the default view but appears with all.
  assert.equal(result.models.some((m) => m.ref === "fixture/other/gamma-1"), false);
  const all = await listModels(ctx, { all: true }, prefs);
  assert.equal(all.models.find((m) => m.ref === "fixture/other/gamma-1")?.scoped, undefined);
});
