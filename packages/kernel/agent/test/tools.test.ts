import { type Query, memoryStore, stagedStore } from "@lenspack/core";
import { describeSources, runSql, sqlConnector } from "@lenspack/sql";
import { openDuckdb } from "@lenspack/sql/duckdb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { pack, seedFixture } from "../../../sources/sql/test/fixture-pack";
import { HELD_NOTE } from "../src/held";
import { stayedNote } from "../src/personal";
import { memoryProposals } from "../src/proposals";
import { type Tool, boardTools } from "../src/tools";

let db: Awaited<ReturnType<typeof openDuckdb>>;
let tools: Record<string, Tool>;
const proposals = memoryProposals();

beforeAll(async () => {
  db = await openDuckdb();
  await seedFixture(db.writer, "duckdb");
  const store = memoryStore();
  await store.create({ id: "b", pack, title: "Test board" });
  tools = Object.fromEntries(
    boardTools({ pack, connector: sqlConnector(db.executor), store, boardId: "b", ctx: { tenant: "t1", now: new Date("2026-02-15T00:00:00Z") }, proposals }).map((t) => [t.name, t]),
  );
});
afterAll(async () => db.close());

const call = (name: string, args: Record<string, unknown> = {}) => tools[name]!.execute(tools[name]!.inputSchema.parse(args) as never);

describe("board tools", () => {
  it("lists only verified metrics and narrows by text", async () => {
    const all = (await call("list_metrics")) as { measures: { key: string }[] };
    expect(all.measures.map((m) => m.key)).toContain("weight");
    const narrowed = (await call("list_metrics", { q: "broken" })) as { measures: { key: string }[] };
    expect(narrowed.measures.map((m) => m.key).sort()).toEqual(["broken", "broken_rate"]);
  });

  it("assembles a breakdown from flat scalars and runs it", async () => {
    const r = (await call("query", { query_kind: "breakdown", measure: "things", dimension: "colour" })) as { ok: boolean; rows: { group: string; value: number }[]; sql: string };
    expect(r.ok).toBe(true);
    expect(r.rows.find((x) => x.group === "red")?.value).toBe(2);
    expect(r.sql).toContain("GROUP BY");
  });

  it("passes sort through for a breakdown", async () => {
    const r = (await call("explain", { query_kind: "breakdown", measure: "things", dimension: "colour", sort: "asc" })) as { ok: boolean; query: { sort: string }; sql: string };
    expect(r.ok).toBe(true);
    expect(r.query.sort).toBe("asc");
    expect(r.sql).toContain("ASC NULLS LAST");
  });

  it("explains without running and names the entities joined", async () => {
    const r = (await call("explain", { query_kind: "breakdown", measure: "things", dimension: "tier" })) as { ok: boolean; entities: string[] };
    expect(r.ok).toBe(true);
    expect(r.entities).toEqual(["things", "owners"]);
  });

  it("returns a refusal with a suggestion rather than throwing", async () => {
    const r = (await call("query", { query_kind: "breakdown", measure: "thngs", dimension: "colour" })) as { ok: boolean; error: string; didYouMean?: string };
    expect(r.ok).toBe(false);
    expect(r.didYouMean).toBe("things");
    const fan = (await call("query", { query_kind: "breakdown", measure: "things", dimension: "part_kind" })) as { ok: boolean; error: string };
    expect(fan.error).toContain("multiply");
  });

  it("reads a flat filters string into typed IR clauses and names a bad clause", async () => {
    const r = (await call("explain", { query_kind: "breakdown", measure: "things", dimension: "colour", split: "origin", filters: "colour in red, 'blue'; size >= 20; origin != west", filter_dimension: "tier", filter_value: "gold" })) as { ok: boolean; query: Query };
    expect(r.ok).toBe(true);
    expect(r.query).toMatchObject({
      by: "origin",
      filters: [
        { dimension: "colour", op: "in", value: ["red", "blue"] },
        { dimension: "size", op: "gte", value: 20 },
        { dimension: "origin", op: "neq", value: "west" },
        { dimension: "tier", op: "eq", value: "gold" },
      ],
    });
    const bad = (await call("query", { query_kind: "value", measure: "things", filters: "colour = red; size > 20" })) as { ok: boolean; error: string };
    expect(bad.error).toContain('"size > 20"');
    const nan = (await call("query", { query_kind: "value", measure: "things", filters: "size >= big" })) as { ok: boolean; error: string };
    expect(nan.error).toContain("size is a number");
    const time = (await call("query", { query_kind: "value", measure: "things", filters: "made between 2026-01-01T00:00:00Z and 2026-02-01T00:00:00Z" })) as { ok: boolean; error: string };
    expect(time).toMatchObject({ ok: false, error: expect.stringContaining("give the window as time_from and time_to") });
    const cleared = (await call("explain", { query_kind: "breakdown", measure: "things", dimension: "colour", split: "NULL", filters: "null" })) as { ok: boolean; query: Query };
    expect(cleared.ok).toBe(true);
    expect(cleared.query).not.toHaveProperty("by");
    expect(cleared.query).not.toHaveProperty("filters");
    const none = (await call("explain", { query_kind: "value", measure: "things", filters: "colour NOT  IN red, 'blue'; origin not in west" })) as { ok: boolean; query: Query };
    expect(none.query.filters).toEqual([
      { dimension: "colour", op: "not_in", value: ["red", "blue"] },
      { dimension: "origin", op: "not_in", value: ["west"] },
    ]);
    const eqeq = (await call("query", { query_kind: "value", measure: "things", filters: "colour == red" })) as { ok: boolean; error: string };
    expect(eqeq).toMatchObject({ ok: false, error: expect.stringContaining('"colour == red"') });
  });

  it("lists a dimension's values within the tenant, and names the real value when a guess matches nothing", async () => {
    const all = (await call("list_values", { dimension: "colour" })) as { values: { value: string; count: number }[] };
    // Tenant t1 has two red things; the third belongs to t2.
    expect(all.values).toEqual([{ value: "blue", count: 2 }, { value: "red", count: 2 }, { value: "green", count: 1 }]);
    const some = (await call("list_values", { dimension: "colour", q: "RE" })) as { values: { value: string }[] };
    expect(some.values.map((v) => v.value).sort()).toEqual(["green", "red"]);
    const typo = (await call("list_values", { dimension: "colr" })) as { ok: boolean; didYouMean?: string };
    expect(typo).toMatchObject({ ok: false, didYouMean: "colour" });
    const guessed = (await call("query", { query_kind: "breakdown", measure: "things", dimension: "origin", filters: "colour in Red, blue; origin = nrth" })) as { ok: boolean; rows: unknown[]; didYouMean?: string };
    expect(guessed.didYouMean).toBe("colour in red, blue; origin = north");
    const fine = (await call("query", { query_kind: "breakdown", measure: "things", dimension: "origin", filters: "colour = red; origin = east" })) as { rows: unknown[]; didYouMean?: string };
    expect(fine.rows).toEqual([]);
    expect(fine.didYouMean).toBeUndefined();
  });

  it("refuses every edit with the given message on a read-only board, and still answers questions", async () => {
    const store = memoryStore();
    await store.create({ id: "ro", pack, title: "Read only" });
    const message = "You can view this dashboard but not edit it.";
    const t = Object.fromEntries(boardTools({ pack, connector: sqlConnector(db.executor), store, boardId: "ro", ctx: { tenant: "t1" }, readOnly: message }).map((x) => [x.name, x]));
    const go = (name: string, args: Record<string, unknown> = {}) => t[name]!.execute(t[name]!.inputSchema.parse(args) as never) as Promise<Record<string, unknown>>;
    const before = (await store.get("ro"))!.version;
    expect(await go("add_widget", { id: "w", kind: "kpi", title: "Things", query_kind: "value", measure: "things" })).toEqual({ applied: false, error: message, readOnly: true });
    expect(await go("rename_board", { title: "Mine" })).toMatchObject({ applied: false, error: message });
    expect(await go("restore_version", { to: "baseline" })).toMatchObject({ applied: false, error: message });
    expect((await store.get("ro"))!.version).toBe(before);
    // Reading still works.
    expect(await go("query", { query_kind: "value", measure: "things" })).not.toHaveProperty("readOnly");
  });

  it("tells onEdit of every edit it applied or refused", async () => {
    const store = memoryStore();
    await store.create({ id: "au", pack, title: "Audited" });
    const seen: { outcome: string; ops: string[]; version?: number; error?: string }[] = [];
    const tools = (readOnly?: string) => Object.fromEntries(boardTools({ pack, connector: sqlConnector(db.executor), store, boardId: "au", ctx: { tenant: "t1" }, readOnly, onEdit: (e) => seen.push(e) }).map((x) => [x.name, x]));
    const go = (t: ReturnType<typeof tools>, name: string, args: Record<string, unknown>) => t[name]!.execute(t[name]!.inputSchema.parse(args) as never) as Promise<Record<string, unknown>>;
    await go(tools(), "rename_board", { title: "Renamed" });
    await go(tools(), "add_widget", { id: "w", kind: "kpi", title: "Nope", query_kind: "value", measure: "no_such_measure" });
    await go(tools("view only"), "rename_board", { title: "Again" });
    await go(tools(), "query", { query_kind: "value", measure: "things" });
    expect(seen.map((e) => e.outcome)).toEqual(["ok", "refused", "refused"]);
    expect(seen[0]).toMatchObject({ ops: ["set_title"], version: expect.any(Number) });
    expect(seen[1]!.error).toBeTruthy();
    expect(seen[2]).toMatchObject({ error: "read-only" });
    expect(seen[0]).not.toHaveProperty("held");
  });

  it("with a store that holds edits back, says an applied edit is a draft, in its result and to onEdit", async () => {
    const store = memoryStore();
    await store.create({ id: "dr", pack, title: "Draft" });
    const seen: { held?: boolean; version?: number }[] = [];
    const t = Object.fromEntries(boardTools({ pack, connector: sqlConnector(db.executor), store, boardId: "dr", ctx: { tenant: "t1" }, held: true, onEdit: (e) => seen.push(e) }).map((x) => [x.name, x]));
    const go = (name: string, args: Record<string, unknown>) => t[name]!.execute(t[name]!.inputSchema.parse(args) as never) as Promise<Record<string, unknown>>;
    expect(await go("rename_board", { title: "Renamed" })).toMatchObject({ applied: true, held: true, heldNote: HELD_NOTE, version: 2 });
    // A refused edit is not a draft of anything.
    expect(await go("add_widget", { id: "w", kind: "kpi", title: "Nope", query_kind: "value", measure: "no_such_measure" })).not.toHaveProperty("held");
    expect(seen).toMatchObject([{ held: true, version: 2 }, {}]);
    expect(seen[1]).not.toHaveProperty("held");
  });

  it("says in words what held means, so the model treats a held edit as done and keeps it to itself", () => {
    expect(HELD_NOTE).toMatch(/^held means/);
    expect(HELD_NOTE).toMatch(/saved .* when the turn ends/);
    expect(HELD_NOTE).toMatch(/Treat it as done/);
    expect(HELD_NOTE).toMatch(/Do not mention held/);
  });

  it("in a turn that holds edits, a restore says what it changed, that it is held, and list_versions marks the drafts", async () => {
    const inner = memoryStore();
    await inner.create({ id: "hr", pack, title: "Held restore" });
    const t0 = Object.fromEntries(boardTools({ pack, connector: sqlConnector(db.executor), store: inner, boardId: "hr", ctx: { tenant: "t1" } }).map((x) => [x.name, x]));
    await t0.add_widget!.execute(t0.add_widget!.inputSchema.parse({ id: "bars", kind: "chart", chart: "bar", title: "Bars", query_kind: "breakdown", measure: "things", dimension: "colour" }) as never);
    // v2 has the bar chart; the reviewed turn below removes it and then undoes that twice.
    const staged = stagedStore(inner, "hr");
    const t = Object.fromEntries(boardTools({ pack, connector: sqlConnector(db.executor), store: staged, boardId: "hr", ctx: { tenant: "t1" }, held: true }).map((x) => [x.name, x]));
    const go = (name: string, args: Record<string, unknown> = {}) => t[name]!.execute(t[name]!.inputSchema.parse(args) as never) as Promise<Record<string, unknown>>;
    expect(await go("remove_widget", { id: "bars" })).toMatchObject({ applied: true, held: true, version: 3 });
    const back = await go("restore_version", { to: "2" });
    expect(back).toMatchObject({ applied: true, restored: 2, version: 4, unchanged: false, held: true, heldNote: HELD_NOTE, changed: [expect.stringContaining("Bars")] });
    // Asked again, the board already matches: nothing is held, and the result says so rather than looking like a second restore.
    const again = await go("restore_version", { to: "2" });
    expect(again).toMatchObject({ applied: true, restored: 2, version: 4, unchanged: true, note: expect.stringContaining("already matched version 2") });
    expect(again).not.toHaveProperty("held");
    expect(again).not.toHaveProperty("changed");
    const listed = (await go("list_versions")) as { current: number; draftNote?: string; versions: { version: number; draft?: boolean }[] };
    expect(listed.current).toBe(4);
    expect(listed.draftNote).toBeTruthy();
    expect(listed.versions.map((v) => [v.version, !!v.draft])).toEqual([[4, true], [3, true], [2, false], [1, false]]);
    // Nothing reached the store underneath before the turn ended.
    expect((await inner.get("hr"))!.version).toBe(2);
  });

  it("without a store that holds edits back, a restore and list_versions say nothing of drafts", async () => {
    const store = memoryStore();
    await store.create({ id: "nr", pack, title: "Plain restore" });
    const t = Object.fromEntries(boardTools({ pack, connector: sqlConnector(db.executor), store, boardId: "nr", ctx: { tenant: "t1" } }).map((x) => [x.name, x]));
    const go = (name: string, args: Record<string, unknown> = {}) => t[name]!.execute(t[name]!.inputSchema.parse(args) as never) as Promise<Record<string, unknown>>;
    await go("rename_board", { title: "Renamed" });
    const back = await go("restore_version", { to: "1" });
    expect(back).toMatchObject({ applied: true, restored: 1, version: 3 });
    expect(back).not.toHaveProperty("held");
    expect(back).not.toHaveProperty("heldNote");
    const listed = await go("list_versions");
    expect(listed).not.toHaveProperty("draftNote");
  });

  it("patches a widget: only the fields given change", async () => {
    const store = memoryStore();
    await store.create({ id: "u", pack, title: "Patch" });
    const t = Object.fromEntries(boardTools({ pack, connector: sqlConnector(db.executor), store, boardId: "u", ctx: { tenant: "t1" } }).map((x) => [x.name, x]));
    const go = (name: string, args: Record<string, unknown>) => t[name]!.execute(t[name]!.inputSchema.parse(args) as never) as Promise<{ applied: boolean; error?: string; didYouMean?: string }>;
    const widget = async () => (await store.get("u"))!.config.widgets.w!;
    await go("add_widget", { id: "w", kind: "chart", chart: "pie", title: "Share", query_kind: "breakdown", measure: "things", dimension: "colour", limit: 5, sort: "asc", time_last: "6m", filters: "size >= 20", compare: true, share: true });
    expect((await go("update_widget", { id: "w", title: "Share by origin", dimension: "origin", kind: null, chart: "" })).applied).toBe(true);
    expect(await widget()).toMatchObject({ kind: "chart", chart: "pie", title: "Share by origin", query: { dimension: "origin", limit: 5, sort: "asc", time: { last: "6m" }, filters: [{ dimension: "size" }], compare: "previous_period", share: true } });
    await go("update_widget", { id: "w", share: false });
    expect(await widget()).toMatchObject({ query: { compare: "previous_period", share: undefined } });
    // filter_dimension adds to the widget's filters rather than replacing them.
    await go("update_widget", { id: "w", filter_dimension: "origin", filter_value: "north" });
    expect(((await widget()) as { query: Query }).query.filters).toEqual([{ dimension: "size", op: "gte", value: 20 }, { dimension: "origin", op: "eq", value: "north" }]);
    // A different query_kind starts over from the fields given.
    expect(await go("update_widget", { id: "w", query_kind: "series", measure: "weight", grain: "month" })).toMatchObject({ applied: false });
    expect((await go("update_widget", { id: "w", chart: "line", query_kind: "series", measure: "weight", grain: "month" })).applied).toBe(true);
    expect(await widget()).toEqual({ kind: "chart", chart: "line", title: "Share by origin", options: { legend: true, colorScheme: "default" }, query: { kind: "series", measure: "weight", grain: "month" } });
    await go("update_widget", { id: "w", kind: "kpi", query_kind: "value", measure: "things", compare: true, time_last: "30d" });
    await go("update_widget", { id: "w", compare: false });
    expect(await widget()).toMatchObject({ kind: "kpi", title: "Share by origin", query: { kind: "value", time: { last: "30d" } } });
    expect(((await widget()) as { query: { compare?: string } }).query.compare).toBeUndefined();
  });

  it("clears filters, the time window, a split, further measures and compute when named, and says what changed", async () => {
    const store = memoryStore();
    await store.create({ id: "c", pack, title: "Clear" });
    const t = Object.fromEntries(boardTools({ pack, connector: sqlConnector(db.executor), store, boardId: "c", ctx: { tenant: "t1" } }).map((x) => [x.name, x]));
    const go = (name: string, args: Record<string, unknown>) => t[name]!.execute(t[name]!.inputSchema.parse(args) as never) as Promise<Record<string, any>>;
    const query = async (id = "w") => ((await store.get("c"))!.config.widgets[id] as { query: Record<string, unknown> }).query;
    await go("add_widget", { id: "w", kind: "table", title: "Things", query_kind: "breakdown", measure: "things", measures: "weight", dimension: "colour", split: "origin", time_last: "6m", filters: "size >= 20", compute: "", limit: 5 });
    expect(await query()).toMatchObject({ by: "origin", measures: ["weight"], time: { last: "6m" }, filters: [{ dimension: "size" }] });

    // An empty word keeps a part, and the tool says so instead of claiming it was removed.
    const kept = await go("update_widget", { id: "w", filters: "none" });
    expect(kept).toMatchObject({ applied: false, unchanged: true });
    expect(kept.error).toMatch(/clear/);
    expect((await query()).filters).toHaveLength(1);
    const renamed = await go("update_widget", { id: "w", title: "All things", time_last: "none" });
    expect(renamed).toMatchObject({ applied: true, changed: "title" });
    expect(renamed.note).toMatch(/time_last given empty/);

    for (const [clear, field, said] of [
      ["filters", "filters", "filters removed"],
      ["the time window", "time", "time window removed"],
      ["split", "by", "split removed"],
      ["measures", "measures", "further measures removed"],
    ] as const) {
      const r = await go("update_widget", { id: "w", clear });
      expect(r, clear).toMatchObject({ applied: true, changed: said });
      expect((await query())[field], clear).toBeUndefined();
    }
    expect(await query()).toEqual({ kind: "breakdown", measure: "things", dimension: "colour", sort: "desc", limit: 5 });
    // Nothing left to clear: refused, not reported as done.
    expect(await go("update_widget", { id: "w", clear: "filters, time" })).toMatchObject({ applied: false, unchanged: true });

    // Compute, and a series' split, the same way; several parts at once, beside other changes.
    await go("add_widget", { id: "s", kind: "chart", chart: "line", title: "Trend", query_kind: "series", measure: "things", grain: "day", split: "colour", compute: "rolling_mean 7", filters: "size >= 20" });
    const both = await go("update_widget", { id: "s", title: "Trend, all", clear: "compute, split; filters" });
    expect(both).toMatchObject({ applied: true });
    expect(both.changed.split(", ").sort()).toEqual(["compute removed", "filters removed", "split removed", "title"]);
    expect(await query("s")).toEqual({ kind: "series", measure: "things", grain: "day" });
    expect(await go("update_widget", { id: "s", clear: "colours" })).toMatchObject({ applied: false, error: expect.stringMatching(/Cannot clear "colours"/) });
  });

  it("adds, moves and removes widgets through the store", async () => {
    const added = (await call("add_widget", { id: "by_colour", kind: "chart", title: "By colour", query_kind: "breakdown", measure: "things", dimension: "colour", place: "top", width: "half" })) as { applied: boolean; board: string; version: number };
    expect(added.applied).toBe(true);
    expect(added.board).toContain("by_colour (bar, half width (6/12)) things by colour");
    const kpi = (await call("add_widget", { id: "total", kind: "kpi", title: "Total", query_kind: "value", measure: "things", time_last: "30d", compare: true, width: "quarter" })) as { applied: boolean };
    expect(kpi.applied).toBe(true);
    const lastMonth = (await call("add_widget", { id: "last_month", kind: "kpi", title: "Last month", query_kind: "value", measure: "things", time_period: "Last month", width: "quarter" })) as { board: string };
    expect(lastMonth.board).toContain("things last month");
    const bad = (await call("add_widget", { id: "oops", kind: "chart", title: "x", query_kind: "breakdown", measure: "things", dimension: "colr" })) as { applied: boolean; didYouMean?: string };
    expect(bad.applied).toBe(false);
    expect(bad.didYouMean).toBe("colour");
    const moved = (await call("move_widget", { id: "total", place: "top", width: "full" })) as { applied: boolean; board: string };
    expect(moved.applied).toBe(true);
    const removed = (await call("remove_widget", { id: "by_colour" })) as { applied: boolean; board: string };
    expect(removed.board).not.toContain("by_colour");
    const filtered = (await call("add_filter", { field: "colour" })) as { applied: boolean; board: string };
    expect(filtered.board).toContain("Filters: Colour [colour]");
    const renamed = (await call("rename_board", { title: "Renamed" })) as { applied: boolean; board: string; version: number };
    expect(renamed.board).toContain("Renamed");
    expect(renamed.version).toBeGreaterThan(4);
  });

  it("adds, changes and removes filters named by label, a date range among them, and keeps a host's filter unchanged", async () => {
    const store = memoryStore();
    const board = await store.create({ id: "f", pack: { pack: pack.pack, version: pack.version }, title: "F" });
    // A filter the host keeps as it has it, as a Superset dashboard's numeric range would arrive.
    await store.replaceConfig({ id: "f", config: { ...board.config, filters: [{ id: "range", type: "host", label: "Weight range", field: "", applies: ["*"], note: "Kept filter: “Weight range”, a range of values of weight." }] }, source: "superset" });
    const t = Object.fromEntries(boardTools({ pack, connector: sqlConnector(db.executor), store, boardId: "f", ctx: { tenant: "t1" } }).map((x) => [x.name, x])) as Record<string, Tool>;
    const run = (name: string, args: Record<string, unknown>) => t[name]!.execute(t[name]!.inputSchema.parse(args)) as Promise<{ applied: boolean; board: string; error?: string }>;
    expect((await run("add_filter", { field: "colour", default: "red, blue" })).board).toContain("Filters: Colour [colour], set to red, blue by default");
    expect((await run("add_filter", { field: "time", default: "3 months" })).board).toContain("Dates [time], last 3 months by default");
    const changed = await run("update_filter", { filter: "Colour", label: "Paint", default: "clear" });
    expect(changed.board).toContain("Paint [colour]; Dates");
    expect(changed.board).not.toContain("red, blue");
    expect((await run("update_filter", { filter: "dates", default: "30 days" })).board).toContain("last 30 days by default");
    expect(changed.board).toContain("Kept filter: “Weight range”");
    expect(await run("update_filter", { filter: "Weight range", label: "W" })).toMatchObject({ applied: false, error: expect.stringContaining("removed here, but changed only there") });
    expect(await run("remove_filter", { filter: "the LGA" })).toMatchObject({ applied: false, error: expect.stringContaining("The board's filters: “Weight range”, “Paint”, “Dates”") });
    expect((await run("remove_filter", { filter: "weight range" })).board).not.toContain("Weight range");
    expect((await run("remove_filter", { filter: "paint" })).board).not.toContain("Paint");
    expect((await store.get("f"))!.config.filters.map((f) => f.id)).toEqual(["filter_time"]);
  });

  it("adds a heatmap with its columns in their own order on the sequential scale, and turns it back into a bar", async () => {
    const store = memoryStore();
    await store.create({ id: "h", pack: { pack: pack.pack, version: pack.version }, title: "H" });
    const t = Object.fromEntries(boardTools({ pack, connector: sqlConnector(db.executor), store, boardId: "h", ctx: { tenant: "t1", now: new Date("2026-02-15T00:00:00Z") } }).map((x) => [x.name, x])) as Record<string, Tool>;
    const run = (name: string, args: Record<string, unknown>) => t[name]!.execute(t[name]!.inputSchema.parse(args));
    const added = (await run("add_widget", { id: "heat", kind: "chart", chart: "heatmap", title: "Things, colour by origin", query_kind: "breakdown", measure: "things", dimension: "origin", split: "colour", width: "full" })) as { applied: boolean; board: string };
    expect(added, JSON.stringify(added)).toMatchObject({ applied: true });
    expect(added.board).toContain("heat (heatmap, full width (12/12)) things by origin and colour in origin order");
    const w = () => store.get("h").then((b) => b!.config.widgets.heat);
    expect(await w()).toMatchObject({ chart: "heatmap", options: { colorScheme: "sequential" }, query: { kind: "breakdown", dimension: "origin", by: "colour", sort: "asc", sortBy: "group" } });
    expect(((await run("add_widget", { id: "flat", kind: "chart", chart: "heatmap", title: "x", query_kind: "breakdown", measure: "things", dimension: "origin" })) as { error?: string }).error).toContain("rows as well as columns");
    await run("update_widget", { id: "heat", chart: "bar" });
    expect(await w()).toMatchObject({ chart: "bar", options: { colorScheme: "default" } });
  });

  it("moves a widget beside another in a full row and says what it narrowed", async () => {
    const store = memoryStore();
    await store.create({ id: "m", pack, title: "Move" });
    const t = Object.fromEntries(boardTools({ pack, connector: sqlConnector(db.executor), store, boardId: "m", ctx: { tenant: "t1" } }).map((x) => [x.name, x]));
    const go = (name: string, args: Record<string, unknown>) => t[name]!.execute(t[name]!.inputSchema.parse(args) as never) as Promise<{ applied: boolean; layout?: string; error?: string; didYouMean?: string; board: string }>;
    const bar = (id: string, width: string, place = "bottom") => go("add_widget", { id, kind: "chart", title: id, query_kind: "breakdown", measure: "things", dimension: "colour", width, place });
    // The eval's shape: a bar and a pie half wide on one row, a full-width bar alone further down.
    await bar("c49", "half");
    await go("add_widget", { id: "pie", kind: "chart", chart: "pie", title: "pie", query_kind: "breakdown", measure: "things", dimension: "colour", width: "half" });
    await bar("c50", "full");
    const moved = await go("move_widget", { id: "c50", place: "after:c49", width: "half" });
    expect(moved.applied).toBe(true);
    const layout = (await store.get("m"))!.config.layout;
    const y = layout.find((item) => item.i === "c49")!.y;
    expect(layout.filter((item) => item.y === y).sort((a, b) => a.x - b.x).map((item) => [item.i, item.w])).toEqual([["c49", 3], ["c50", 6], ["pie", 3]]);
    expect(moved.layout).toContain("c50: now row 1, half width (6/12), beside c49, pie");
    expect(moved.layout).toContain("also resized: c49 now a quarter width (3/12, was 6/12), pie now a quarter width (3/12, was 6/12)");
    expect(moved.layout).toContain("row 1 (c49, c50, pie) is now full (3+6+3); no resize needed");

    // The eval's follow-up: the model widens c49 back to half. The row narrows the others and
    // stays three across; nobody is pushed to another row.
    const resized = await go("resize_widget", { id: "c49", width: "half", height: 0 });
    expect(resized.applied).toBe(true);
    const after = (await store.get("m"))!.config.layout;
    expect(after.filter((item) => item.y === y).sort((a, b) => a.x - b.x).map((item) => [item.i, item.w])).toEqual([["c49", 6], ["c50", 3], ["pie", 3]]);
    expect(resized.layout).toContain("also resized: c50 now a quarter width (3/12, was 6/12)");
    expect(resized.layout).toContain("is now full (6+3+3); no resize needed");
    expect(resized.layout).not.toMatch(/moved to row/);
  });

  it("says when an edit pushes another widget to a different row", async () => {
    const store = memoryStore();
    await store.create({ id: "r", pack, title: "Rows" });
    const t = Object.fromEntries(boardTools({ pack, connector: sqlConnector(db.executor), store, boardId: "r", ctx: { tenant: "t1" } }).map((x) => [x.name, x]));
    const go = (name: string, args: Record<string, unknown>) => t[name]!.execute(t[name]!.inputSchema.parse(args) as never) as Promise<{ applied: boolean; layout?: string; error?: string; didYouMean?: string }>;
    for (const id of ["a", "b"]) await go("add_widget", { id, kind: "chart", title: id, query_kind: "breakdown", measure: "things", dimension: "colour", width: "half" });
    const full = await go("resize_widget", { id: "a", width: "full", height: 0 });
    expect(full.applied).toBe(true);
    expect(full.layout).toContain("b no longer fits beside a and moved to row 2");
  });

  it("refuses a resize the row cannot make room for, with the choices", async () => {
    const store = memoryStore();
    await store.create({ id: "q", pack, title: "Quarters" });
    const t = Object.fromEntries(boardTools({ pack, connector: sqlConnector(db.executor), store, boardId: "q", ctx: { tenant: "t1" } }).map((x) => [x.name, x]));
    const go = (name: string, args: Record<string, unknown>) => t[name]!.execute(t[name]!.inputSchema.parse(args) as never) as Promise<{ applied: boolean; error?: string; didYouMean?: string }>;
    for (const id of ["a", "b", "c", "d"]) await go("add_widget", { id, kind: "chart", title: id, query_kind: "breakdown", measure: "things", dimension: "colour", width: "quarter" });
    const wide = await go("resize_widget", { id: "a", width: "half", height: 0 });
    expect(wide.applied).toBe(false);
    expect(wide.error).toMatch(/row of "a" is full/);
    expect(wide.didYouMean).toMatch(/smaller width/);
  });

  it("a get_board called beside an edit reads the board after the edit", async () => {
    const store = memoryStore();
    await store.create({ id: "g", pack, title: "Read after write" });
    const t = Object.fromEntries(boardTools({ pack, connector: sqlConnector(db.executor), store, boardId: "g", ctx: { tenant: "t1" } }).map((x) => [x.name, x]));
    const go = (name: string, args: Record<string, unknown>) => t[name]!.execute(t[name]!.inputSchema.parse(args) as never) as Promise<{ applied?: boolean; version: number; board: string }>;
    // As the SDK runs one step's calls: the edit and the read start together.
    const [edit, read] = await Promise.all([go("rename_board", { title: "Renamed" }), go("get_board", {})]);
    expect(read.version).toBe(edit.version);
    expect(read.board).toContain("Renamed");
  });

  it("serialises parallel edits so none is lost", async () => {
    const store = memoryStore();
    await store.create({ id: "p", pack, title: "Parallel" });
    const t = Object.fromEntries(boardTools({ pack, connector: sqlConnector(db.executor), store, boardId: "p", ctx: { tenant: "t1" } }).map((x) => [x.name, x]));
    const go = (name: string, args: Record<string, unknown>) => t[name]!.execute(t[name]!.inputSchema.parse(args) as never);
    await Promise.all([
      go("rename_board", { title: "Renamed" }),
      go("add_widget", { id: "k1", kind: "kpi", title: "K1", query_kind: "value", measure: "things" }),
      go("add_widget", { id: "k2", kind: "kpi", title: "K2", query_kind: "value", measure: "weight" }),
    ]);
    const board = (await store.get("p"))!;
    expect(board.config.title).toBe("Renamed");
    expect(Object.keys(board.config.widgets).sort()).toEqual(["k1", "k2"]);
    expect(board.version).toBe(4);
  });

  it("refuses a fan-out widget at edit time, not render time", async () => {
    const r = (await call("add_widget", { id: "fan", kind: "chart", title: "x", query_kind: "breakdown", measure: "things", dimension: "part_kind" })) as { applied: boolean; error: string };
    expect(r.applied).toBe(false);
    expect(r.error).toContain("multiply");
    const board = (await call("get_board")) as { board: string };
    expect(board.board).not.toContain("fan");
  });

  it("does not expose run_sql unless asked", async () => {
    expect(tools.run_sql).toBeUndefined();
    const rawSql = { describe: describeSources(pack), run: (sql: string, o: { timeoutMs?: number }) => runSql(sql, db.executor, o) };
    const store = memoryStore();
    await store.create({ id: "c", pack, title: "x" });
    // Raw SQL skips the pack's tenancy (6 rows, where tenant t1 has 5): on a
    // tenant-scoped pack it needs the database role to be the fence.
    expect(() => boardTools({ pack, connector: sqlConnector(db.executor), store, boardId: "c", ctx: { tenant: "t1" }, runSql: true })).toThrow(/past its tenant and row scope/);
    const withSql = Object.fromEntries(boardTools({ pack, connector: sqlConnector(db.executor), store, boardId: "c", ctx: { tenant: "t1" }, runSql: "role-scoped", rawSql }).map((t) => [t.name, t]));
    const r = (await withSql.run_sql!.execute({ sql: "select count(*) as n from things" } as never)) as { ok: boolean; rows: { n: unknown }[] };
    expect(r.ok).toBe(true);
    expect(Number(r.rows[0]!.n)).toBe(6);
    const refused = (await withSql.run_sql!.execute({ sql: "delete from things" } as never)) as { ok: boolean; error: string };
    expect(refused.ok).toBe(false);
  });

  it("records a proposal without touching the pack", async () => {
    const r = (await call("propose_measure", { key: "heavy_rate", entity: "things", agg: "avg", sql: "(weight_g > 3000)::int", format: "percent", rationale: "share of heavy things" })) as { ok: boolean };
    expect(r.ok).toBe(true);
    expect((await proposals.list())[0]?.verified).toBe(false);
    expect(pack.measures.some((m) => m.key === "heavy_rate")).toBe(false);
  });

  it("restores the baseline or a numbered version, as a new version", async () => {
    const store = memoryStore();
    await store.create({ id: "r", pack, title: "Restore board" });
    const t = Object.fromEntries(boardTools({ pack, connector: sqlConnector(db.executor), store, boardId: "r", ctx: { tenant: "t1" } }).map((x) => [x.name, x]));
    const run = (name: string, args: Record<string, unknown> = {}) => t[name]!.execute(t[name]!.inputSchema.parse(args) as never) as Promise<Record<string, unknown>>;
    expect((await run("add_widget", { id: "one", kind: "kpi", title: "One", query_kind: "value", measure: "things" })).applied).toBe(true);
    expect((await run("add_widget", { id: "two", kind: "kpi", title: "Two", query_kind: "value", measure: "weight" })).applied).toBe(true);
    const listed = await run("list_versions");
    expect(listed.current).toBe(3);
    expect(listed.baseline).toBe(1);
    const back = await run("restore_version", { to: "2" });
    expect(back).toMatchObject({ applied: true, restored: 2, version: 4 });
    expect(Object.keys((await store.get("r"))!.config.widgets)).toHaveLength(1);
    const reset = await run("restore_version", { to: "baseline" });
    expect(reset).toMatchObject({ applied: true, restored: 1, version: 5 });
    expect(Object.keys((await store.get("r"))!.config.widgets)).toHaveLength(0);
    // Nothing is lost: the version before the reset is still there to go back to.
    expect((await run("restore_version", { to: "v3" })).applied).toBe(true);
    expect(Object.keys((await store.get("r"))!.config.widgets)).toHaveLength(2);
    expect((await run("restore_version", { to: "99" })).applied).toBe(false);
  });
});

describe("applying a saved layout", () => {
  it("tells the person when charts made in Superset stayed behind, and suggests their own copy when most did", () => {
    expect(stayedNote({ widgets: 3, of: 4, stayed: 1 }, "Campaign")).toBe("Charts made in Superset stay with the dashboard they were made on, so this layout carried 3 of its 4 charts here.");
    expect(stayedNote({ widgets: 1, of: 4, stayed: 3 }, "Campaign")).toMatch(/carried 1 of its 4 charts here\. To keep them, open “Campaign” and make your own copy of it instead\.$/);
  });
});
