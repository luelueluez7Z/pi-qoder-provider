import { describe, expect, it } from "vitest";
import {
  deriveQoderThinking,
  formatQoderPriceFactor,
  getCachedModelConfig,
  qoderCatalogEntries,
  staticCnModels,
  staticModels,
  ZERO_COST,
} from "../models.js";

describe("qoderCatalogEntries", () => {
  it("includes app-only models, retains chat-only models and prefers app metadata", () => {
    const app = [
      { key: "auto", enable: true },
      { key: "fast", enable: true },
      { key: "xmodel", display_name: "MiMo-V2.6-Pro", enable: true },
    ];
    const chat = [
      { key: "auto", enable: true },
      { key: "performance", enable: true },
      { key: "fast", display_name: "old", enable: true },
    ];
    const result = qoderCatalogEntries({ app, chat });
    expect(result.map((entry) => entry.key)).toEqual(["auto", "performance", "fast", "xmodel"]);
    expect(result.find((entry) => entry.key === "fast")).toBe(app[1]);
    expect(result.find((entry) => entry.key === "xmodel")?.display_name).toBe("MiMo-V2.6-Pro");
  });

  it("supports responses with just one scene or neither", () => {
    const entry = { key: "xmodel", enable: true };
    expect(qoderCatalogEntries({ app: [entry] })).toEqual([entry]);
    expect(qoderCatalogEntries({ chat: [entry] })).toEqual([entry]);
    expect(qoderCatalogEntries({})).toEqual([]);
  });
});

describe("static model catalogs", () => {
  it("global catalog mirrors the live catalog's model set", () => {
    // Snapshot of /model/list; entries qoder dropped (performance, lite,
    // qmodel, gm51model, qmodel_preview) must not linger as dead options.
    expect(staticModels.map((m) => m.id)).toEqual([
      "auto",
      "ultimate",
      "efficient",
      "smodel",
      "cmodel",
      "qmodel_latest",
      "qmodel_38max",
      "qfmodel",
      "kmodel_latest",
      "kmodel",
      "gmodel",
      "gfmodel",
      "dmodel",
      "dfmodel",
      "mmodel",
    ]);
  });

  it("all global models point at the global gateway", () => {
    for (const m of staticModels) {
      expect(m.baseUrl).toBe("https://api3.qoder.sh/");
      expect(m.provider).toBe("qoder");
      expect(m.api).toBe("qoder-api");
    }
  });

  it("CN catalog uses friendly ids and CN gateway", () => {
    const ids = staticCnModels.map((m) => m.id);
    expect(ids).toContain("auto");
    expect(ids).toContain("qwen3.7-max");
    expect(ids).toContain("deepseek-v4-pro");
    for (const m of staticCnModels) {
      expect(m.baseUrl).toBe("https://gateway.qoder.com.cn/");
      expect(m.provider).toBe("qoder-cn");
    }
  });

  it("cost is zeroed for all models", () => {
    for (const m of [...staticModels, ...staticCnModels]) {
      expect(m.cost).toBe(ZERO_COST);
    }
  });

  it("maxTokens defaults to 32768 everywhere", () => {
    for (const m of [...staticModels, ...staticCnModels]) {
      expect(m.maxTokens).toBe(32768);
    }
  });

  it("DeepSeek V4 models forward upstream is_vl as-is", () => {
    // The plugin intentionally forwards the upstream is_vl flag verbatim:
    // qoder /model/list reports DeepSeek V4 Pro/Flash as is_vl=true, and we
    // do not second-guess it. Static catalogs mirror that so the fallback
    // path stays consistent with the live catalog.
    const dmodel = staticModels.find((m) => m.id === "dmodel");
    const dfmodel = staticModels.find((m) => m.id === "dfmodel");
    expect(dmodel?.input).toEqual(["text", "image"]);
    expect(dfmodel?.input).toEqual(["text", "image"]);
  });

  it("static catalogs carry price factors mirroring the live /model/list", () => {
    const byId = (id: string) => staticModels.find((m) => m.id === id)?.priceFactor;
    expect(byId("auto")).toBe(0.5);
    expect(byId("ultimate")).toBe(2);
    expect(byId("efficient")).toBe(0);
    expect(byId("smodel")).toBe(8);
    expect(byId("cmodel")).toBe(4);
    expect(byId("qmodel_latest")).toBe(0.1);
    expect(byId("kmodel")).toBe(0.8);
    expect(byId("dmodel")).toBe(0.5);
    expect(byId("dfmodel")).toBe(0.1);
    expect(byId("mmodel")).toBe(0.1);

    const cnByFriendly = (id: string) => staticCnModels.find((m) => m.id === id)?.priceFactor;
    expect(cnByFriendly("auto")).toBe(1);
    expect(cnByFriendly("qwen3.7-max")).toBe(0.5);
    expect(cnByFriendly("deepseek-v4-pro")).toBe(0.8);
    expect(cnByFriendly("deepseek-v4-flash")).toBe(0.3);
  });

  it("CN DeepSeek V4 models are text-only", () => {
    const pro = staticCnModels.find((m) => m.id === "deepseek-v4-pro");
    const flash = staticCnModels.find((m) => m.id === "deepseek-v4-flash");
    expect(pro?.input).toEqual(["text"]);
    expect(flash?.input).toEqual(["text"]);
  });
});

describe("getCachedModelConfig", () => {
  it("returns null for unknown global models (falls through to stream fallback)", () => {
    // Without a local cache file, unknown global models return null; the stream
    // handler then builds a sensible default config.
    expect(getCachedModelConfig("no-such-model", "global")).toBeNull();
  });

  it("classifies known CN reasoning models", () => {
    const config = getCachedModelConfig("dmodel", "cn");
    expect(config).not.toBeNull();
    expect(config?.is_reasoning).toBe(true);
    expect(config?.max_output_tokens).toBe(32768);
  });

  it("classifies CN non-reasoning models", () => {
    const config = getCachedModelConfig("dfmodel", "cn");
    expect(config).not.toBeNull();
    expect(config?.is_reasoning).toBe(false);
  });
});

describe("formatQoderPriceFactor", () => {
  it("formats integers and decimals compactly", () => {
    expect(formatQoderPriceFactor(1)).toBe(" 1");
    expect(formatQoderPriceFactor(0)).toBe(" 0");
    expect(formatQoderPriceFactor(1.6)).toBe(" 1.6");
    expect(formatQoderPriceFactor(0.3)).toBe(" 0.3");
    expect(formatQoderPriceFactor(0.5)).toBe(" 0.5");
    expect(formatQoderPriceFactor(3.2)).toBe(" 3.2");
  });

  it("returns empty string for unknown factors", () => {
    expect(formatQoderPriceFactor(undefined)).toBe("");
    expect(formatQoderPriceFactor(Number.NaN)).toBe("");
  });
});

describe("deriveQoderThinking", () => {
  it("derives effort surface from thinking_config", () => {
    const thinking = deriveQoderThinking(
      {
        key: "dmodel",
        thinking_config: {
          enabled: {
            efforts: { high: { is_default: true }, max: {} },
          },
        },
      } as Parameters<typeof deriveQoderThinking>[0],
      true,
    );
    expect(thinking).toEqual({ mode: "effort", efforts: ["high", "max"], canDisable: false, defaultLevel: "high" });
  });

  it("reports whether the model exposes a disabled mode", () => {
    const withDisabled = deriveQoderThinking(
      {
        key: "dmodel",
        thinking_config: {
          disabled: { description: "Disable thinking" },
          enabled: { efforts: { high: {}, max: {} } },
        },
      } as Parameters<typeof deriveQoderThinking>[0],
      true,
    );
    expect(withDisabled?.canDisable).toBe(true);

    // Cantus-style: a closed effort set with no way to turn thinking off.
    const withoutDisabled = deriveQoderThinking(
      { key: "cmodel", thinking_config: { enabled: { efforts: { high: {}, low: {} } } } } as Parameters<
        typeof deriveQoderThinking
      >[0],
      true,
    );
    expect(withoutDisabled?.canDisable).toBe(false);
  });

  it("returns undefined for non-reasoning models", () => {
    expect(deriveQoderThinking({ key: "lite" } as never, false)).toBeUndefined();
  });

  it("returns undefined when no efforts are configured", () => {
    expect(deriveQoderThinking({ key: "x", thinking_config: {} } as never, true)).toBeUndefined();
  });
});
