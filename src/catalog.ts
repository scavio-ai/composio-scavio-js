/**
 * Every Scavio endpoint as Composio tools, from the tool list bundled with the `scavio` package
 * (`client.tools`). Two toolkits, used alongside buildScavioToolkit() or on their own:
 *
 *   const session = await composio.create("user_1", { experimental: { customToolkits: [
 *     await buildScavioAgentToolkit(),                        // SEARCH_TOOLS, GET_TOOL_DETAILS, CALL_TOOL
 *     await buildScavioPlatformToolkit(["costco", "walmart"]), // every endpoint of two platforms
 *   ] } });
 *
 * Searching and reading a tool's details are free; calling a tool bills that endpoint's credits.
 */
import { experimental_createTool, experimental_createToolkit } from "@composio/core";
import { Scavio } from "scavio";
import { z } from "zod";

export interface CatalogToolkitOptions {
  /** Scavio API key. Falls back to the SCAVIO_API_KEY env var. */
  apiKey?: string;
  /** An existing Scavio client to use instead. */
  client?: Scavio;
}

type JsonSchema = {
  type?: string | string[];
  description?: string;
  enum?: unknown[];
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  items?: JsonSchema;
  properties?: Record<string, JsonSchema>;
  required?: string[];
};

/** A zod schema from a tool's JSON Schema: types, enums, nesting and required fields. */
export function zodFromJsonSchema(schema: JsonSchema, depth = 0): z.ZodTypeAny {
  const described = (t: z.ZodTypeAny) => (schema.description ? t.describe(schema.description) : t);
  if (!schema || typeof schema !== "object" || depth > 6) return z.any();
  if (Array.isArray(schema.enum) && schema.enum.length) {
    const values = schema.enum;
    if (values.every((v) => typeof v === "string")) return described(z.enum(values as [string, ...string[]]));
    const literals = values.map((v) => z.literal(v as string | number | boolean));
    return described(literals.length === 1 ? literals[0]! : z.union(literals as unknown as [z.ZodTypeAny, z.ZodTypeAny]));
  }
  const options = schema.anyOf ?? schema.oneOf;
  if (options) {
    const parts = options.filter((o) => o.type !== "null").map((o) => zodFromJsonSchema(o, depth + 1));
    if (!parts.length) return described(z.any());
    return described(parts.length === 1 ? parts[0]! : z.union(parts as [z.ZodTypeAny, z.ZodTypeAny]));
  }
  const kind = Array.isArray(schema.type) ? schema.type.find((t) => t !== "null") : schema.type;
  switch (kind) {
    case "string":
      return described(z.string());
    case "integer":
      return described(z.number().int());
    case "number":
      return described(z.number());
    case "boolean":
      return described(z.boolean());
    case "array":
      return described(z.array(zodFromJsonSchema(schema.items ?? {}, depth + 1)));
    case "object": {
      if (!schema.properties) return described(z.record(z.string(), z.unknown()));
      const required = new Set(schema.required ?? []);
      const shape: Record<string, z.ZodTypeAny> = {};
      for (const [key, prop] of Object.entries(schema.properties)) {
        const field = zodFromJsonSchema(prop, depth + 1);
        shape[key] = required.has(key) ? field : field.optional();
      }
      return described(z.object(shape).passthrough());
    }
    default:
      return described(z.any());
  }
}

/** Catalog name to tool slug: prefixed, hyphens made underscores, upper case. */
export function scavioToolSlug(name: string): string {
  return `SCAVIO_${name.replaceAll("-", "_")}`.toUpperCase();
}

function scavioClient(options: CatalogToolkitOptions): Scavio {
  return options.client ?? new Scavio({ apiKey: options.apiKey ?? process.env.SCAVIO_API_KEY });
}

type Definition = { name: string; title?: string; description: string; parameters: JsonSchema };

function catalogTool(slug: string, name: string, description: string, schema: JsonSchema, run: (input: Record<string, unknown>) => Promise<Record<string, unknown>>) {
  return experimental_createTool(slug, {
    name,
    description,
    inputParams: zodFromJsonSchema({ ...schema, type: "object", properties: schema.properties ?? {} }),
    execute: async (input: unknown) => {
      try {
        return await run((input ?? {}) as Record<string, unknown>);
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
    },
  });
}

/**
 * SEARCH_TOOLS, GET_TOOL_DETAILS and CALL_TOOL: three tools for every Scavio endpoint. The agent
 * describes the data it needs, reads the inputs of the tool it picked and calls it. An input the
 * API refuses returns the tool's schema and is not charged.
 */
export async function buildScavioAgentToolkit(options: CatalogToolkitOptions = {}) {
  const client = scavioClient(options);
  const specs = (await client.tools.agentTools("json_schema")) as { name: string; description: string; parameters: JsonSchema }[];
  return experimental_createToolkit("SCAVIO_AGENT", {
    name: "Scavio agent tools",
    description: "Find and call any of Scavio's 2,400+ live data endpoints on 337 platforms: search_tools, get_tool_details, call_tool.",
    tools: specs.map((spec) =>
      catalogTool(spec.name.toUpperCase(), spec.name, spec.description, spec.parameters, (input) => client.tools.runAgentTool(spec.name, input)),
    ),
  });
}

/**
 * Every endpoint of the named platforms as its own tool, e.g. `["costco", "walmart"]`. Slugs are
 * `SCAVIO_<NAME>` (`SCAVIO_COSTCO_GAS`); descriptions state the credit cost. Keep the list short:
 * every tool's definition is sent to the model.
 */
export async function buildScavioPlatformToolkit(platforms: string | readonly string[], options: CatalogToolkitOptions = {}) {
  const client = scavioClient(options);
  const names = typeof platforms === "string" ? [platforms] : [...platforms];
  const defs = (await client.tools.definitions({ platforms: names, format: "json_schema" })) as Definition[];
  return experimental_createToolkit("SCAVIO_API", {
    name: `Scavio ${names.join(", ")}`,
    description: `Live data from Scavio, one tool per endpoint: ${names.join(", ")}.`,
    tools: defs.map((d) =>
      catalogTool(scavioToolSlug(d.name), d.title ?? d.name, d.description, d.parameters, (input) => client.tools.call(d.name, input)),
    ),
  });
}
