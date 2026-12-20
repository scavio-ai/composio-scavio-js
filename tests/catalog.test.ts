import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Scavio, toolCatalog } from "scavio";

import { buildScavioAgentToolkit, buildScavioPlatformToolkit, zodFromJsonSchema } from "../src/index";

type T = { slug: string; description: string; inputParams: { parse: (v: unknown) => unknown }; execute: (input: unknown, ctx?: unknown) => Promise<Record<string, unknown>> };
const client = () => new Scavio({ apiKey: "sk_test", maxRequestsPerSecond: 50 });
const bySlug = (tk: { tools: unknown[] }) => Object.fromEntries((tk.tools as T[]).map((t) => [t.slug, t]));

describe("catalog toolkits", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, status: 200, json: () => Promise.resolve({ data: { ok: true } }) } as Response));
  });
  afterEach(() => vi.unstubAllGlobals());

  it("converts every catalog schema to zod, keeping required fields", async () => {
    const names = (await toolCatalog.list()).map((t: { name: string }) => t.name);
    const defs = (await toolCatalog.definitions({ names, format: "json_schema" })) as { name: string; parameters: { required?: string[] } }[];
    expect(defs.length).toBeGreaterThan(2000);
    for (const d of defs) {
      const schema = zodFromJsonSchema({ ...d.parameters, type: "object" }) as unknown as { shape: Record<string, { isOptional: () => boolean }> };
      const required = Object.entries(schema.shape).filter(([, f]) => !f.isOptional()).map(([k]) => k);
      expect(required.sort(), d.name).toEqual([...(d.parameters.required ?? [])].sort());
    }
  });

  it("agent toolkit: three tools reach every endpoint", async () => {
    const tools = bySlug(await buildScavioAgentToolkit({ client: client() }));
    expect(Object.keys(tools).sort()).toEqual(["CALL_TOOL", "GET_TOOL_DETAILS", "SEARCH_TOOLS"]);
    const found = await tools.SEARCH_TOOLS!.execute({ query: "etsy ceramic mug" });
    expect((found.tools as { name: string }[])[0]!.name).toBe("etsy_search");
    expect(JSON.stringify(await tools.CALL_TOOL!.execute({ name: "etsy_search" }))).toMatch(/needs query/);
    expect(fetch).not.toHaveBeenCalled();
    await tools.CALL_TOOL!.execute({ name: "etsy_search", arguments: { query: "mug" } });
    expect(vi.mocked(fetch).mock.calls[0]![0]).toBe("https://api.scavio.dev/api/v1/etsy/search");
  });

  it("platform toolkit: one tool per endpoint, priced, validated", async () => {
    const tools = bySlug(await buildScavioPlatformToolkit(["costco", "Home Depot"], { client: client() }));
    expect(Object.keys(tools)).toEqual(expect.arrayContaining(["SCAVIO_COSTCO_GAS", "SCAVIO_HOMEDEPOT_CLEARANCE"]));
    const clearance = tools.SCAVIO_HOMEDEPOT_CLEARANCE!;
    expect(clearance.description).toMatch(/credit/);
    expect(() => clearance.inputParams.parse({})).toThrow();
    await clearance.execute({ store_id: "1103" });
    expect(vi.mocked(fetch).mock.calls.at(-1)![0]).toBe("https://api.scavio.dev/api/v1/homedepot/clearance");
  });

  it("errors come back as data", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network down")));
    const tools = bySlug(await buildScavioPlatformToolkit("homedepot", { client: client() }));
    const out = await tools.SCAVIO_HOMEDEPOT_CLEARANCE!.execute({ store_id: "1" });
    expect(String(out.error)).toMatch(/network down/);
  });

  it("unknown platform fails loudly", async () => {
    await expect(buildScavioPlatformToolkit("not-a-site", { client: client() })).rejects.toThrow(/Unknown platform/);
  });
});
