// Checks on a built pack that are said as warnings (pack-checks.ts): a scope that keeps no rows, datasets changed in
// Superset after the pack was built, and new numeric columns that became dimensions. A fake source counts made-up rows.
import type { Connector } from "@lenspack/engine";
import { describe, expect, it } from "vitest";

import { type SupersetDataset, packFromDatasets } from "../src/catalogue";
import { datasetDrift, driftWarnings, newNumericDimensions, scopeRowsWarnings, shapesOf } from "../src/pack-checks";

const visits = (extra: SupersetDataset["columns"] = [], changed = "2026-01-01T00:00:00"): SupersetDataset => ({
  id: 21,
  table_name: "visits",
  main_dttm_col: "visited_at",
  changed_on: changed,
  columns: [
    { column_name: "visited_at", is_dttm: true, type: "TIMESTAMP" },
    { column_name: "season", groupby: true, type: "VARCHAR" },
    { column_name: "area", groupby: true, type: "VARCHAR" },
    ...extra,
  ],
  metrics: [{ metric_name: "count", expression: "COUNT(*)" }],
});
const stock = (): SupersetDataset => ({
  id: 22,
  table_name: "stock",
  columns: [
    { column_name: "season", groupby: true, type: "VARCHAR" },
    { column_name: "shelf", groupby: true, type: "VARCHAR" },
  ],
  metrics: [{ metric_name: "count", expression: "COUNT(*)" }],
});

type Row = Record<string, string>;
/** A source over made-up rows: counts the rows each query's filters keep, and says which filters it was sent. */
const fakeSource = (rows: Record<string, Row[]>, o: { fail?: string } = {}) => {
  const asked: { entity: string; filters: string[] }[] = [];
  const connector: Connector = {
    kind: "fake",
    capabilities: { joins: false, exactDistinct: true, exactPercentiles: true, points: false },
    compile: (bound) => ({ text: "", native: bound, bound }),
    async execute(plan) {
      if (o.fail) throw new Error(o.fail);
      const b = plan.bound;
      asked.push({ entity: b.root, filters: b.filters.map((f) => `${f.dimension.def.key} ${f.op} ${JSON.stringify(f.value)}`) });
      const kept = (rows[b.root] ?? []).filter((r) => b.filters.every((f) => (f.op === "in" ? (f.value as string[]).includes(r[f.dimension.def.key]!) : f.op === "eq" ? r[f.dimension.def.key] === f.value : true)));
      return { rows: [{ group: "", value: kept.length, count: kept.length }], total: kept.length, format: "number" };
    },
  };
  return { connector, asked };
};

const built = (datasets: SupersetDataset[], overlay = {}) => packFromDatasets(datasets, { pack: "test", ...overlay });
const nameOf = (b: ReturnType<typeof built>) => (e: string) => `Superset dataset "${b.binding.datasets.get(e)!.table}" (${b.binding.datasets.get(e)!.id})`;

describe("a scope that keeps no rows", () => {
  const rows = {
    visits: [
      { season: "2025-autumn", area: "North" },
      { season: "2025-autumn", area: "South" },
      { season: "2026-spring", area: "North" },
    ],
    stock: [{ season: "2025-autumn", shelf: "A" }],
  };

  it("names the dataset and the clause, with the rows it keeps of all", async () => {
    const b = built([visits(), stock()]);
    const { connector, asked } = fakeSource(rows);
    const found = await scopeRowsWarnings({ pack: b.pack, scope: [{ dimension: "season", op: "eq", value: "2026-autumn" }], connector, nameOf: nameOf(b) });
    expect(found).toEqual([
      'scope[0] (season eq "2026-autumn") keeps 0 of 3 rows of Superset dataset "visits" (21), so every answer on it is 0. Check the scope\'s value against what the data holds',
      'scope[0] (season eq "2026-autumn") keeps 0 of 1 row of Superset dataset "stock" (22), so every answer on it is 0. Check the scope\'s value against what the data holds',
    ]);
    // Counts only: one without the scope, one with it, per dataset.
    expect(asked).toEqual([
      { entity: "visits", filters: [] },
      { entity: "visits", filters: ['season eq "2026-autumn"'] },
      { entity: "stock", filters: [] },
      { entity: "stock", filters: ['season eq "2026-autumn"'] },
    ]);
  });

  it("says nothing when the scope keeps rows, or the dataset has none", async () => {
    const b = built([visits(), stock()]);
    expect(await scopeRowsWarnings({ pack: b.pack, scope: [{ dimension: "season", op: "eq", value: "2025-autumn" }], connector: fakeSource(rows).connector, nameOf: nameOf(b) })).toEqual([]);
    expect(await scopeRowsWarnings({ pack: b.pack, scope: [{ dimension: "season", op: "eq", value: "2027" }], connector: fakeSource({}).connector, nameOf: nameOf(b) })).toEqual([]);
    expect(await scopeRowsWarnings({ pack: b.pack, scope: [], connector: fakeSource(rows).connector, nameOf: nameOf(b) })).toEqual([]);
  });

  it("finds the one clause that keeps nothing, or says the clauses keep nothing together", async () => {
    const b = built([visits()]);
    const words = (w: string) => `the deploy config's ${w}`;
    const one = await scopeRowsWarnings({ pack: b.pack, scope: [{ dimension: "area", op: "eq", value: "North" }, { dimension: "season", op: "eq", value: "2026-autumn" }], connector: fakeSource(rows).connector, nameOf: nameOf(b), scopeWords: words });
    expect(one).toEqual([expect.stringMatching(/^the deploy config's scope\[1\] \(season eq "2026-autumn"\) keeps 0 of 3 rows of Superset dataset "visits" \(21\)/)]);
    const together = await scopeRowsWarnings({ pack: b.pack, scope: [{ dimension: "area", op: "eq", value: "South" }, { dimension: "season", op: "eq", value: "2026-spring" }], connector: fakeSource(rows).connector, nameOf: nameOf(b), scopeWords: words });
    expect(together).toEqual([expect.stringMatching(/^the scope's clauses together \(scope\[0\] area eq "South"; scope\[1\] season eq "2026-spring"\) keep 0 of 3 rows of Superset dataset "visits" \(21\)/)]);
  });

  it("checks a clause only on the dataset it names, and only where the dimension is", async () => {
    const b = built([visits(), stock()]);
    const { connector, asked } = fakeSource(rows);
    await scopeRowsWarnings({ pack: b.pack, scope: [{ dimension: "area", op: "eq", value: "East" }, { entity: "stock", dimension: "season", op: "eq", value: "2025-autumn" }], connector, nameOf: nameOf(b) });
    expect(asked.map((a) => a.entity)).toEqual(["visits", "visits", "stock", "stock"]);
    expect(asked[3]!.filters).toEqual(['season eq "2025-autumn"']);
  });

  it("says when it can't check, and never throws: a failing source, too many counts", async () => {
    const b = built([visits(), stock()]);
    const failed = await scopeRowsWarnings({ pack: b.pack, scope: [{ dimension: "season", op: "eq", value: "x" }], connector: fakeSource(rows, { fail: "Superset answered 500" }).connector, nameOf: nameOf(b) });
    expect(failed).toEqual([
      'could not check whether the scope keeps rows of Superset dataset "visits" (21): Superset answered 500',
      'could not check whether the scope keeps rows of Superset dataset "stock" (22): Superset answered 500',
    ]);
    const capped = await scopeRowsWarnings({ pack: b.pack, scope: [{ dimension: "season", op: "eq", value: "x" }], connector: fakeSource(rows).connector, nameOf: nameOf(b), maxQueries: 2 });
    expect(capped[1]).toBe('could not check whether the scope keeps rows of Superset dataset "stock" (22): the check stops at 2 counts');
  });
});

describe("datasets changed in Superset after the pack was built", () => {
  it("lists new and removed columns, columns made groupable and saved metrics, against the columns the pack read", () => {
    const was = shapesOf([visits([{ column_name: "old_code", groupby: true, type: "VARCHAR" }, { column_name: "weight", groupby: false, type: "DOUBLE" }])]);
    const now = visits([{ column_name: "weight", groupby: true, type: "DOUBLE" }, { column_name: "zone", groupby: true, type: "VARCHAR" }], "2026-02-01T08:00:00");
    now.metrics.push({ metric_name: "total_weight", expression: "SUM(weight)" });
    const drift = datasetDrift(was, [now, stock()]);
    expect(drift).toEqual([{ id: 21, table: "visits", changedOn: "2026-02-01T08:00:00", added: ["zone"], removed: ["old_code"], nowGroupable: ["weight"], metricsAdded: ["total_weight"], metricsRemoved: [] }]);
    expect(driftWarnings(drift)).toEqual([
      'Superset dataset "visits" (21) changed after the pack was built (changed 2026-02-01T08:00:00): new column "zone"; removed column "old_code"; now groupable "weight"; new saved metric "total_weight". The running pack doesn\'t use the change until it is reloaded (Reload on the Pack tab, or POST …/settings/pack/reload)',
    ]);
  });

  it("says a later save with no column change, and nothing when Superset's dataset is as the pack read it", () => {
    const was = shapesOf([visits()]);
    expect(datasetDrift(was, [visits()])).toEqual([]);
    expect(datasetDrift(was, [visits([], "2025-12-01T00:00:00")])).toEqual([]);
    expect(driftWarnings(datasetDrift(was, [visits([], "2026-03-01T00:00:00")]))[0]).toMatch(/changed after the pack was built \(changed 2026-03-01T00:00:00\): no columns or saved metrics added or removed\./);
  });
});

describe("new numeric columns that became dimensions", () => {
  it("names each numeric column new since the last build that Superset marks groupable, not text ones or those in notDimensions", () => {
    const was = shapesOf([visits()]);
    const now = visits([
      { column_name: "zone", groupby: true, type: "VARCHAR" },
      { column_name: "paid_amount", groupby: true, type: "NUMERIC(12,2)" },
      { column_name: "units", groupby: true, type: "BIGINT" },
      { column_name: "hidden_total", groupby: false, type: "BIGINT" },
    ]);
    expect(newNumericDimensions(was, [now], built([now]))).toEqual([
      'Superset dataset "visits" (21): numeric column "paid_amount" became a dimension because Superset marks it groupable; add it to notDimensions if it is an amount',
      'Superset dataset "visits" (21): numeric column "units" became a dimension because Superset marks it groupable; add it to notDimensions if it is an amount',
    ]);
    expect(newNumericDimensions(was, [now], built([now], { notDimensions: ["paid_amount", "units"] }))).toEqual([]);
    // Already a dimension in the pack before: not new.
    expect(newNumericDimensions(shapesOf([now]), [now], built([now]))).toEqual([]);
  });
});
