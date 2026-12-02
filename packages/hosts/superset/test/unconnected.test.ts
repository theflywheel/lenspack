// A dashboard whose charts read data the pack doesn't have (a dashboard about another campaign, with the assistant
// shown on every dashboard). Each chart kept as Superset's says why: its data isn't connected to the assistant, or
// Lenspack can't rebuild it exactly. When every chart is of the first kind, the chat is told this dashboard's data
// isn't connected, so it says so before answering. An empty dashboard is not "unconnected". Made-up dashboards and a
// fake Superset.
import { mkdtempSync } from "node:fs";
import { type Server, createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { unconnectedText } from "@lenspack/agent";
import { type BoardOp, memoryStore } from "@lenspack/core";
import { catalogueFrom } from "@lenspack/pack";
import { type Host, type Provider, buildProvider, createApp, registerLlmAdapter } from "@lenspack/serve";
import { MockLanguageModelV4 } from "ai/test";
import { afterAll, describe, expect, it } from "vitest";

import type { SupersetClient } from "../src/client";
import { supersetConnector } from "../src/connector";
import { dashboardToBoard, unconnectedBoard } from "../src/dashboard";
import { type SupersetDataset, packFromDatasets } from "../src/index";
import type { Position } from "../src/layout";
import { packView } from "../src/packs";
import { supersetBoards } from "../src/store";

const DATASETS: SupersetDataset[] = [
  { id: 3, table_name: "visits", main_dttm_col: "visited_at", columns: [{ column_name: "visited_at", is_dttm: true, type: "DATE" }, { column_name: "site", groupby: true, type: "TEXT" }], metrics: [{ metric_name: "count", expression: "COUNT(*)" }] },
];
const { pack, binding } = packFromDatasets(DATASETS, { pack: "clinic", entities: { "3": "visit" } });
const catalogue = catalogueFrom(pack);

type Chart = { id: number; slice_name: string; form_data: Record<string, unknown> };
/** On dataset 9: one the pack doesn't read (another campaign's). */
const OTHER = (id: number): Chart => ({ id, slice_name: `Other campaign ${id}`, form_data: { viz_type: "big_number_total", datasource: "9__table", metric: "count" } });
/** On the pack's dataset, with a custom SQL filter: the data is read, but Lenspack can't rebuild the chart exactly. */
const SQL_FILTERED = (id: number): Chart => ({ id, slice_name: `Filtered ${id}`, form_data: { viz_type: "big_number_total", datasource: "3__table", metric: "count", adhoc_filters: [{ expressionType: "SQL", clause: "WHERE", sqlExpression: "site <> 'x'" }] } });
/** On the pack's dataset, read exactly. */
const OURS = (id: number): Chart => ({ id, slice_name: `Visits ${id}`, form_data: { viz_type: "big_number_total", datasource: "3__table", metric: "count" } });

function layout(charts: Chart[], notes = 0): Position {
  const kids = [...charts.map((c) => `CHART-x${c.id}`), ...Array.from({ length: notes }, (_, i) => `MARKDOWN-n${i}`)];
  const p: Position = {
    DASHBOARD_VERSION_KEY: "v2",
    ROOT_ID: { id: "ROOT_ID", type: "ROOT", children: ["GRID_ID"] },
    GRID_ID: { id: "GRID_ID", type: "GRID", children: kids.length ? ["ROW-1"] : [], parents: ["ROOT_ID"] },
  };
  if (kids.length) p["ROW-1"] = { id: "ROW-1", type: "ROW", children: kids, parents: ["ROOT_ID", "GRID_ID"], meta: { background: "BACKGROUND_TRANSPARENT" } };
  for (const c of charts) p[`CHART-x${c.id}`] = { id: `CHART-x${c.id}`, type: "CHART", children: [], parents: ["ROOT_ID", "GRID_ID", "ROW-1"], meta: { chartId: c.id, width: 3, height: 50 } };
  for (let i = 0; i < notes; i++) p[`MARKDOWN-n${i}`] = { id: `MARKDOWN-n${i}`, type: "MARKDOWN", children: [], parents: ["ROOT_ID", "GRID_ID", "ROW-1"], meta: { width: 3, height: 50, code: "A note" } };
  return p;
}

const read = (charts: Chart[], notes = 0) => ({ dash: { id: 7, dashboard_title: "Other campaign", position_json: JSON.stringify(layout(charts, notes)), json_metadata: "{}", changed_on: "t0" }, charts: charts as any, position: layout(charts, notes) });

/** A fake Superset with one dashboard (7); a new chart is made on the pack's dataset and linked to it. */
function fake(charts: Chart[], notes = 0) {
  let changed = 0;
  let next = 900;
  let dash: any = { id: 7, dashboard_title: "Other campaign", position_json: JSON.stringify(layout(charts, notes)), json_metadata: "{}", changed_on: "t0" };
  const all = [...charts];
  const client = {
    url: "http://superset.test",
    async get(path: string): Promise<any> {
      if (path === "/api/v1/dashboard/7") return { result: dash };
      if (path === "/api/v1/dashboard/7/charts") return { result: all };
      const m = /^\/api\/v1\/chart\/(\d+)$/.exec(path);
      if (m && all.some((c) => c.id === Number(m[1]))) return { result: all.find((c) => c.id === Number(m[1])) };
      throw new Error(`404 GET ${path}`);
    },
    async post(_path: string, body: any): Promise<any> {
      const id = ++next;
      all.push({ id, slice_name: body.slice_name, form_data: { ...JSON.parse(body.params), datasource: "3__table" } });
      return { id };
    },
    async put(path: string, body: any): Promise<any> {
      if (path === "/api/v1/dashboard/7") dash = { ...dash, ...body, changed_on: `t${++changed}` };
      return {};
    },
    async delete(): Promise<any> {
      return {};
    },
  } as unknown as SupersetClient;
  return { client };
}

async function board(charts: Chart[], notes = 0) {
  const f = fake(charts, notes);
  const lines: string[] = [];
  const store = supersetBoards({ inner: memoryStore(), client: f.client, pack, binding, dashboards: { b: 7 }, stateFile: join(mkdtempSync(join(tmpdir(), "lp-unconnected-")), "s.json"), log: (l) => lines.push(l) });
  await store.seed();
  return { ...f, store, lines };
}

describe("why a chart is kept as Superset's", () => {
  it("records the reason for each kind of lock, and says it first in the widget's note", () => {
    const { config, state } = dashboardToBoard(read([OTHER(101), SQL_FILTERED(102), OURS(103)]), pack, binding);
    expect(state.locked).toEqual(["c101", "c102"]);
    expect(state.lockReasons).toEqual({
      c101: { kind: "dataset", reason: "its dataset is not in the pack" },
      c102: { kind: "inexact", reason: "it has a custom SQL filter" },
    });
    expect(config.widgets.c101).toMatchObject({ kind: "text", body: expect.stringMatching(/^Its data isn't connected to the assistant: this chart's dataset is not one the assistant reads/) });
    expect(config.widgets.c102).toMatchObject({ kind: "text", body: expect.stringMatching(/^The assistant reads this chart's data but can't rebuild the chart exactly, because it has a custom SQL filter/) });
    expect(config.widgets.c103).toMatchObject({ kind: "kpi" });
  });
});

describe("a dashboard whose data isn't connected", () => {
  it("is flagged only when every chart is kept as Superset's for its dataset", () => {
    const flag = (charts: Chart[], notes = 0) => unconnectedBoard(dashboardToBoard(read(charts, notes), pack, binding).state);
    expect(flag([OTHER(101), OTHER(102)])).toBe(true);
    expect(flag([OTHER(101), OTHER(102)], 1)).toBe(true);
    // Some of its data is the pack's: a chart read exactly, or one read but kept for another reason.
    expect(flag([OTHER(101), OURS(103)])).toBe(false);
    expect(flag([OTHER(101), SQL_FILTERED(102)])).toBe(false);
    expect(flag([SQL_FILTERED(102)])).toBe(false);
  });

  it("an empty dashboard (a new one), or one with notes only, is not flagged", async () => {
    expect(unconnectedBoard(dashboardToBoard(read([]), pack, binding).state)).toBe(false);
    expect(unconnectedBoard(dashboardToBoard(read([], 2), pack, binding).state)).toBe(false);
    const b = await board([]);
    expect(await b.store.unconnected!("b")).toBe(false);
  });

  it("the store says so, the log says so once, and a chart added from the pack connects it", async () => {
    const b = await board([OTHER(101), OTHER(102)]);
    expect(await b.store.unconnected!("b")).toBe(true);
    expect(await packView(b.store, "clinic").unconnected!("b")).toBe(true);
    expect(await packView(b.store, "another").unconnected!("b")).toBe(false);
    expect(b.lines.filter((l) => l.includes("isn't connected"))).toEqual([`b: read dashboard 7 (2 widgets, 2 kept as Superset's; none of its charts reads a dataset of the pack "clinic", so the assistant says its data isn't connected)`]);
    const add: BoardOp = { op: "add_widget", id: "k1", widget: { kind: "kpi", title: "Visits", query: { kind: "value", entity: "visit", measure: "visit_count" } }, placement: { place: "bottom", width: "quarter" } } as BoardOp;
    expect((await b.store.patch({ id: "b", ops: [add], catalogue })).ok).toBe(true);
    expect(await b.store.unconnected!("b")).toBe(false);
    await b.store.pull("b", true);
    expect(await b.store.unconnected!("b")).toBe(false);
  });
});

describe("what the chat is told", () => {
  it("the section: say so before answering, never pass the pack's data off as this dashboard's", () => {
    expect(unconnectedText(false)).toBe("");
    const text = unconnectedText(true);
    expect(text).toContain("THIS DASHBOARD'S DATA IS NOT CONNECTED TO YOU");
    expect(text).toContain("Before answering any question about the data, say plainly");
    expect(text).toContain("Never present a figure from the data you can query as being about this dashboard");
    expect(text).toContain("Do not add widgets to this board unless the person asks for one after being told");
    expect(unconnectedText(true, true)).not.toContain("Do not add widgets");
  });

  const servers: Server[] = [];
  afterAll(() => {
    for (const s of servers) s.close();
  });
  const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
  const stream = (parts: unknown[]) => ({ stream: new ReadableStream({ start(c) { for (const p of parts) c.enqueue(p); c.close(); } }) });
  const say = (text: string) => [{ type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: text }, { type: "text-end", id: "t" }, { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage }];
  async function firstPrompt(b: Awaited<ReturnType<typeof board>>, kind: string) {
    const prompts: string[] = [];
    const model = new MockLanguageModelV4({
      doStream: async (call) => {
        prompts.push(JSON.stringify(call.prompt));
        return stream(say("Done."));
      },
      doGenerate: async () => ({ content: [{ type: "text", text: JSON.stringify({ findings: [] }) }], finishReason: { unified: "stop", raw: "stop" }, usage, warnings: [] }),
    });
    const host: Host = { name: "clinic", pack, packYaml: "pack: clinic\n", connector: supersetConnector(b.client, binding), store: b.store, ctx: {}, boards: [] };
    registerLlmAdapter({ kind, defaultBaseUrl: "mock:", build: () => model });
    const providers: Provider[] = [{ ...buildProvider({ name: "m", kind, model: "m" }), available: true }];
    // As the Superset host runs it: every write goes through the tab rules' guard, which must pass the flag on.
    const server = createServer(createApp([host], { providers, boardGuard: () => async () => null }));
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/clinic/b/chat?model=m`;
    await (await fetch(url, { method: "POST", body: JSON.stringify({ messages: [{ id: "u1", role: "user", parts: [{ type: "text", text: "how many visits last month?" }] }] }) })).text();
    return prompts[0] ?? "";
  }

  it("on a dashboard about other data, the prompt carries the section and each chart's reason", async () => {
    const prompt = await firstPrompt(await board([OTHER(101), OTHER(102)]), "superset-unconnected-yes");
    expect(prompt).toContain("THIS DASHBOARD'S DATA IS NOT CONNECTED TO YOU");
    expect(prompt).toContain("Its data isn't connected to the assistant");
  });

  it("on a dashboard with some of the pack's data, or an empty one, it does not", async () => {
    expect(await firstPrompt(await board([OTHER(101), OURS(103)]), "superset-unconnected-mixed")).not.toContain("NOT CONNECTED TO YOU");
    expect(await firstPrompt(await board([]), "superset-unconnected-empty")).not.toContain("NOT CONNECTED TO YOU");
  });
});
