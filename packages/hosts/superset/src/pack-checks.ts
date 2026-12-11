// Checks on a built pack that need more than the pack itself, said as warnings, never refusals
// (docs/hosts/superset/pack-runtime.md#warnings-about-the-data):
//
// - a scope clause that keeps no rows of a dataset that has rows, so every answer on it is an honest 0. Found with
//   row counts sent through the same guarded connector as any question (the deployment's query limits, timeout and
//   places), with and without the scope. Only the counts are read, never a row.
// - Superset's datasets changing under a running pack: columns added or removed, columns made groupable, saved metrics
//   added or removed, all said against the columns the pack was built from.
// - a numeric column that is new since the last build and became a dimension because Superset marks it groupable:
//   usually an amount, which belongs in notDimensions.

import type { ScopeClause } from "@lenspack/core";
import { type Connector, run } from "@lenspack/engine";
import type { Pack } from "@lenspack/pack";

import type { Binding, SupersetDataset } from "./catalogue";

/** One scope clause in a line: `campaign eq "2026-spring"`, with its dataset when it names one. */
export const clauseText = (c: ScopeClause) => `${c.entity ? `${c.entity}.` : ""}${c.dimension} ${c.op} ${JSON.stringify(c.value)}`;

const rows = (n: number) => `${n.toLocaleString("en-US")} row${n === 1 ? "" : "s"}`;

/** The entity's plain row count: a count with no column, condition or formula (every entity has one). */
const rowCount = (pack: Pack, entity: string) => pack.measures.find((m) => m.entity === entity && m.agg === "count" && !m.field && !m.sql && !m.filter && !m.where?.length && !m.derived && !m.levels)?.key;

/** Whether a scope clause narrows this entity's rows: it names no dataset or this one, and the entity has its dimension. */
const narrows = (pack: Pack, c: ScopeClause, entity: string) => {
  if (c.entity && c.entity !== entity) return false;
  const d = pack.dimensions.find((x) => x.key === c.dimension);
  return !!d && (d.entity === entity || !!d.also?.[entity]);
};

export type ScopeRowsOptions = {
  pack: Pack;
  /** The scope in force, in its order (packScope's clauses): a warning names a clause by its place, scope[i]. */
  scope: ScopeClause[];
  /** The guarded connector a question goes through, for this pack's datasets. */
  connector: Connector;
  /** How a dataset is named in a warning: `Superset dataset "orders" (11)`. */
  nameOf: (entity: string) => string;
  /** How a warning that names one clause (it starts `scope[i]`) reads: which clauses are whose. */
  scopeWords?: (warning: string) => string;
  /** At most this many counts in all (default 24): a check that would need more says what it left out. */
  maxQueries?: number;
  /** Each count is waited for at most this long (default 15 s), and the whole check at most `deadlineMs` (60 s). */
  timeoutMs?: number;
  deadlineMs?: number;
};

/**
 * For each dataset the scope narrows: its rows without the scope and under it. A dataset that has rows but keeps none
 * under the scope is a warning naming the clause that keeps none ("scope keeps 0 of N rows"), or the clauses together
 * when each alone keeps some. A count that can't be made (refused by the query limits, Superset failing, too slow) is
 * a warning that the check could not run for that dataset. Never throws, and never reads anything but counts.
 */
export async function scopeRowsWarnings(o: ScopeRowsOptions): Promise<string[]> {
  if (!o.scope.length) return [];
  const words = o.scopeWords ?? ((w: string) => w);
  const max = o.maxQueries ?? 24;
  const timeoutMs = o.timeoutMs ?? 15_000;
  const deadline = Date.now() + (o.deadlineMs ?? 60_000);
  let sent = 0;
  const out: string[] = [];
  const counted = async (entity: string, measure: string, scope: ScopeClause[]): Promise<number> => {
    if (sent >= max) throw new Error(`the check stops at ${max} counts`);
    if (Date.now() > deadline) throw new Error("the check ran out of time");
    sent++;
    const left = Math.max(1000, Math.min(timeoutMs, deadline - Date.now()));
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer in ${Math.round(left / 1000)} s`)), left);
      timer.unref?.();
    });
    try {
      const data = await Promise.race([run({ kind: "value", measure }, { pack: o.pack, connector: o.connector, ctx: scope.length ? { scope } : {}, timeoutMs: left, cache: false }), late]);
      if (data.error) throw new Error(data.error);
      const v = data.rows[0]?.value;
      return typeof v === "number" && Number.isFinite(v) ? v : 0;
    } finally {
      clearTimeout(timer);
    }
  };
  for (const entity of Object.keys(o.pack.entities)) {
    const mine = o.scope.map((c, i) => ({ c, i })).filter(({ c }) => narrows(o.pack, c, entity));
    if (!mine.length) continue;
    const name = o.nameOf(entity);
    const measure = rowCount(o.pack, entity);
    if (!measure) {
      out.push(`could not check whether the scope keeps rows of ${name}: it has no plain row count`);
      continue;
    }
    try {
      const all = await counted(entity, measure, []);
      if (all === 0) continue;
      const kept = await counted(entity, measure, mine.map((x) => x.c));
      if (kept > 0) continue;
      const empty: typeof mine = [];
      if (mine.length === 1) empty.push(mine[0]!);
      else for (const x of mine) if ((await counted(entity, measure, [x.c])) === 0) empty.push(x);
      const end = `so every answer on it is 0. Check the scope's value against what the data holds`;
      if (empty.length) for (const { c, i } of empty) out.push(words(`scope[${i}] (${clauseText(c)}) keeps 0 of ${rows(all)} of ${name}, ${end}`));
      else out.push(`the scope's clauses together (${mine.map(({ c, i }) => `scope[${i}] ${clauseText(c)}`).join("; ")}) keep 0 of ${rows(all)} of ${name}, ${end}`);
    } catch (e) {
      out.push(`could not check whether the scope keeps rows of ${name}: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`);
    }
  }
  return out;
}

/** A dataset's columns and saved metrics as a pack was built from them: what drift is said against. */
export type DatasetShape = { id: number; table: string; changedOn: string | null; columns: { name: string; type: string | null; groupby: boolean }[]; metrics: string[] };

export function shapesOf(datasets: SupersetDataset[]): DatasetShape[] {
  return datasets.map((d) => ({
    id: d.id,
    table: d.table_name,
    changedOn: typeof d.changed_on === "string" ? d.changed_on : null,
    columns: d.columns.map((c) => ({ name: c.column_name, type: c.type ?? null, groupby: c.groupby !== false && !c.is_dttm })),
    metrics: d.metrics.map((m) => m.metric_name),
  }));
}

/** How one dataset differs in Superset now from the pack in force. */
export type DatasetDrift = { id: number; table: string; changedOn: string | null; added: string[]; removed: string[]; nowGroupable: string[]; metricsAdded: string[]; metricsRemoved: string[] };

const later = (a: string | null, b: string | null) => {
  if (!a || a === b) return false;
  if (!b) return true;
  const x = Date.parse(a);
  const y = Date.parse(b);
  return Number.isFinite(x) && Number.isFinite(y) ? x > y : true;
};

/**
 * The datasets that changed in Superset since the pack was built from `was`: Superset's changed_on is later than the
 * one the pack read, or the columns or saved metrics differ. A dataset no longer in `now` is not drift (the boundary
 * decides which are read).
 */
export function datasetDrift(was: DatasetShape[], now: SupersetDataset[]): DatasetDrift[] {
  const out: DatasetDrift[] = [];
  for (const d of shapesOf(now)) {
    const before = was.find((x) => x.id === d.id);
    if (!before) continue;
    const names = new Set(before.columns.map((c) => c.name));
    const nowNames = new Set(d.columns.map((c) => c.name));
    const added = d.columns.filter((c) => !names.has(c.name)).map((c) => c.name);
    const removed = before.columns.filter((c) => !nowNames.has(c.name)).map((c) => c.name);
    const nowGroupable = d.columns.filter((c) => c.groupby && before.columns.some((b) => b.name === c.name && !b.groupby)).map((c) => c.name);
    const metricsAdded = d.metrics.filter((m) => !before.metrics.includes(m));
    const metricsRemoved = before.metrics.filter((m) => !d.metrics.includes(m));
    if (later(d.changedOn, before.changedOn) || added.length || removed.length || nowGroupable.length || metricsAdded.length || metricsRemoved.length) out.push({ id: d.id, table: d.table, changedOn: d.changedOn, added, removed, nowGroupable, metricsAdded, metricsRemoved });
  }
  return out;
}

const names = (xs: string[]) => xs.map((x) => `"${x}"`).join(", ");

/** What changed in one dataset, in a few words: `new columns "a", "b"; removed column "c"`, or that nothing the pack reads did. */
export function driftWords(d: DatasetDrift): string {
  const parts = [
    d.added.length ? `new column${d.added.length === 1 ? "" : "s"} ${names(d.added)}` : "",
    d.removed.length ? `removed column${d.removed.length === 1 ? "" : "s"} ${names(d.removed)}` : "",
    d.nowGroupable.length ? `now groupable ${names(d.nowGroupable)}` : "",
    d.metricsAdded.length ? `new saved metric${d.metricsAdded.length === 1 ? "" : "s"} ${names(d.metricsAdded)}` : "",
    d.metricsRemoved.length ? `removed saved metric${d.metricsRemoved.length === 1 ? "" : "s"} ${names(d.metricsRemoved)}` : "",
  ].filter(Boolean);
  return parts.length ? parts.join("; ") : "no columns or saved metrics added or removed";
}

/** The drift as warnings, one per dataset, each saying how to take it in. */
export function driftWarnings(drift: DatasetDrift[]): string[] {
  return drift.map((d) => `Superset dataset "${d.table}" (${d.id}) changed after the pack was built${d.changedOn ? ` (changed ${d.changedOn})` : ""}: ${driftWords(d)}. The running pack doesn't use the change until it is reloaded (Reload on the Pack tab, or POST …/settings/pack/reload)`);
}

/**
 * Numeric columns new since `was` (added, or made groupable) that the built pack made dimensions, because Superset
 * marks them groupable: usually amounts, which belong in notDimensions. One warning each.
 */
export function newNumericDimensions(was: DatasetShape[], now: SupersetDataset[], built: { pack: Pack; binding: Binding }): string[] {
  const out: string[] = [];
  for (const d of now) {
    const before = was.find((x) => x.id === d.id);
    const entity = built.binding.entityOf.get(d.id);
    if (!before || !entity) continue;
    for (const c of d.columns) {
      const old = before.columns.find((b) => b.name === c.column_name);
      if (old?.groupby) continue;
      const key = built.binding.dimensionOf.get(entity)?.get(c.column_name);
      const dim = key ? built.pack.dimensions.find((x) => x.key === key) : undefined;
      if (dim?.type === "number") out.push(`Superset dataset "${d.table_name}" (${d.id}): numeric column "${c.column_name}" became a dimension because Superset marks it groupable; add it to notDimensions if it is an amount`);
    }
  }
  return out;
}
