// A chart widget's own filters and width on a Superset dashboard: written into the chart's form data and query
// context, read back from them, and shown in the board text the model and the reviewer read. A made-up dataset of
// visits and a fake Superset that keeps the charts and the layout it is sent.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type Tool, boardTools } from "@lenspack/agent";
import { type Widget, memoryStore, summarise } from "@lenspack/core";
import { describe, expect, it } from "vitest";

import type { SupersetClient } from "../src/client";
import { supersetConnector } from "../src/connector";
import { type SupersetDataset, chartToWidget, packFromDatasets, queryContextOf, widgetToChart } from "../src/index";
import type { Position } from "../src/layout";
import { supersetBoards } from "../src/store";

const DATASETS: SupersetDataset[] = [
  {
    id: 4,
    table_name: "visits",
    main_dttm_col: "visited_on",
    columns: [
      { column_name: "visited_on", is_dttm: true, type: "DATE" },
      { column_name: "gender", groupby: true, filterable: true, type: "String" },
      { column_name: "vaccinated", groupby: true, filterable: true, type: "String" },
    ],
    metrics: [{ metric_name: "visits", expression: "COUNT(*)" }],
  } as SupersetDataset,
];
const { pack, binding } = packFromDatasets(DATASETS, { pack: "clinic", entities: { "4": "visit" } });

function fake() {
  const position: Position = {
    DASHBOARD_VERSION_KEY: "v2",
    ROOT_ID: { id: "ROOT_ID", type: "ROOT", children: ["GRID_ID"] },
    GRID_ID: { id: "GRID_ID", type: "GRID", children: [], parents: ["ROOT_ID"] },
    HEADER_ID: { id: "HEADER_ID", type: "HEADER", children: [], meta: { text: "Clinic" } },
  };
  let dash: any = { id: 9, dashboard_title: "Clinic", position_json: JSON.stringify(position), json_metadata: "{}", changed_on: "t0" };
  let n = 0;
  let nextId = 500;
  const charts = new Map<number, any>();
  const asRead = (c: any) => ({ id: c.id, slice_name: c.slice_name, form_data: { ...JSON.parse(c.params), viz_type: c.viz_type } });
  const client = {
    url: "http://superset.test",
    async get(path: string): Promise<any> {
      if (path === "/api/v1/dashboard/9") return { result: dash };
      if (path === "/api/v1/dashboard/9/charts") return { result: [...charts.values()].map(asRead) };
      const m = /^\/api\/v1\/chart\/(\d+)$/.exec(path);
      if (m && charts.has(Number(m[1]))) return { result: charts.get(Number(m[1])) };
      throw new Error(`404 GET ${path}`);
    },
    async post(path: string, body: any): Promise<any> {
      if (path !== "/api/v1/chart") throw new Error(`POST ${path}`);
      const id = nextId++;
      charts.set(id, { ...body, id });
      return { id };
    },
    async put(path: string, body: any): Promise<any> {
      if (path === "/api/v1/dashboard/9") dash = { ...dash, ...body, changed_on: `t${++n}` };
      const m = /^\/api\/v1\/chart\/(\d+)$/.exec(path);
      if (m) charts.set(Number(m[1]), { ...charts.get(Number(m[1])), ...body });
      return {};
    },
    async delete(path: string): Promise<any> {
      const m = /^\/api\/v1\/chart\/(\d+)$/.exec(path);
      if (m) charts.delete(Number(m[1]));
      return {};
    },
  } as unknown as SupersetClient;
  return { client, charts, pos: (): Position => JSON.parse(dash.position_json) };
}

async function setup() {
  const f = fake();
  const store = supersetBoards({ inner: memoryStore(), client: f.client, pack, binding, dashboards: { b: 9 }, stateFile: join(mkdtempSync(join(tmpdir(), "lp-wf-")), "s.json") });
  await store.seed();
  const connector = supersetConnector({ post: async () => ({ result: [{ data: [] }] }) } as never, binding);
  const tools = Object.fromEntries(boardTools({ pack, connector, store, boardId: "b", ctx: { now: new Date("2026-09-10T00:00:00Z") } }).map((t) => [t.name, t])) as Record<string, Tool>;
  const call = async (name: string, args: Record<string, unknown>) => (await tools[name]!.execute(tools[name]!.inputSchema.parse(args) as never)) as { applied: boolean; error?: string; board?: string; changed?: string };
  // What Superset holds for the one chart: its form data's own filters (the time range aside), and its query's.
  const saved = () => {
    const [chart] = [...f.charts.values()];
    const params = JSON.parse(chart.params);
    const own = (list: any[]) => list.filter((x) => x.operator !== "TEMPORAL_RANGE" && x.op !== "TEMPORAL_RANGE");
    return { viz: chart.viz_type, filters: own(params.adhoc_filters), query: own(JSON.parse(chart.query_context).queries[0].filters) };
  };
  const widthOf = (chartId: number) => (Object.values(f.pos()) as any[]).find((c) => c?.type === "CHART" && c.meta?.chartId === chartId)?.meta.width;
  return { f, store, call, saved, widthOf };
}

const PIE = { id: "pie", title: "Visits by gender", kind: "chart", chart: "pie", query_kind: "breakdown", measure: "visits", dimension: "gender", limit: 10, place: "bottom", width: "half" };
const YES = [{ expressionType: "SIMPLE", clause: "WHERE", subject: "vaccinated", operator: "==", comparator: "Yes" }];

describe("a chart widget's filter on a Superset dashboard", () => {
  for (const [form, args] of [
    ["the filters string", { filters: "vaccinated = Yes" }],
    ["filter_dimension and filter_value", { filter_dimension: "vaccinated", filter_value: "Yes" }],
  ] as const)
    it(`is saved, read back and shown, given as ${form}`, async () => {
      const { store, call, saved, widthOf, f } = await setup();
      const r = await call("add_widget", { ...PIE, ...args });
      expect(r.applied, r.error).toBe(true);
      // Superset's chart has the filter, in its form data and in the query reports and the chart-data API read.
      expect(saved()).toEqual({ viz: "pie", filters: YES, query: [{ col: "vaccinated", op: "==", val: "Yes" }] });
      // The board text the model and the reviewer read says it, at the width asked for.
      expect(r.board).toContain("pie (pie, half width (6/12)) visits by gender top 10 where vaccinated = Yes");
      expect(widthOf([...f.charts.keys()][0]!)).toBe(6);
      // Read again from Superset, as after an edit there: the same widget, filter and width.
      await store.pull("b", true);
      const board = (await store.get("b"))!.config;
      expect((board.widgets.pie as Extract<Widget, { kind: "chart" }>).query.filters).toEqual([{ dimension: "vaccinated", op: "eq", value: "Yes" }]);
      expect(board.layout.find((l) => l.i === "pie")).toMatchObject({ w: 6 });
      expect(summarise(board)).toContain("half width (6/12)) visits by gender top 10 where vaccinated = Yes");
      // Asking for the filter it already has changes nothing, and the board text already said why.
      expect(await call("update_widget", { id: "pie", ...args })).toMatchObject({ applied: false, error: expect.stringMatching(/leaves "pie" as it was/) });
    });

  it("an update sets, changes and clears it in Superset", async () => {
    const { store, call, saved } = await setup();
    expect((await call("add_widget", PIE)).applied).toBe(true);
    expect(saved().filters).toEqual([]);
    const set = await call("update_widget", { id: "pie", filter_dimension: "vaccinated", filter_value: "Yes" });
    expect(set.applied, set.error).toBe(true);
    expect(saved()).toMatchObject({ filters: YES, query: [{ col: "vaccinated", op: "==", val: "Yes" }] });
    expect(set.board).toContain("where vaccinated = Yes");
    const changed = await call("update_widget", { id: "pie", filters: "vaccinated = No" });
    expect(changed.applied, changed.error).toBe(true);
    expect(saved().filters).toEqual([{ ...YES[0], comparator: "No" }]);
    await store.pull("b", true);
    expect(summarise((await store.get("b"))!.config)).toContain("where vaccinated = No");
    const cleared = await call("update_widget", { id: "pie", clear: "filters" });
    expect(cleared.applied, cleared.error).toBe(true);
    expect(saved().filters).toEqual([]);
    expect(cleared.board).not.toContain("where");
  });

  it("a half-width chart beside another keeps both at half width; a full one takes the row", async () => {
    const { call, f, widthOf } = await setup();
    expect((await call("add_widget", PIE)).applied).toBe(true);
    expect((await call("add_widget", { ...PIE, id: "pie2", title: "Visits by status", dimension: "vaccinated", place: "after:pie" })).applied).toBe(true);
    const r = await call("add_widget", { ...PIE, id: "pie3", title: "All visits by gender", width: "full" });
    expect(r.applied, r.error).toBe(true);
    const [a, b, c] = [...f.charts.keys()];
    expect([widthOf(a!), widthOf(b!), widthOf(c!)]).toEqual([6, 6, 12]);
    expect(r.board).toMatch(/row 1: pie \(pie, half width \(6\/12\)\).* \| pie2 \(pie, half width \(6\/12\)\)/);
  });
});

describe("filters on every kind of chart Lenspack saves in Superset", () => {
  const filters = [
    { dimension: "vaccinated", op: "eq", value: "Yes" },
    { dimension: "gender", op: "in", value: ["f", "m"] },
  ] as const;
  const options = { legend: true, colorScheme: "default" } as const;
  const widgets = [
    { title: "Pie", kind: "chart", chart: "pie", options, query: { kind: "breakdown", dimension: "gender", measure: "visits", limit: 10, sort: "desc", filters } },
    { title: "Bar", kind: "chart", chart: "bar", options, query: { kind: "breakdown", dimension: "gender", measure: "visits", limit: 10, sort: "desc", filters } },
    { title: "Line", kind: "chart", chart: "line", options, query: { kind: "series", measure: "visits", grain: "week", filters } },
    { title: "Area", kind: "chart", chart: "area", options, query: { kind: "series", measure: "visits", grain: "day", by: "gender", filters } },
    { title: "Total", kind: "kpi", query: { kind: "value", measure: "visits", filters } },
    { title: "Table", kind: "table", pageSize: 10, query: { kind: "breakdown", dimension: "gender", measure: "visits", limit: 10, sort: "desc", filters } },
  ] as const;
  for (const w of widgets)
    it(`keeps them on a ${"chart" in w ? w.chart : w.kind}: form data, query context and back`, () => {
      const spec = widgetToChart(w as unknown as Widget, pack, binding)!;
      const query = (queryContextOf(spec) as { queries: { filters: unknown[] }[] }).queries[0]!;
      expect(query.filters).toEqual(expect.arrayContaining([{ col: "vaccinated", op: "==", val: "Yes" }, { col: "gender", op: "IN", val: ["f", "m"] }]));
      expect(chartToWidget({ slice_name: w.title, viz_type: spec.viz_type, params: spec.params, datasource_id: spec.datasetId }, pack, binding).widget).toEqual(w);
      // Read as a chart someone made in Superset (no Lenspack marker): the same filters.
      const { lenspack: _l, ...plain } = spec.params as Record<string, unknown>;
      const read = chartToWidget({ slice_name: w.title, viz_type: spec.viz_type, params: plain, datasource_id: spec.datasetId }, pack, binding).widget;
      expect((read as { query: { filters?: unknown } }).query.filters).toEqual(filters);
    });
});
