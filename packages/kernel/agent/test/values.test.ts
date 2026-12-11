import { memoryStore } from "@lenspack/core";
import type { Ctx } from "@lenspack/engine";
import { parsePack } from "@lenspack/pack";
import { sqlConnector } from "@lenspack/sql";
import { openDuckdb } from "@lenspack/sql/duckdb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { type Tool, boardTools } from "../src/tools";

// Made-up places. Visits in the north and the south; a second table holds more names than a loose lookup ranks.
const pack = parsePack({
  pack: "visits",
  version: 1,
  entities: {
    visits: { source: "visits", grain: "one row per visit" },
    sites: { source: "sites", grain: "one row per site" },
  },
  dimensions: [
    { key: "place", entity: "visits", sql: "place" },
    { key: "area", entity: "visits", sql: "area" },
    { key: "site", entity: "sites", sql: "name" },
  ],
  measures: [
    { key: "visits", entity: "visits", agg: "count" },
    { key: "sites", entity: "sites", agg: "count" },
  ],
});

const VISITS: [string, string, number][] = [
  ["north", "Clinique Sainte-Marie", 5],
  ["north", "Poste de Santé Kabakoro", 4],
  ["north", "Centre Médical Lagunaville", 3],
  ["north", "Centre Médical Bellevue", 2],
  ["south", "Centre Médical Cocoplage", 6],
];

let db: Awaited<ReturnType<typeof openDuckdb>>;
const toolsFor = (ctx: Ctx = {}) => {
  const store = memoryStore();
  const t = Object.fromEntries(boardTools({ pack, connector: sqlConnector(db.executor), store, boardId: "b", ctx }).map((x) => [x.name, x])) as Record<string, Tool>;
  return (name: string, args: Record<string, unknown>) => t[name]!.execute(t[name]!.inputSchema.parse(args) as never) as Promise<Record<string, any>>;
};

beforeAll(async () => {
  db = await openDuckdb();
  let id = 0;
  const rows = VISITS.flatMap(([area, place, n]) => Array.from({ length: n }, () => `(${++id}, '${area}', '${place}')`));
  for (const stmt of [
    `CREATE TABLE visits (id INTEGER, area VARCHAR, place VARCHAR)`,
    `INSERT INTO visits VALUES ${rows.join(", ")}`,
    // 600 common names, two rows each, and one rare one past the 500 most common.
    `CREATE TABLE sites (id INTEGER, name VARCHAR)`,
    `INSERT INTO sites SELECT range, 'Lieu ' || (range % 600) FROM range(0, 1200)`,
    `INSERT INTO sites VALUES (5000, 'Poste de Santé Kabakoro')`,
  ])
    await db.writer.exec(stmt);
});
afterAll(async () => db.close());

describe("list_values finds a value from how it was written or said", () => {
  it("lists values containing the text, ignoring accents, case and punctuation", async () => {
    const call = toolsFor();
    expect(await call("list_values", { dimension: "place", q: "sainte marie" })).toMatchObject({ ok: true, values: [{ value: "Clinique Sainte-Marie", count: 5 }] });
    const centres = await call("list_values", { dimension: "place", q: "CENTRE MEDICAL" });
    expect(centres.values.map((v: { value: string }) => v.value)).toEqual(["Centre Médical Cocoplage", "Centre Médical Lagunaville", "Centre Médical Bellevue"]);
    expect(centres).not.toHaveProperty("closeMatches");
  });

  it("offers close matches, marked as such, for a misspelt or misheard name", async () => {
    const call = toolsFor();
    const heard = await call("list_values", { dimension: "place", q: "Cabacorro" });
    expect(heard).toMatchObject({ ok: true, values: [], closeMatches: [{ value: "Poste de Santé Kabakoro", count: 4 }] });
    expect(heard.note).toMatch(/not an exact match|none is an exact match/);
    expect(heard.note).toContain("Did you mean");
    expect((await call("list_values", { dimension: "place", q: "Sinte Mari" })).closeMatches).toEqual([{ value: "Clinique Sainte-Marie", count: 5 }]);
    expect((await call("list_values", { dimension: "place", q: "centre medical lagounavil" })).closeMatches).toEqual([{ value: "Centre Médical Lagunaville", count: 3 }]);
  });

  it("says when nothing is close", async () => {
    const none = await toolsFor()("list_values", { dimension: "place", q: "Zanzibarville" });
    expect(none).toMatchObject({ ok: true, values: [] });
    expect(none).not.toHaveProperty("closeMatches");
    expect(none.note).toContain("No value of place");
  });

  it("only ever matches over the values the caller may list", async () => {
    // The whole data has the south's place; a caller scoped to the north never hears of it, even as a close match.
    expect((await toolsFor()("list_values", { dimension: "place", q: "Kokoplaj" })).closeMatches).toEqual([{ value: "Centre Médical Cocoplage", count: 6 }]);
    const north = toolsFor({ scope: [{ dimension: "area", op: "eq", value: "north" }] });
    const scoped = await north("list_values", { dimension: "place", q: "Kokoplaj" });
    expect(scoped).toMatchObject({ ok: true, values: [] });
    expect(JSON.stringify(scoped)).not.toContain("Cocoplage");
    // A dimension kept from the caller is refused before any lookup.
    expect(await toolsFor({ hidden: new Set(["place"]) })("list_values", { dimension: "place", q: "Cabacorro" })).toMatchObject({ ok: false });
  });

  it("finds a rare value past the most common ones by a word of the name", async () => {
    const found = await toolsFor()("list_values", { dimension: "site", q: "Kabakoro Poste" });
    expect(found.closeMatches).toEqual([{ value: "Poste de Santé Kabakoro", count: 1 }]);
  });
});

describe("query names the value the data has, and never widens", () => {
  it("names the value that differs only in accents, as the value the data has", async () => {
    const r = await toolsFor()("query", { query_kind: "value", measure: "visits", filters: "place = Poste de Sante Kabakoro" });
    expect(r.ok).toBe(true);
    expect(r.records).toBe(0);
    expect(r.didYouMean).toBe("place = Poste de Santé Kabakoro");
    expect(r.notes ?? []).toEqual([]);
  });

  it("names a close value as only close, and keeps the query as asked", async () => {
    const r = await toolsFor()("query", { query_kind: "value", measure: "visits", filters: "place = Cabacorro" });
    expect(r).toMatchObject({ ok: true, records: 0, didYouMean: "place = Poste de Santé Kabakoro" });
    expect(r.query.filters).toEqual([{ dimension: "place", op: "eq", value: "Cabacorro" }]);
    expect(r.notes.join(" ")).toContain("only close");
    // A scoped caller is never pointed at a value outside their scope.
    const north = await toolsFor({ scope: [{ dimension: "area", op: "eq", value: "north" }] })("query", { query_kind: "value", measure: "visits", filters: "place = Kokoplaj" });
    expect(JSON.stringify(north)).not.toContain("Cocoplage");
  });
});
