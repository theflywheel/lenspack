import { DIMENSION_TYPES, FORMATS, GRAINS, queryKeys, querySchema } from "@lenspack/core";
import { z } from "zod";

import { expandExpr, operands, parseExpr } from "./expr";

export { FORMATS, GRAINS } from "@lenspack/core";

// The pack is the only place a domain is described. Humans write it; it is
// reviewed in git; the model only ever names keys from it. The `sql` fragments
// are trusted code precisely because they never come from a request.

const slug = z.string().regex(/^[a-z][a-z0-9_]*$/, "lowercase letters, digits and underscores, starting with a letter");
// A table (optionally schema-qualified) or a search index; index names carry
// hyphens, may be a pattern, or a comma-separated list searched as one.
// Printers quote it; it is never a fragment.
const qualified = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_*-]*(,[A-Za-z_][A-Za-z0-9_*-]*)*(\.[A-Za-z_][A-Za-z0-9_*-]*)?$/, "a table or index name (or index list), optionally schema-qualified");
const column = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "a column name");
// A column, or a document field path such as "attrs.region.keyword". The one
// way to name data that every connector understands.
export const fieldPath = z.string().regex(/^[A-Za-z_@][A-Za-z0-9_@]*(\.[A-Za-z_@][A-Za-z0-9_@]*)*$/, 'a column or field path, e.g. "region" or "attrs.region.keyword"');

export const AGGS = ["count", "count_distinct", "sum", "avg", "min", "max", "median", "p90", "p95"] as const;

// A fragment is one string, or one per dialect when the engines genuinely
// differ (a date difference, a regex). `default` covers the rest. A driver
// added outside lenspack reads the entry named after its dialect.
const dialectFragment = z.string().min(1).max(500).optional();
export const fragmentSchema = z.union([
  z.string().min(1).max(500),
  z
    .object({
      default: dialectFragment,
      postgres: dialectFragment,
      duckdb: dialectFragment,
      mysql: dialectFragment,
      sqlite: dialectFragment,
      clickhouse: dialectFragment,
      // Query DSL JSON for a filter; a Painless script for a dimension or measure.
      elasticsearch: z.string().min(1).max(2000).optional(),
    })
    .catchall(z.string().min(1).max(2000))
    .refine((f) => Object.values(f).some(Boolean), { message: "a per-dialect fragment needs at least one entry" }),
]);
export type Fragment = z.infer<typeof fragmentSchema>;

/**
 * The fragment for a dialect. A bare string (or `default`) is SQL: it serves
 * a reader that prints SQL (`sql`), never a search engine or other host.
 */
export function maybeFragmentFor(fragment: Fragment, dialect: string, sql = false): string | undefined {
  if (typeof fragment === "string") return sql ? fragment : undefined;
  return (fragment as Record<string, string | undefined>)[dialect] ?? (sql ? fragment.default : undefined);
}

// A structured predicate: the connector-neutral way to say "only these rows".
export const WHERE_OPS = ["eq", "neq", "in", "gt", "gte", "lt", "lte", "exists", "missing"] as const;
const whereValue = z.union([z.string(), z.number(), z.boolean(), z.array(z.union([z.string(), z.number(), z.boolean()])).min(1).max(100)]);
export const whereSchema = z
  .object({ field: fieldPath, op: z.enum(WHERE_OPS).default("eq"), value: whereValue.optional() })
  .refine((w) => (w.op === "exists" || w.op === "missing") === (w.value === undefined), { message: "every op but exists and missing takes a value" })
  .refine((w) => (w.op === "in") === Array.isArray(w.value), { message: "in takes a list; the other ops take one value" });
export type Where = z.infer<typeof whereSchema>;

export const joinSchema = z.object({
  to: slug,
  // "things.owner_id = owners.id" — parsed, never inlined.
  on: z.string().regex(/^\s*[a-z][a-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*\s*=\s*[a-z][a-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*\s*$/, 'e.g. "things.owner_id = owners.id"'),
  type: z.enum(["many_to_one", "one_to_one", "one_to_many"]),
});

export const entitySchema = z.object({
  source: qualified,
  grain: z.string().max(200).optional(),
  // A column, or an expression that yields a timestamp — schemas that store
  // epoch milliseconds in a BIGINT are common enough to deserve first-class
  // support: `time: { sql: { postgres: "to_timestamp(createdtime / 1000.0)", duckdb: "epoch_ms(createdtime)" } }`.
  // A field holding numbers rather than timestamps says its unit, and every
  // connector converts: `time: { field: Data.createdTime, unit: epoch_ms }`.
  // A column of calendar dates with no time of day says so:
  // `time: { field: dispatched_on, type: date }`. A day, week or month of
  // dates is the same in every time zone, so the dates are bucketed as they
  // are, and a window is compared with them as dates.
  time: z
    .union([
      fieldPath,
      z.object({ sql: fragmentSchema, type: z.literal("date").optional() }),
      z.object({ field: fieldPath, unit: z.enum(["epoch_ms", "epoch_s"]) }),
      z.object({ field: fieldPath, type: z.literal("date") }),
    ])
    .optional(),
  // A tenant column, or one whose tenant ids nest ("ke" owns "ke.bomet"):
  // `tenant: { field: tenant_id, match: subtree }` lets a parent tenant read
  // its own rows and every descendant's.
  tenant: z.union([fieldPath, z.object({ field: fieldPath, match: z.enum(["exact", "subtree"]).default("exact") })]).optional(),
  // A predicate every query over this entity carries, e.g. soft deletes:
  // `filter: "isdeleted = false"`. Pushed into the entity's subquery.
  filter: fragmentSchema.optional(),
  where: z.array(whereSchema).max(20).optional(),
  joins: z.array(joinSchema).default([]),
  // Where each row is: its latitude and longitude columns, in degrees (WGS 84).
  // An entity with a location can be drawn as points on a map.
  geo: z.object({ lat: fieldPath, lon: fieldPath }).optional(),
});

const named = {
  label: z.string().max(80).optional(),
  hint: z.string().max(400).optional(),
  synonyms: z.array(z.string().max(40)).max(20).default([]),
  // A key in a pack file is verified by the review that merged it. Only a
  // proposal written by the model starts unverified.
  verified: z.boolean().default(true),
};

// How a dimension reads on one entity: a field, a fragment, or a JSON path.
const dimensionSource = {
  field: fieldPath.optional(),
  sql: fragmentSchema.optional(),
  json: z.array(z.string().min(1).max(80)).min(1).max(8).optional(),
};
const oneSource = (d: { field?: unknown; sql?: unknown; json?: unknown }) => (d.field ? 1 : 0) + (d.sql ? 1 : 0) + (d.json ? 1 : 0) === 1;

export const dimensionSchema = z
  .object({
    key: slug,
    entity: slug,
    ...dimensionSource,
    // The same concept on other entities (a conformed dimension). It is what
    // lets one "region" group measures that live on different entities, and
    // what a cross-entity ratio joins its two sides on.
    also: z.record(slug, z.object(dimensionSource).refine(oneSource, { message: "exactly one of field, sql or json" })).optional(),
    type: z.enum(DIMENSION_TYPES).default("string"),
    grains: z.array(z.enum(GRAINS)).optional(),
    ...named,
  })
  .refine(oneSource, { message: "a dimension has exactly one of field, sql or json" });

// The inner stage of a two-stage measure; the outer agg skips a key whose value fails `having`.
export const perSchema = z
  .object({
    key: z.union([fieldPath, z.object({ sql: fragmentSchema })]),
    agg: z.enum(AGGS).exclude(["median", "p90", "p95"]),
    sql: fragmentSchema.optional(),
    field: fieldPath.optional(),
    filter: fragmentSchema.optional(),
    where: z.array(whereSchema).max(20).optional(),
    having: z
      .union([
        z.object({ op: z.enum(["eq", "neq", "gt", "gte", "lt", "lte"]), value: z.number() }),
        // Both ends kept: sessions per user "3-5" is { op: between, value: [3, 5] }.
        z.object({ op: z.literal("between"), value: z.tuple([z.number(), z.number()]) }).refine((h) => h.value[0] <= h.value[1], { message: "between takes [low, high] with low <= high" }),
      ])
      .optional(),
  })
  .refine((p) => !(p.sql && p.field), { message: "per has sql or field, not both" })
  .refine((p) => p.agg !== "count" || !p.sql, { message: "count takes no sql; count a field (non-null values), or use count_distinct or sum" })
  .refine((p) => p.agg === "count" || !!p.sql || !!p.field, { message: "an aggregate other than count needs sql or field" });

export const measureSchema = z
  .object({
    key: slug,
    entity: slug,
    agg: z.enum(AGGS).optional(),
    sql: fragmentSchema.optional(),
    field: fieldPath.optional(),
    // Arithmetic over other measures: "weight / things", "received - dispatched",
    // "(a + b) / c * 100". Operands on different entities are computed
    // separately and combined per group.
    derived: z
      .string()
      .max(300)
      .refine((s) => {
        try {
          parseExpr(s);
          return true;
        } catch {
          return false;
        }
      }, 'measure keys and numbers with + - * / and parentheses, e.g. "weight / things"')
      .optional(),
    // An extra predicate on the base rows, e.g. "state = 'broken'".
    filter: fragmentSchema.optional(),
    where: z.array(whereSchema).max(20).optional(),
    // One number read at whichever level of a hierarchy is being viewed, when
    // the source keeps a row per level (targets set per region and per
    // sub-region): `levels: { region: target_at_region, subregion: target_at_subregion }`.
    levels: z.record(slug, slug).optional(),
    // One value per key first, then `agg` over those values:
    // `agg: median, per: { key: order_id, agg: count }` is the median items per order.
    per: perSchema.optional(),
    // Multiplies the aggregate, e.g. people per item handed out.
    scale: z.number().refine((n) => n !== 0 && Number.isFinite(n), "a non-zero number").optional(),
    format: z.enum(FORMATS).default("number"),
    ...named,
  })
  .refine((m) => [m.agg, m.derived, m.levels].filter(Boolean).length === 1, {
    message: "a measure has exactly one of agg (with optional sql or field, filter, where, scale), derived, or levels",
  })
  .refine((m) => (m.agg ? true : !m.sql && !m.field && !m.filter && !m.where && !m.scale), { message: "sql, field, filter, where and scale belong to a measure with agg" })
  .refine((m) => !(m.sql && m.field), { message: "a measure has sql or field, not both" })
  .refine((m) => m.agg !== "count" || !m.sql, { message: "count takes no sql; count a field (non-null values), or use count_distinct or sum" })
  .refine((m) => !m.per || (!!m.agg && !m.sql && !m.field && !m.filter && !m.where), { message: "a measure with per takes agg over the per-key values; its sql, field, filter and where go inside per" })
  .refine((m) => !m.agg || m.agg === "count" || !!m.sql || !!m.field || !!m.per, { message: "an aggregate other than count needs sql or field" });

function knownZone(timeZone: string) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

export const packSchema = z.object({
  pack: slug,
  version: z.number().int().min(1),
  // What people call it in the board menu ("Online shop"); the pack's name when absent.
  title: z.string().max(80).optional(),
  description: z.string().max(500).optional(),
  // Where a day starts: calendar windows (a board's date range, "a month
  // ago → today", "last month") and series buckets are local dates in this
  // zone. UTC when absent. An IANA name, never an offset like "+03:00", which
  // Postgres reads with its sign reversed.
  timeZone: z
    .string()
    .max(64)
    .refine((tz) => /^[A-Za-z]/.test(tz) && knownZone(tz), 'an IANA time zone, e.g. "Africa/Nairobi"')
    .optional(),
  entities: z.record(slug, entitySchema),
  dimensions: z.array(dimensionSchema).default([]),
  measures: z.array(measureSchema).default([]),
  // Dimensions that nest, coarse to fine. Picking a value on one level narrows
  // the board to it and moves anything grouped at or above it one level down.
  hierarchies: z.record(slug, z.array(slug).min(2).max(10)).default({}),
  // What the model is told beyond the keys, reviewed with them: domain rules
  // the keys cannot say ("never add a measure from one channel to one from
  // another"), and questions whose right query someone has checked. Both go
  // into every turn's prompt, so both are bounded.
  instructions: z.string().max(2000).optional(),
  examples: z
    .array(
      z.object({
        question: z.string().min(1).max(200),
        query: querySchema,
        note: z.string().max(200).optional(),
        // The same question in other words or languages (a chip's translations): answered by the same query.
        // Only the question is shown to the model; these are matched when someone asks one of them.
        wordings: z.array(z.string().min(1).max(200)).max(10).optional(),
      }),
    )
    .max(12)
    .default([]),
});

export type Pack = z.infer<typeof packSchema>;
export type PackEntity = z.infer<typeof entitySchema>;
export type PackDimension = z.infer<typeof dimensionSchema>;
export type PackMeasure = z.infer<typeof measureSchema>;

/** An entity's tenant column and how a tenant id matches it. */
export function tenantOf(entity: PackEntity): { field: string; match: "exact" | "subtree" } | null {
  const t = entity.tenant;
  if (!t) return null;
  return typeof t === "string" ? { field: t, match: "exact" } : { field: t.field, match: t.match ?? "exact" };
}
export type Agg = (typeof AGGS)[number];

/** True when an entity's time is a calendar date with no time of day (`type: date`). */
export function datedTime(entity: PackEntity | undefined): boolean {
  const t = entity?.time;
  return !!t && typeof t === "object" && "type" in t && t.type === "date";
}

/** The column or field an entity's time reads, or null for none or an expression. */
export function timeFieldOf(entity: PackEntity | undefined): string | null {
  const t = entity?.time;
  if (!t) return null;
  if (typeof t === "string") return t;
  return "field" in t ? t.field : null;
}

export type ParsedJoin = { left: { entity: string; column: string }; right: { entity: string; column: string } };

export function parseJoinOn(on: string): ParsedJoin {
  const [l, r] = on.split("=").map((s) => s.trim()) as [string, string];
  const [le, lc] = l.split(".") as [string, string];
  const [re, rc] = r.split(".") as [string, string];
  return { left: { entity: le, column: lc }, right: { entity: re, column: rc } };
}

export type PackProblem = { path: string; message: string };

/** A measure's expression over aggregating measures only (derived operands inlined). */
export function expandedExpr(pack: Pack, key: string) {
  return expandExpr(key, (k) => pack.measures.find((m) => m.key === k)?.derived);
}

/** Cross-reference checks the zod schema cannot express. */
export function checkPack(pack: Pack): PackProblem[] {
  const problems: PackProblem[] = [];
  const entities = new Set(Object.keys(pack.entities));
  const keys = new Map<string, string>();

  for (const [entityKey, entity] of Object.entries(pack.entities)) {
    for (const [i, join] of entity.joins.entries()) {
      const path = `entities.${entityKey}.joins[${i}]`;
      if (!entities.has(join.to)) problems.push({ path, message: `joins an unknown entity "${join.to}"` });
      const parsed = parseJoinOn(join.on);
      const named = new Set([parsed.left.entity, parsed.right.entity]);
      if (!named.has(entityKey) || !named.has(join.to) || named.size !== 2)
        problems.push({ path, message: `"on" must reference exactly ${entityKey} and ${join.to}` });
    }
  }

  for (const [i, d] of pack.dimensions.entries()) {
    const path = `dimensions[${i}]`;
    if (keys.has(d.key)) problems.push({ path, message: `key "${d.key}" already used by ${keys.get(d.key)}` });
    keys.set(d.key, path);
    if (!entities.has(d.entity)) problems.push({ path, message: `unknown entity "${d.entity}"` });
    if (d.grains && d.type !== "time") problems.push({ path, message: "grains only apply to a time dimension" });
    for (const other of Object.keys(d.also ?? {})) {
      if (!entities.has(other)) problems.push({ path: `${path}.also.${other}`, message: `unknown entity "${other}"` });
      else if (other === d.entity) problems.push({ path: `${path}.also.${other}`, message: "also names the dimension's own entity" });
    }
  }

  const dimsByKey = new Map(pack.dimensions.map((d) => [d.key, d]));
  const inHierarchy = new Map<string, string>();
  for (const [name, levels] of Object.entries(pack.hierarchies)) {
    const path = `hierarchies.${name}`;
    if (keys.has(name)) problems.push({ path, message: `"${name}" is already a dimension or measure key` });
    for (const key of levels) {
      const d = dimsByKey.get(key);
      if (!d) problems.push({ path, message: `unknown dimension "${key}"` });
      else if (d.type === "time") problems.push({ path, message: `"${key}" is a time dimension; time has grains, not a hierarchy` });
      if (inHierarchy.has(key)) problems.push({ path, message: `"${key}" is already a level of "${inHierarchy.get(key)}"` });
      inHierarchy.set(key, name);
    }
  }

  const measureEntity = new Map(pack.measures.map((m) => [m.key, m.entity]));
  for (const [i, m] of pack.measures.entries()) {
    const path = `measures[${i}]`;
    if (keys.has(m.key)) problems.push({ path, message: `key "${m.key}" already used by ${keys.get(m.key)}` });
    keys.set(m.key, path);
    if (!entities.has(m.entity)) problems.push({ path, message: `unknown entity "${m.entity}"` });
    if (m.levels) {
      for (const [level, target] of Object.entries(m.levels)) {
        if (!inHierarchy.has(level)) problems.push({ path, message: `level "${level}" is not a level of any hierarchy` });
        const t = pack.measures.find((x) => x.key === target);
        if (!t) problems.push({ path, message: `level "${level}" names unknown measure "${target}"` });
        else if (t.levels) problems.push({ path, message: `"${target}" has levels of its own` });
      }
      const hs = new Set(Object.keys(m.levels).map((l) => inHierarchy.get(l)));
      if (hs.size > 1) problems.push({ path, message: "levels come from one hierarchy" });
    }
    if (m.derived) {
      const ops = operands(parseExpr(m.derived));
      for (const operand of ops) {
        const ent = measureEntity.get(operand);
        if (!ent) problems.push({ path, message: `derived measure refers to unknown measure "${operand}"` });
      }
      try {
        expandedExpr(pack, m.key);
      } catch (e) {
        problems.push({ path, message: e instanceof Error ? e.message : String(e) });
      }
      // A derived measure is read at the grain of one of its operands.
      const entities = new Set(ops.map((o) => measureEntity.get(o)).filter(Boolean));
      if (entities.size && !entities.has(m.entity)) problems.push({ path, message: `a derived measure's entity is one of its operands' (${[...entities].join(", ")}), not "${m.entity}"` });
    }
  }

  // An example names only verified keys, the ones the model is shown; the
  // server also resolves each one when it opens the pack's source.
  const verifiedDims = new Set(pack.dimensions.filter((d) => d.verified).map((d) => d.key));
  const verifiedMeasures = new Set(pack.measures.filter((m) => m.verified).map((m) => m.key));
  for (const [i, { query }] of pack.examples.entries()) {
    const path = `examples[${i}].query`;
    const k = queryKeys(query);
    for (const e of k.entities) if (!entities.has(e)) problems.push({ path, message: `unknown entity "${e}"` });
    for (const m of k.measures) if (!verifiedMeasures.has(m)) problems.push({ path, message: `no verified measure "${m}"` });
    for (const d of k.dimensions) if (!verifiedDims.has(d)) problems.push({ path, message: `no verified dimension "${d}"` });
  }

  return problems;
}
