import { type BoardConfig, type BoardOp, type ComputedParts, MAX_OFFSET, type MeasuredQuery, type Query, computedParts, furtherMeasureWords, measured, nearest, overTime } from "@lenspack/core";
import { type MeasureExpr, type Pack, type PackMeasure, evaluate, expandedExpr, formatExpr, natureOf, operands } from "@lenspack/pack";

import { COMPUTE_ROWS, applyCompute, computeBase, computeRefusal, describeComputed, readWindow } from "./compute";
import type { Connector } from "./connector";
import { type DataRow, MAX_SERIES, SPLIT_ROWS, type WidgetData, compared, limitGroups, sortGroups, sortSeries } from "./data";
import { drilledQuery, packAtLevel, viewedLevel } from "./levels";
import { type Capabilities, type Ctx, ResolveError, SQL_CAPABILITIES, nowOf, resolve, timeWindowOf } from "./resolve";

export type RunOptions = {
  pack: Pack;
  connector: Connector;
  ctx?: Ctx;
  timeoutMs?: number;
  /** Set by the engine for a computed query's base: every series, at most this many rows. */
  baseRows?: number;
  /** false: the source's cache of answers is neither read nor filled (an export). */
  cache?: false;
};

// Groups fetched per operand of a cross-entity measure. The operands are
// combined after aggregation, so each must return every group, not its own top N.
const ACROSS_LIMIT = 10_000;

type AcrossSide = {
  measure: PackMeasure;
  /** The operand as the pack names it: a per-level measure by its levels key. */
  named: string;
  query: Query;
  /** The operand's entity has no time: one number for every period (per series if split). */
  timeless: boolean;
  /** Filters this operand's entity has no dimension for, so they do not narrow it. */
  unfiltered: string[];
};
type Across = { def: PackMeasure; expr: MeasureExpr; sides: AcrossSide[] };

/**
 * Arithmetic whose operands live on different entities (delivered per target,
 * where deliveries and targets are separate tables or indexes), or that uses a
 * per-key measure. Each operand is the same query over its own measure; the
 * results are combined per group. Returns null for anything else.
 */
function acrossEntities(query: Query, pack: Pack): Across | null {
  if (!measured(query)) return null;
  const def = pack.measures.find((m) => m.key === query.measure);
  if (!def?.derived) return null;
  const expr = expandedExpr(pack, def.key);
  const measures = operands(expr).map((k) => pack.measures.find((m) => m.key === k)).filter((m): m is PackMeasure => !!m);
  if (new Set(measures.map((m) => m.entity)).size < 2 && !measures.some((m) => m.per)) return null;
  // A group can have rows in one period and not the other on either side, and
  // a breakdown with compare keeps only the groups of the current period, so
  // the previous value of a ratio per group would be computed from part of it.
  if (query.kind === "breakdown" && query.compare)
    throw new ResolveError("NOT_SUPPORTED", `"${def.key}" combines measures on several entities, so it is compared to the previous period as one number, not per group`, def.key, "value");
  const base = (key: string): Query => (query.kind === "breakdown" ? { ...query, measure: key, limit: ACROSS_LIMIT } : { ...query, measure: key });
  const named = (key: string) => pack.measures.find((m) => m.derived?.trim() === key)?.key ?? key;
  // A filter on a dimension another operand's entity does not have (a kind
  // of item, when the goal is set per region) narrows the home operand only,
  // and only where that reads right (below). Explain and the data say so.
  const has = (entity: string, dimension: string) => {
    const d = pack.dimensions.find((x) => x.key === dimension);
    return !d || d.entity === entity || !!d.also?.[entity];
  };
  const filters = query.filters ?? [];
  const sides = measures.map((m): AcrossSide => {
    const home = m.entity === def.entity;
    const kept = home ? filters : filters.filter((f) => has(m.entity, f.dimension));
    const unfiltered = home ? [] : [...new Set(filters.filter((f) => !has(m.entity, f.dimension)).map((f) => f.dimension))];
    const q = { ...base(m.key), filters: kept.length ? kept : undefined } as Query;
    // An operand with no time (a target, a capacity) is the same in every
    // period: each bucket, and the previous period, use that one number.
    const timeless = !home && !pack.entities[m.entity]?.time;
    return { measure: m, named: named(m.key), query: timeless ? untimed(q, m.key, true) : q, timeless, unfiltered };
  });
  // Left whole, an operand that only divides reads as "this kind over the
  // whole goal" when it is a reference value (a target, a capacity), not
  // events counted over time. Anything else would add or subtract rows the
  // filter excludes elsewhere, as would a divisor beside another that the
  // filter does narrow.
  const { divides, counts } = placed(expr);
  const events = (m: PackMeasure) => (m.agg === "count" || m.agg === "count_distinct") && !!pack.entities[m.entity]?.time;
  for (const s of sides)
    for (const dimension of s.unfiltered) {
      if (!counts.has(s.measure.key) && !events(s.measure) && sides.every((t) => !divides.has(t.measure.key) || t.unfiltered.includes(dimension))) continue;
      const answer = sides.filter((t) => filters.every((f) => has(t.measure.entity, f.dimension))).map((t) => t.named);
      throw new ResolveError(
        "NOT_SUPPORTED",
        `"${def.key}" cannot be narrowed by "${dimension}": its operand ${s.named} lives on "${s.measure.entity}", which has no such dimension. ${answer.length ? `Measures that can be: ${answer.join(", ")}.` : "None of its operands takes every filter."}`,
        def.key,
        answer[0],
      );
    }
  return { def, expr, sides };
}

// A query over an entity with no time: one value for every period, or one per
// series of a split series when `perSeries`; a breakdown just loses its window.
function untimed(q: Query, measure: string, perSeries = false): Query {
  const { time: _time, ...rest } = q as Query & { time?: unknown };
  if (q.kind === "series" && q.by && perSeries) return { kind: "breakdown", dimension: q.by, measure, limit: ACROSS_LIMIT, sort: "desc", filters: rest.filters };
  if (q.kind === "series" || q.kind === "value") return { kind: "value", measure, filters: rest.filters };
  return rest as Query;
}

// Operands under an odd number of divisors (b in a / b, b and c in
// a / (b + c)) scale the answer; the rest count into it. One can do both.
function placed(e: MeasureExpr, under = false, out = { divides: new Set<string>(), counts: new Set<string>() }) {
  if (e.t === "measure") (under ? out.divides : out.counts).add(e.key);
  else if (e.t === "neg") placed(e.arg, under, out);
  else if (e.t === "op") {
    placed(e.l, under, out);
    placed(e.r, e.op === "/" ? !under : under, out);
  }
  return out;
}

const unnarrowed = (s: AcrossSide) => `${s.named} is not narrowed by ${s.unfiltered.join(", ")}: "${s.measure.entity}" has no such dimension`;
const notesOf = (data: WidgetData[], more: string[] = []) => {
  const notes = [...new Set([...data.flatMap((d) => d.notes ?? []), ...more])];
  return notes.length ? notes : undefined;
};

// A group missing from an operand had no rows there: zero for a count, a
// distinct count or a sum (nothing delivered yet), unknown for anything else.
const emptyIs = (pack: Pack, key: string) => (natureOf(pack, key) === "level" ? null : 0);

function combine(query: Query, across: Across, data: WidgetData[], pack: Pack): WidgetData {
  const { def, expr, sides } = across;
  const format = def.format ?? "number";
  const approximate = data.some((d) => d.approximate) || undefined;
  const truncated = data.some((d) => d.truncated) || undefined;
  // Each operand of a split series keeps its own top series, so the combined
  // answer cannot count what was left out, only say which operand lost some.
  // An operand the source cut says so in its own words.
  const topOnly = (n: string) => /^top \d+ of/.test(n);
  const lost = sides.filter((_, i) => data[i]!.notes?.some(topOnly)).map((s) => `${s.named} keeps only its top ${MAX_SERIES} series; the others are computed without it`);
  const cut = data.flatMap((d) => (d.truncated ? (d.notes ?? []).filter((n) => !topOnly(n)) : []));
  const notes = notesOf([], [...sides.filter((s) => s.unfiltered.length).map(unnarrowed), ...lost, ...cut]);
  const homeIndex = Math.max(0, sides.findIndex((s) => s.measure.entity === def.entity));
  const home = data[homeIndex]!;

  if (query.kind === "value") {
    const now = (i: number) => data[i]!.rows[0]?.value ?? null;
    const value = evaluate(expr, (k) => now(sides.findIndex((s) => s.measure.key === k)));
    const out: WidgetData = { rows: [{ group: def.key, value, count: home.total }], total: home.total, format, approximate, notes, truncated };
    if (sides.every((s, i) => s.timeless || data[i]!.compare)) {
      const previous = evaluate(expr, (k) => {
        const i = sides.findIndex((s) => s.measure.key === k);
        return sides[i]!.timeless ? now(i) : data[i]!.compare!.previous;
      });
      out.compare = compared(value, previous);
    }
    return out;
  }

  const byKey = data.map((d) => new Map(d.rows.map((r) => [keyOf(r), r])));
  // A timeless operand of a series has no buckets of its own to contribute.
  const keys = [...new Set(sides.flatMap((s, i) => (s.timeless && query.kind === "series" ? [] : data[i]!.rows.map(keyOf))))];
  const rows: DataRow[] = keys.map((k) => {
    const shape = sides.map((_, i) => byKey[i]!.get(k)).find(Boolean)!;
    const operand = (i: number): number | null => {
      const s = sides[i]!;
      if (s.timeless && query.kind === "series") {
        const hit = query.by ? data[i]!.rows.find((d) => d.group === shape.series) : data[i]!.rows[0];
        return hit ? hit.value : emptyIs(pack, s.measure.key);
      }
      const r = byKey[i]!.get(k);
      return r ? r.value : emptyIs(pack, s.measure.key);
    };
    const value = evaluate(expr, (key) => operand(sides.findIndex((s) => s.measure.key === key)));
    return { group: shape.group, ...(shape.series !== undefined ? { series: shape.series } : {}), value, count: byKey[homeIndex]!.get(k)?.count ?? 0 };
  });
  // Unsorted ("none"), the home operand's rows come first, as they came.
  const shown = query.kind === "breakdown" ? limitGroups(sortGroups(rows, query), query) : sortSeries(rows);
  return { rows: shown, total: shown.reduce((s, r) => s + r.count, 0), format, approximate, notes, truncated };
}

// One row per group and series: how the operands of a combined measure line up.
const keyOf = (r: DataRow) => `${r.group}\u0000${r.series ?? ""}`;

const refusal = (e: ResolveError): WidgetData => ({ rows: [], total: 0, format: "number", error: e.message, hint: e.nearest, ...(e.notice ? { notice: e.notice } : {}) });

/** Compile and run one query. Resolution errors come back as data, not throws. */
export async function run(query: Query, opts: RunOptions): Promise<WidgetData> {
  // Per-level measures are read at the level this query views.
  const view = { ...opts, pack: packAtLevel(opts.pack, viewedLevel(query, opts.pack)) };
  if (measured(query) && query.compute) return runComputed(query, view);
  if (query.kind === "breakdown" && (query.share || query.other)) return withWhole(query, view);
  const data = measured(query) && query.measures?.length ? await runMeasures(query, view) : await runOne(query, view);
  return query.kind === "breakdown" ? withoutEmptyGroups(data, query.measure, view.pack) : data;
}

// Computed after the source answers: the source answers the base query (the
// measure per group and time bucket, every group, within COMPUTE_ROWS), and
// the steps run here, the same for every source.
async function runComputed(query: MeasuredQuery, opts: RunOptions): Promise<WidgetData> {
  if (query.measures?.length) return runComputedMeasures(query, opts);
  const refused = computeRefusal(query, opts.pack);
  if (refused) return refusal(refused);
  const ctx = { ...opts.ctx, now: nowOf(opts.ctx) };
  const own = timeWindowOf(query, opts.pack, ctx);
  const read = readWindow(query, own, opts.pack.timeZone);
  const data = await run(computeBase(query, read), { ...opts, ctx, baseRows: COMPUTE_ROWS });
  if (data.error) return data;
  try {
    return applyCompute(query, data, opts.pack, own, ctx.now);
  } catch (e) {
    if (e instanceof ResolveError) return refusal(e);
    throw e;
  }
}

/** The plain part of a computed question with further measures, asked for every group so each shown group is found. */
const plainOf = (parts: ComputedParts): Query | null => (parts.plain ? (parts.plain.query.kind === "breakdown" ? { ...parts.plain.query, limit: SPLIT_ROWS } : parts.plain.query) : null);

// A computed question with further measures (core computedParts). The steps run on the first measure. The ratio's own
// two figures, and any further measure with no step over time, come from one plain query over the same groups. Each
// further measure that takes the steps over time is computed on its own, so its own rules apply (its own window,
// never past now, never added up when it does not add up). Every part reads on one clock, and each further figure
// fills in the first measure's groups, in that row's `values`.
async function runComputedMeasures(query: MeasuredQuery, opts: RunOptions): Promise<WidgetData> {
  const refused = computeRefusal(query, opts.pack);
  if (refused) return refusal(refused);
  const parts = computedParts(query);
  const { primary, plain, stepped } = parts;
  const o = { ...opts, ctx: { ...opts.ctx, now: nowOf(opts.ctx) } };
  const plainQuery = plainOf(parts);
  const [main, base, others] = await Promise.all([runComputed(primary, o), plainQuery ? run(plainQuery, o) : null, Promise.all(stepped.map((s) => runComputed(s.query, o)))]);
  if (main.error) return main;
  if (base?.error) return base;
  const failed = others.findIndex((d) => d.error);
  if (failed >= 0) return { ...others[failed]!, error: furtherMeasureWords(stepped[failed]!.key, others[failed]!.error!) };
  const lookup = (d: WidgetData) => {
    const byKey = new Map(d.rows.map((r) => [keyOf(r), r]));
    return (r: DataRow) => (query.kind === "value" ? d.rows[0] : byKey.get(keyOf(r)));
  };
  const fromBase = base ? lookup(base) : null;
  const fromOthers = others.map(lookup);
  const rows = main.rows.map((r): DataRow => {
    const values: Record<string, number | null> = {};
    if (plain && fromBase) {
      // No records (no row, or a sum of nothing): 0 for a count or a sum, as the ratio counted it; no value otherwise.
      const b = fromBase(r);
      values[query.measure] = b?.value ?? emptyIs(opts.pack, query.measure);
      for (const k of plain.keys) values[k] = b?.values?.[k] ?? emptyIs(opts.pack, k);
    }
    stepped.forEach((s, i) => (values[s.key] = fromOthers[i]!(r)?.value ?? null));
    return { ...r, values };
  });
  const timed = query.compute!.steps.some(overTime);
  const said: string[] = [];
  if (plain) {
    const ratio = query.compute!.steps.find((s) => s.op === "ratio")!;
    const extra = plain.keys.filter((k) => k !== ratio.to);
    said.push(
      timed
        ? `values: ${[query.measure, ...plain.keys].join(", ")} are plain figures over the whole time range, before any step`
        : `values: ${query.measure} and ${ratio.to} are the two figures the ratio divides${extra.length ? `; ${extra.join(", ")}: plain figures over the same groups and time range` : ""}`,
    );
  }
  stepped.forEach((s, i) => said.push(`values: ${s.key} is ${others[i]!.computed ?? "computed with the same steps"}`));
  return {
    ...main,
    rows,
    measures: [...(base?.measures ?? [{ key: query.measure, format: main.format }]), ...stepped.map((s, i) => ({ key: s.key, format: others[i]!.format }))],
    approximate: main.approximate || base?.approximate || others.some((d) => d.approximate) || undefined,
    notes: notesOf([main, ...(base ? [base] : []), ...others], said),
  };
}

// A derived measure that is one other key: a per-level measure at this level.
const ALIAS = /^\s*[a-z][a-z0-9_]*\s*$/;

// A measure's where narrows the rows it counts, not the groups: a group with
// no rows for it at all (a per-level target's other levels) comes back empty.
// Such a group is dropped (unless another of its measures has a value). A zero count stays, and so does a ratio that
// could not be computed: those are answers, an empty group is not.
function withoutEmptyGroups(data: WidgetData, measure: string, pack: Pack): WidgetData {
  const m = pack.measures.find((x) => x.key === measure);
  if (!m || data.error) return data;
  const plain = !m.derived || ALIAS.test(m.derived);
  if (!plain) return data;
  // With several measures, a group is empty only when every one of them is.
  const rows = data.rows.filter((r) => r.value !== null || r.count === 0 || Object.values(r.values ?? {}).some((v) => v !== null));
  return rows.length === data.rows.length ? data : { ...data, rows, total: rows.reduce((n, r) => n + r.count, 0) };
}

// Share needs a measure that adds up over groups (or a distinct count, whose
// shares can sum past 1); Other needs one that adds up. The measure's nature
// decides, as it does for compute: a per-key measure is like a distinct count.
function wholeRefusal(query: Query, pack: Pack, hidden?: ReadonlySet<string>): ResolveError | null {
  if (query.kind !== "breakdown" || (!query.share && !query.other)) return null;
  const m = pack.measures.find((x) => x.key === query.measure);
  if (!m) return null;
  const asked = query.other ? "other" : "share";
  const fits = (x: PackMeasure) => {
    const nature = natureOf(pack, x.key);
    return nature === "adds" || (asked === "share" && nature === "distinct");
  };
  if (!fits(m)) {
    const near = pack.measures.filter((x) => x.entity === m.entity && fits(x)).map((x) => x.key).filter((k) => !hidden?.has(k));
    const what = m.format === "percent" ? "a percentage" : m.derived ? "arithmetic over other measures" : m.per ? "one value per key" : `agg: ${m.agg}`;
    return new ResolveError(
      "NOT_SUPPORTED",
      `"${query.measure}" is ${what}, which does not add up over groups, so it has no ${asked === "other" ? "Other row" : "share"}; that needs a count or a sum${asked === "share" ? " (or a distinct count)" : ""}`,
      query.measure,
      nearest(query.measure, near) ?? near[0],
    );
  }
  if (query.other && query.by) return new ResolveError("NOT_SUPPORTED", "An Other row is one row for the rest of the population, so it is not split by a second dimension", query.by, "share");
  if (query.other && query.measures?.length) return new ResolveError("NOT_SUPPORTED", "An Other row is computed for the primary measure only, so it does not go with further measures", query.measures[0], "share");
  return null;
}

// The whole population: the breakdown's measure, window and filters as one value.
const wholeOf = (query: Extract<Query, { kind: "breakdown" }>): Query => ({ kind: "value", measure: query.measure, compare: query.compare, time: query.time, filters: query.filters });

// The breakdown and its whole run side by side, on one clock so both read the
// same window, and at the breakdown's level.
async function withWhole(query: Extract<Query, { kind: "breakdown" }>, opts: RunOptions): Promise<WidgetData> {
  const refused = wholeRefusal(query, opts.pack, opts.ctx?.hidden);
  if (refused) return refusal(refused);
  const { share, other, ...groups } = query;
  const ctx = { ...opts.ctx, now: nowOf(opts.ctx) };
  const [data, whole] = await Promise.all([run(groups, { ...opts, ctx }), runOne(wholeOf(query), { ...opts, ctx })]);
  if (data.error) return data;
  if (whole.error) return whole;
  const all = whole.rows[0]?.value ?? null;
  const ratio = (v: number | null) => (v === null || !all ? null : v / all);
  const rows: DataRow[] = data.rows.map((r) => (share ? { ...r, share: ratio(r.value) } : r));
  if (other) {
    // The whole minus the groups shown, with float residue snapped to 0 so
    // groups that cover everything leave an Other of 0, not 1e-16.
    const rest = (of: number | null, f: (r: DataRow) => number | null | undefined) => {
      if (of === null) return null;
      const left = of - data.rows.reduce((n, r) => n + (f(r) ?? 0), 0);
      return Math.abs(left) <= 1e-9 * Math.abs(of) ? 0 : left;
    };
    const value = rest(all, (r) => r.value);
    const row: DataRow = { group: "(other)", value, count: rest(whole.total, (r) => r.count)!, other: true };
    if (whole.compare) row.compare = compared(value, rest(whole.compare.previous, (r) => r.compare?.previous));
    if (share) row.share = ratio(value);
    rows.push(row);
  }
  return { ...data, rows, total: rows.reduce((n, r) => n + r.count, 0), approximate: data.approximate || whole.approximate || undefined };
}

/** The query without its further measures, and one query per further measure. */
function splitMeasures(query: Query, pack?: Pack): { primary: Query; extras: { key: string; query: Query }[] } {
  if (!measured(query) || !query.measures?.length) return { primary: query, extras: [] };
  const { measures, ...primary } = query;
  // A further measure on an entity with no time (a target beside today's
  // deliveries) shows its whole value rather than refusing the window.
  const timeless = (key: string) => {
    const m = pack?.measures.find((x) => x.key === key);
    if (!m || !pack) return false;
    const entities = m.derived ? operands(expandedExpr(pack, m.key)).map((k) => pack.measures.find((x) => x.key === k)?.entity) : [m.entity];
    return entities.every((e) => e && !pack.entities[e]?.time);
  };
  return {
    primary: primary as Query,
    extras: measures.map((key) => {
      // Only the primary is compared: the others fill in its groups as they are now.
      const q = (query.kind === "breakdown" ? { ...primary, measure: key, limit: ACROSS_LIMIT, compare: undefined } : { ...primary, measure: key }) as Query;
      // Beside a split series (a computed query's base), one number per series.
      return { key, query: timeless(key) ? untimed(q, key, query.kind === "series" && !!query.by) : q };
    }),
  };
}

// Further measures follow the primary's groups: the primary decides which
// groups are shown and in what order, and each other measure fills in its
// column, from whichever entity it lives on.
async function runMeasures(query: MeasuredQuery, opts: RunOptions): Promise<WidgetData> {
  const { primary, extras } = splitMeasures(query, opts.pack);
  const [main, ...others] = await Promise.all([runOne(primary, opts), ...extras.map((e) => runOne(e.query, opts))]);
  if (main!.error) return main!;
  const failed = others.findIndex((o) => o.error);
  if (failed >= 0) return { ...others[failed]!, error: `${extras[failed]!.key}: ${others[failed]!.error}` };
  const lookups = others.map((o) => new Map(o.rows.map((r) => [keyOf(r), r.value])));
  // A computed ratio's base (baseRows is set) keys on both measures' groups: a group or
  // bucket where only the divisor has rows is in the answer, its numerator empty (0 for a count).
  const seen = new Set(main!.rows.map(keyOf));
  const missing = opts.baseRows
    ? others.flatMap((o, i) => (extras[i]!.query.kind === primary.kind ? o.rows : [])).filter((r) => !seen.has(keyOf(r)) && seen.add(keyOf(r)))
    : [];
  const primaryRows = [...main!.rows, ...missing.map((r): DataRow => ({ group: r.group, ...(r.series !== undefined ? { series: r.series } : {}), value: null, count: 0 }))];
  const rows = (query.kind === "series" && missing.length ? sortSeries(primaryRows) : primaryRows).map((r) => ({
    ...r,
    values: Object.fromEntries(
      extras.map((e, i) => {
        // A timeless measure beside a series is one number for every bucket; beside a value
        // it is that value's other column. Either way its one row is named after its own key.
        const flat = e.query.kind === "value" && query.kind !== "breakdown";
        const perSeries = e.query.kind === "breakdown" && query.kind === "series";
        const hit = flat ? (others[i]!.rows[0]?.value ?? null) : perSeries ? others[i]!.rows.find((o) => o.group === r.series)?.value : lookups[i]!.get(keyOf(r));
        return [e.key, hit !== undefined ? hit : emptyIs(opts.pack, e.key)];
      }),
    ),
  }));
  return {
    ...main!,
    rows,
    measures: [{ key: query.measure, format: main!.format }, ...extras.map((e, i) => ({ key: e.key, format: others[i]!.format }))],
    approximate: main!.approximate || others.some((o) => o.approximate) || undefined,
    truncated: main!.truncated || others.find((o) => o.truncated)?.truncated,
    notes: notesOf([main!, ...others]),
  };
}

async function runOne(query: Query, opts: RunOptions): Promise<WidgetData> {
  try {
    const across = acrossEntities(query, opts.pack);
    if (across) {
      const data = await Promise.all(
        across.sides.map(async (s) => {
          const d = await runOne(s.query, opts);
          return s.query.kind === "breakdown" ? withoutEmptyGroups(d, s.measure.key, opts.pack) : d;
        }),
      );
      const failed = data.find((d) => d.error);
      return failed ?? combine(query, across, data, opts.pack);
    }
    const bound = resolve(query, opts.pack, opts.ctx, opts.connector.capabilities);
    if (opts.baseRows) bound.base = { rows: opts.baseRows };
    const plan = await opts.connector.compile(bound, opts.pack);
    return await opts.connector.execute(plan, { timeoutMs: opts.timeoutMs, ...(opts.cache === false ? { cache: false as const } : {}) });
  } catch (e) {
    if (e instanceof ResolveError) return refusal(e);
    throw e;
  }
}

export type Explained = { text: string; root: string; entities: string[]; tenant: string | null; approximate: boolean };

// Several explained queries as one: the first one's root, every entity, the tenant if any.
const merged = (text: string, parts: Explained[]): Explained => ({
  text,
  root: parts[0]!.root,
  entities: [...new Set(parts.flatMap((p) => p.entities))],
  tenant: parts.find((p) => p.tenant)?.tenant ?? null,
  approximate: parts.some((p) => p.approximate),
});

/** What would run, without running it. Throws ResolveError for a refusal. */
export async function explain(query: Query, given: Omit<RunOptions, "timeoutMs">): Promise<Explained> {
  const opts = { ...given, pack: packAtLevel(given.pack, viewedLevel(query, given.pack)) };
  if (measured(query) && query.compute) {
    const refused = computeRefusal(query, opts.pack);
    if (refused) throw refused;
    if (query.measures?.length) {
      // Each part as it runs: the first measure with its steps, then the plain figures, then each further measure.
      const parts = computedParts(query);
      const plain = plainOf(parts);
      const said = await Promise.all([explain(parts.primary, opts), ...(plain ? [explain(plain, opts)] : []), ...parts.stepped.map((s) => explain(s.query, opts))]);
      const heads = [null, ...(plain ? [`-- the plain figures beside it: ${[query.measure, ...parts.plain!.keys].join(", ")}`] : []), ...parts.stepped.map((s) => `-- ${s.key}, with the same steps over time`)];
      return merged(said.map((e, i) => (heads[i] ? `${heads[i]}\n${e.text}` : e.text)).join("\n"), said);
    }
    const read = readWindow(query, timeWindowOf(query, opts.pack, opts.ctx), opts.pack.timeZone);
    const base = await explain(computeBase(query, read), { ...opts, baseRows: COMPUTE_ROWS });
    return { ...base, text: `-- computed after the source answers: ${describeComputed(query, opts.pack).text}\n-- the source answers the base: every group, at most ${COMPUTE_ROWS} numbers\n${base.text}` };
  }
  if (query.kind === "breakdown" && (query.share || query.other)) {
    const refused = wholeRefusal(query, opts.pack, opts.ctx?.hidden);
    if (refused) throw refused;
    const { share: _s, other: _o, ...groups } = query;
    const [main, whole] = await Promise.all([explain(groups, opts), explain(wholeOf(query), opts)]);
    return merged(`${main.text}\n-- the whole population, for share and other\n${whole.text}`, [main, whole]);
  }
  const { primary, extras } = splitMeasures(query, opts.pack);
  if (extras.length) {
    const parts = await Promise.all([explain(primary, opts), ...extras.map((e) => explain(e.query, opts))]);
    return merged(parts.map((p, i) => `-- ${i === 0 ? (primary as { measure: string }).measure : extras[i - 1]!.key}\n${p.text}`).join("\n"), parts);
  }
  const across = acrossEntities(query, opts.pack);
  if (across) {
    const parts = await Promise.all(across.sides.map((s) => explain(s.query, opts)));
    const notes = across.sides.flatMap((s) => [
      ...(s.unfiltered.length ? [`-- ${unnarrowed(s)}`] : []),
      ...(s.timeless ? [`-- "${s.measure.entity}" has no time: every period uses the same ${s.measure.key}`] : []),
    ]);
    return merged([`-- ${across.def.key} = ${formatExpr(across.expr)}, each measure computed on its own and combined per group`, ...notes, ...across.sides.map((s, i) => `-- ${s.measure.key}\n${parts[i]!.text}`)].join("\n"), parts);
  }

  const bound = resolve(query, opts.pack, opts.ctx, opts.connector.capabilities);
  if (opts.baseRows) bound.base = { rows: opts.baseRows };
  const plan = await opts.connector.compile(bound, opts.pack);
  return { text: plan.text, root: bound.root, entities: bound.entitiesUsed, tenant: bound.tenant, approximate: !!plan.approximate };
}

/** Resolution only: every refusal a query would get, with no backend call. */
export function check(query: Query, given: Pack, opts: { ctx?: Ctx; capabilities?: Capabilities } = {}) {
  const pack = packAtLevel(given, viewedLevel(query, given));
  if (measured(query) && query.compute) {
    const computing = computeRefusal(query, pack);
    if (computing) throw computing;
    if (query.measures?.length) {
      const parts = computedParts(query);
      const plain = plainOf(parts);
      for (const q of [parts.primary, ...(plain ? [plain] : []), ...parts.stepped.map((s) => s.query)]) check(q, pack, opts);
      return;
    }
    return check(computeBase(query), pack, opts);
  }
  const refused = wholeRefusal(query, pack, opts.ctx?.hidden);
  if (refused) throw refused;
  const { primary, extras } = splitMeasures(query, pack);
  if (extras.length) {
    for (const q of [primary, ...extras.map((e) => e.query)]) check(q, pack, opts);
    return;
  }
  const across = acrossEntities(query, pack);
  for (const q of across ? across.sides.map((s) => s.query) : [query]) resolve(q, pack, opts.ctx, opts.capabilities ?? SQL_CAPABILITIES);
}

/**
 * Checks every query an add/update op would put on the board, so a widget the
 * pack cannot answer is refused at edit time rather than rendering an error
 * later. Vocabulary is checked by core's applyOps; this catches what only
 * resolution knows: join paths, fan-out, tenancy, time, what the source can do.
 */
export function checkOps(
  ops: BoardOp[],
  pack: Pack,
  opts: { ctx?: Ctx; capabilities?: Capabilities } = {},
): { ok: true } | { ok: false; opIndex: number; error: string; hint?: string } {
  for (const [opIndex, op] of ops.entries()) {
    if (op.op !== "add_widget" && op.op !== "update_widget") continue;
    if (op.widget.kind === "text") continue;
    if (op.widget.kind === "chart" && op.widget.chart === "heatmap" && opts.capabilities?.heatmap === false)
      return { ok: false, opIndex, error: "Heatmaps are turned off on this deployment, so none was made. Offer a bar chart or a table instead" };
    if (op.widget.kind === "chart" && op.widget.chart === "heatmap" && op.widget.query.kind === "series" && opts.capabilities?.timeHeatmap === false)
      return {
        ok: false,
        opIndex,
        error: "This dashboard's heatmap cannot keep a time axis in order once it is bucketed by day, week or month. Make it a breakdown instead: columns a day or date label dimension, if the pack has one, split by the rows",
      };
    const unsaved = op.widget.query.kind !== "rows" && op.widget.query.kind !== "points" && op.widget.query.compute ? opts.capabilities?.savedCompute?.(op.widget, pack) : null;
    if (unsaved) return { ok: false, opIndex, error: unsaved };
    try {
      check(op.widget.query, pack, opts);
    } catch (e) {
      if (e instanceof ResolveError) return { ok: false, opIndex, error: e.message, hint: e.nearest };
      throw e;
    }
  }
  return { ok: true };
}

/**
 * One pass over a board, resolving each widget. Identical queries run once:
 * three widgets drawing the same breakdown differently should cost one scan.
 */
export async function resolveBoard(config: BoardConfig, opts: RunOptions, selections: Record<string, string> = {}): Promise<Record<string, WidgetData>> {
  const byKey = new Map<string, Promise<WidgetData>>();
  const data: Record<string, WidgetData> = {};
  await Promise.all(
    Object.entries(config.widgets).map(async ([id, widget]) => {
      const query = drilledQuery(config, id, widget, selections, opts.pack, { ctx: opts.ctx, capabilities: opts.connector.capabilities });
      if (!query) return;
      const key = JSON.stringify(query);
      if (!byKey.has(key)) byKey.set(key, run(query, opts));
      try {
        data[id] = await byKey.get(key)!;
      } catch (error) {
        // One widget that cannot load must not take the board down with it.
        const notice = error instanceof ResolveError ? error.notice : undefined;
        data[id] = { rows: [], total: 0, format: "number", error: String(error instanceof Error ? error.message : error).slice(0, 200), ...(notice ? { notice } : {}) };
      }
    }),
  );
  return data;
}

export type WidgetPage = WidgetData & { page: number; pageSize: number; offset: number; hasNext: boolean };

/**
 * One page of a table widget's rows query, with the board's selections
 * applied as resolveBoard applies them. A page is never larger than the
 * widget's own limit, so page 0 is the rows the board already shows; one
 * more row is read to tell whether a next page exists.
 */
export async function widgetPage(config: BoardConfig, id: string, page: number, opts: RunOptions, selections: Record<string, string> = {}): Promise<WidgetPage> {
  const widget = config.widgets[id];
  if (!widget) throw new ResolveError("NOT_SUPPORTED", `There is no widget "${id}" on this board`, id);
  if (widget.kind !== "table" || widget.query.kind !== "rows") throw new ResolveError("NOT_SUPPORTED", "Only a table of rows pages through its source", id);
  const query = drilledQuery(config, id, widget, selections, opts.pack, { ctx: opts.ctx, capabilities: opts.connector.capabilities });
  if (!query || query.kind !== "rows") throw new ResolveError("NOT_SUPPORTED", "Only a table of rows pages through its source", id);
  const pageSize = Math.min(widget.pageSize, query.limit);
  const n = Math.max(0, Math.floor(page) || 0);
  const offset = n * pageSize;
  if (offset > MAX_OFFSET) throw new ResolveError("NOT_SUPPORTED", `Pages go as deep as row ${MAX_OFFSET}; narrow the table with a filter or a shorter time to see further`, id);
  const data = await run({ ...query, limit: pageSize + 1, offset }, opts);
  const records = data.records ?? [];
  return { ...data, records: records.slice(0, pageSize), total: Math.min(records.length, pageSize), page: n, pageSize, offset, hasNext: records.length > pageSize };
}

/** The query a widget runs under the board's selections, as resolveBoard runs it. Throws ResolveError for a widget with none. */
export function widgetQuery(config: BoardConfig, id: string, opts: Pick<RunOptions, "pack" | "connector" | "ctx">, selections: Record<string, string> = {}): Query {
  const widget = config.widgets[id];
  if (!widget) throw new ResolveError("NOT_SUPPORTED", `There is no widget "${id}" on this board`, id);
  const query = drilledQuery(config, id, widget, selections, opts.pack, { ctx: opts.ctx, capabilities: opts.connector.capabilities });
  if (!query) throw new ResolveError("NOT_SUPPORTED", "A text widget has no data", id);
  return query;
}

/** How far an export reads: rows per statement, and rows in all. */
export type ExportLimits = { pageRows: number; maxRows: number };
/** How an export ended: the rows it read, and whether more were left at maxRows. */
export type ExportEnd = { rows: number; capped: boolean };

/**
 * Every answer a query has, for a download, a page at a time so that no more than one page is held.
 * A table of rows is read past its own limit and past the source's row cap: one statement per page
 * of pageRows (plus one row, to tell whether there is more), ordered so pages line up, until the
 * rows run out or maxRows is reached. Any other query is one answer, as its widget draws it.
 *
 * Each page is its own statement under the source's timeout and row cap, and none is kept in the
 * source's cache. "Now" is fixed once, so a relative window ("the last 30 days") is the same window
 * on every page. A refusal or a source error throws, on the first page or a later one.
 */
export async function* exportPages(query: Query, given: RunOptions, limits: ExportLimits): AsyncGenerator<WidgetData, ExportEnd> {
  const opts: RunOptions = { ...given, ctx: { ...given.ctx, now: nowOf(given.ctx) }, cache: false };
  // run() answers a refusal as data; here it stops the export.
  const fail = (data: WidgetData) => new ResolveError("NOT_SUPPORTED", data.error ?? "the source did not answer", undefined, data.hint);
  if (query.kind !== "rows") {
    const data = await run(query, opts);
    if (data.error) throw fail(data);
    yield data;
    return { rows: data.records?.length ?? data.rows.length, capped: false };
  }
  const pageRows = Math.max(1, Math.floor(limits.pageRows));
  const maxRows = Math.max(1, Math.floor(limits.maxRows));
  let read = 0;
  while (true) {
    const want = Math.min(pageRows, maxRows - read);
    // offset is set even on the first page: a paged statement is ordered (by the table's order, then every column).
    const data = await run({ ...query, limit: want + 1, offset: read } as Query, opts);
    if (data.error) throw fail(data);
    const records = data.records ?? [];
    const page = records.length > want ? records.slice(0, want) : records;
    if (page.length) yield { ...data, records: page, total: page.length };
    read += page.length;
    if (records.length <= want) return { rows: read, capped: false };
    if (read >= maxRows) return { rows: read, capped: true };
  }
}

/**
 * The query behind a dimension's values: its groups by a count, largest first, optionally those containing q (any
 * case). At most 500, the most groups a breakdown may ask for.
 */
export function valuesQuery(dimension: string, pack: Pack, limit = 50, q = "", hidden?: ReadonlySet<string>): Query | null {
  const dim = pack.dimensions.find((d) => d.key === dimension);
  // A count the caller may use: a hidden one would refuse a dimension they may see.
  const counts = pack.measures.filter((m) => m.agg === "count" && !m.per && !hidden?.has(m.key));
  const measure =
    counts.find((m) => !m.field && !m.where && !m.filter && m.entity === dim?.entity) ??
    counts.find((m) => m.entity === dim?.entity) ??
    counts[0];
  if (!measure) return null;
  return { kind: "breakdown", dimension, measure: measure.key, limit: Math.min(500, limit), sort: "desc", ...(q ? { filters: [{ dimension, op: "contains" as const, value: q }] } : {}) };
}

/** Distinct values of a dimension, for filter controls. */
export async function dimensionValues(dimension: string, opts: RunOptions, limit = 50) {
  const query = valuesQuery(dimension, opts.pack, limit, "", opts.ctx?.hidden);
  if (!query) return [];
  const data = await run(query, opts);
  return data.rows.map((r) => ({ value: r.group, count: r.count }));
}
