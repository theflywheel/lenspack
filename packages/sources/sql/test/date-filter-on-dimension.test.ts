import { type BoardConfig, type Widget, applyOps, emptyBoard } from "@lenspack/core";
import { drilledQuery, run } from "@lenspack/engine";
import { catalogueFrom, parsePack } from "@lenspack/pack";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { compile } from "../src/compile";
import { sqlConnector } from "../src/executor";
import { openDuckdb } from "../src/executors/duckdb";

// A board date range on a time dimension narrows by that dimension, so one
// widget can take two ranges: members who joined in a range and did not renew
// until after a date (or never: the pack says what "never" reads as).

const pack = parsePack({
  pack: "members",
  version: 1,
  entities: { members: { source: "members", grain: "one row per member", time: "joined_at" } },
  dimensions: [
    { key: "name", entity: "members", sql: "name" },
    { key: "joined", entity: "members", sql: "joined_at", type: "time" },
    { key: "renewed_or_never", entity: "members", sql: "coalesce(renewed_at, TIMESTAMP '2100-01-01 00:00:00')", type: "time" },
  ],
  measures: [{ key: "members", entity: "members", agg: "count" }],
});

const rows: Widget = { kind: "table", title: "Members", query: { kind: "rows", entity: "members", columns: ["name"], limit: 50, orderBy: { key: "name", dir: "asc" } } } as Widget;
const board: BoardConfig = {
  ...emptyBoard(pack, "Members"),
  widgets: { m: rows },
  filters: [
    { id: "joined", type: "daterange", label: "Joined", field: "time", applies: ["m"] },
    { id: "renewed", type: "daterange", label: "No renewal through", field: "renewed_or_never", match: "after", applies: ["m"], default: { days: 1 } },
  ],
};
const now = new Date("2026-03-15T12:00:00Z");

let db: Awaited<ReturnType<typeof openDuckdb>>;
beforeAll(async () => {
  db = await openDuckdb();
  for (const stmt of [
    `CREATE TABLE members (name VARCHAR, joined_at TIMESTAMP, renewed_at TIMESTAMP)`,
    `INSERT INTO members VALUES
      ('ann', '2026-01-03 09:00:00', NULL),
      ('bob', '2026-01-10 09:00:00', '2026-01-20 09:00:00'),
      ('cat', '2026-01-20 23:59:59.999', '2026-02-10 00:00:00'),
      ('dan', '2026-01-21 00:00:00', NULL),
      ('eve', '2026-01-05 09:00:00', '2026-03-20 09:00:00')`,
  ])
    await db.writer.exec(stmt);
});
afterAll(async () => db.close());

const names = async (selections: Record<string, string>) => {
  const query = drilledQuery(board, "m", rows, selections, pack, { ctx: { now } })!;
  const data = await run(query, { pack, connector: sqlConnector(db.executor), ctx: { now } });
  return data.records!.map((r) => r.name);
};

describe("a date range on a time dimension", () => {
  it("compiles to a filter on that dimension, within the range or after its last day", () => {
    const within = { ...board, filters: [{ ...board.filters[1]!, field: "joined", match: undefined }] };
    expect(drilledQuery(within, "m", rows, { joined: "2026-01-01..2026-01-20" }, pack)!.filters).toEqual([
      { dimension: "joined", op: "between", value: ["2026-01-01T00:00:00.000Z", "2026-01-20T23:59:59.999Z"] },
    ]);
    const q = drilledQuery(board, "m", rows, { time: "2026-01-01..2026-01-20", renewed_or_never: "2026-02-28..2026-02-28" }, pack)!;
    expect(q.time).toEqual({ from: "2026-01-01T00:00:00.000Z", to: "2026-01-21T00:00:00.000Z" });
    expect(q.filters).toEqual([{ dimension: "renewed_or_never", op: "gte", value: "2026-03-01T00:00:00.000Z" }]);
  });

  it("keeps who joined in the range and had no renewal through the date, never-renewed included", async () => {
    // cat joined at the range's last instant; dan just after it. bob renewed inside the range.
    expect(await names({ time: "2026-01-01..2026-01-20", renewed_or_never: "2026-02-28..2026-02-28" })).toEqual(["ann", "eve"]);
    expect(await names({ time: "2026-01-01..2026-01-20", renewed_or_never: "2026-02-09..2026-02-09" })).toEqual(["ann", "cat", "eve"]);
    // Unpicked, the default is "after today": never renewed, or not yet.
    expect(await names({ time: "2026-01-01..2026-01-31" })).toEqual(["ann", "dan", "eve"]);
  });

  it("sends the bounds as timestamps", () => {
    const query = drilledQuery(board, "m", rows, { renewed_or_never: "2026-02-28..2026-02-28" }, pack, { ctx: { now } })!;
    const ch = compile(query, pack, { dialect: "clickhouse", ctx: { now } });
    expect(ch.sql).toMatch(/__d_renewed_or_never" >= CAST\(\{p1:DateTime64\(3, 'UTC'\)\}/);
    expect(ch.sql).not.toMatch(/:String\}/);
  });

  it("is a board filter only on time or a time dimension, and match only on a time dimension", () => {
    const catalogue = catalogueFrom(pack);
    const base = { ...emptyBoard(pack, "B"), widgets: { m: rows } };
    const add = (filter: Record<string, unknown>) => applyOps(base, [{ op: "add_filter", filter: { id: "f", label: "F", applies: ["m"], ...filter } as never }], catalogue).ok;
    expect(add({ type: "daterange", field: "renewed_or_never", match: "after" })).toBe(true);
    expect(add({ type: "daterange", field: "time" })).toBe(true);
    expect(add({ type: "daterange", field: "name" })).toBe(false);
    expect(add({ type: "daterange", field: "time", match: "after" })).toBe(false);
    expect(add({ type: "select", field: "name", match: "within" })).toBe(false);
  });
});
