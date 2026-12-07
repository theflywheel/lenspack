// Several packs on one Superset (superset.yaml packs:): the config, the dashboard picking the pack, access rules per
// pack, and the single-pack config read as before. The server runs as a deployment runs it (bin/serve.ts in its own
// process) against a stand-in Superset that records what it is asked.
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { memoryStore } from "@lenspack/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { IDENTITY_HEADER, type Identity, signIdentity } from "../src/identity";
import { listedPacks, packSpecsFrom, packView } from "../src/packs";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const KEY = "k".repeat(64);
const now = () => Math.floor(Date.now() / 1000);

describe("packSpecsFrom", () => {
  const pack = (name: string, dashboards: number[], extra: Record<string, unknown> = {}) => ({ name, datasets: [1], dashboards, ...extra });

  it("reads the single-pack config as one pack, exactly as written", () => {
    const config = { datasets: [1, "public.visits"], scope: [{ dimension: "region", op: "eq", value: "north" }], overlay: { pack: "visits", instructions: "Say hi." } };
    const { specs, several } = packSpecsFrom(config, { overlay: { pack: "visits", instructions: "env:HI" } }, [7]);
    expect(several).toBe(false);
    // The single pack's scope stays the deployment's (the boundary's), so the pack itself carries none.
    expect(specs).toEqual([{ name: null, datasets: [1, "public.visits"], scope: [], overlay: config.overlay, raw: { pack: "visits", instructions: "env:HI" }, dashboards: [7] }]);
  });

  it("reads several packs: name, datasets, dashboards, scope, overlay and access", () => {
    const { specs, several } = packSpecsFrom(
      {
        packs: [
          pack("nets", [7, 7], { scope: [{ dimension: "campaign", op: "eq", value: "campaign-2026-spring" }], overlay: { instructions: "Nets." } }),
          pack("doses", [8], { access: [{ match: { role: "Sales" } }, { roles: ["Gamma"], scope: [{ dimension: "owner", op: "eq", value: "{user}" }] }] }),
        ],
      },
      null,
      [],
    );
    expect(several).toBe(true);
    expect(specs.map((s) => [s.name, s.dashboards, s.overlay.pack])).toEqual([
      ["nets", [7], "nets"],
      ["doses", [8], "doses"],
    ]);
    expect(specs[0]!.scope).toHaveLength(1);
    expect(specs[1]!.access).toHaveLength(2);
    expect(listedPacks(specs)).toEqual(
      new Map([
        ["superset-7", "nets"],
        ["superset-8", "doses"],
      ]),
    );
  });

  it("stops the start on a dashboard in two packs", () => {
    expect(() => packSpecsFrom({ packs: [pack("a", [7]), pack("b", [8, 7])] }, null, [])).toThrow(/dashboard 7 is in two packs \("a" and "b"\)/);
  });

  it("stops the start on what can't work: names, missing parts, settings that now belong to a pack", () => {
    const bad = (config: Record<string, unknown>, env: Record<string, string> = {}) => () => packSpecsFrom(config, null, [], env);
    expect(bad({ packs: [] })).toThrow(/list of packs/);
    expect(bad({ packs: [pack("a", [7]), pack("a", [8])] })).toThrow(/two packs are named "a"/);
    expect(bad({ packs: [pack("sales-pack", [7])] })).toThrow(/name must be/);
    expect(bad({ packs: [{ name: "a", dashboards: [7] }] })).toThrow(/datasets/);
    expect(bad({ packs: [pack("a", [])] })).toThrow(/can't be asked anything/);
    expect(bad({ packs: [pack("a", [7], { colour: "red" })] })).toThrow(/colour is not a setting/);
    expect(bad({ datasets: [1], packs: [pack("a", [7])] })).toThrow(/datasets belongs to each pack/);
    expect(bad({ dashboards: [7], packs: [pack("a", [7])] })).toThrow(/dashboards belongs to each pack/);
    expect(bad({ dashboardScope: "any", packs: [pack("a", [7])] })).toThrow(/dashboardScope: listed/);
    expect(bad({ packs: [pack("a", [7])] }, { LENSPACK_DASHBOARDS: "7" })).toThrow(/LENSPACK_DASHBOARDS/);
    expect(bad({ overlay: { instructions: "x" }, packs: [pack("a", [7])] })).toThrow(/may only set panel/);
    expect(() => packSpecsFrom({ overlay: { panel: "dock" }, packs: [pack("a", [7])] }, null, [])).not.toThrow();
    expect(bad({ packs: [pack("a", [7], { overlay: { pack: "b" } })] })).toThrow(/leave overlay.pack out/);
  });

  it("refuses access rules that can't apply in Superset: attributes it doesn't give, and rules that aren't rules", () => {
    const rules = (access: unknown) => () => packSpecsFrom({ packs: [pack("a", [7], { access })] }, null, []);
    expect(rules([{ match: { attribute: "area" } }])).toThrow(/matches an attribute/);
    expect(rules([{ match: { role: "*" }, scope: [{ dimension: "area", op: "eq", value: "{attribute:area}" }] }])).toThrow(/fills a filter from an attribute/);
    expect(rules([{ hide: ["x"] }])).toThrow(/roles or with match/);
    expect(rules([])).toThrow(/list of rules/);
    expect(rules([{ match: { user: "id:4" } }])).not.toThrow();
  });
});

describe("extends: words shared by packs", () => {
  const words = { instructions: "Answer about the campaign.", labels: { region: "Area", nets_given: "Nets" }, hints: { region: "Where it happened" }, examples: [{ question: "Nets given" }], exclude: { columns: ["phone"] } };
  const pack = (name: string, d: number, extra: Record<string, unknown> = {}) => ({ name, datasets: [d], dashboards: [d + 10], ...extra });

  it("gives each pack a template's words over its own datasets, its own words winning", () => {
    const { specs } = packSpecsFrom(
      {
        templates: { campaign: words },
        packs: [pack("region_a", 1, { extends: "campaign" }), pack("region_b", 2, { extends: "campaign", overlay: { labels: { region: "Ward" }, instructions: "Answer about region B.", exclude: { columns: ["email"] } } })],
      },
      null,
      [],
    );
    const [a, b] = specs;
    expect(a!.overlay).toEqual({ ...words, pack: "region_a" });
    expect(a!.datasets).toEqual([1]);
    // Labels merge key by key, a text replaces the template's, and exclusions add up.
    expect(b!.overlay).toEqual({ ...words, pack: "region_b", instructions: "Answer about region B.", labels: { region: "Ward", nets_given: "Nets" }, exclude: { columns: ["phone", "email"] } });
    expect([a!.datasets, b!.datasets, a!.dashboards, b!.dashboards]).toEqual([[1], [2], [11], [12]]);
  });

  it("takes another pack's words, through a chain, but never its datasets, dashboards, scope or access", () => {
    const { specs } = packSpecsFrom(
      {
        templates: { campaign: words },
        packs: [
          pack("first", 1, { extends: "campaign", overlay: { hints: { nets_given: "Nets handed out" } }, scope: [{ dimension: "region", op: "eq", value: "region-a" }], access: [{ match: { role: "Sales" } }] }),
          pack("second", 2, { extends: "first" }),
        ],
      },
      null,
      [],
    );
    const second = specs[1]!;
    expect(second.overlay.hints).toEqual({ region: "Where it happened", nets_given: "Nets handed out" });
    expect(second.overlay.instructions).toBe(words.instructions);
    expect(second.overlay.pack).toBe("second");
    expect([second.datasets, second.scope, second.access]).toEqual([[2], [], undefined]);
  });

  it("keeps env: references for the export, and refuses what can't be followed", () => {
    const { specs } = packSpecsFrom({ templates: { campaign: { instructions: "Say hi." } }, packs: [pack("a", 1, { extends: "campaign" })] }, { templates: { campaign: { instructions: "env:HELLO" } } }, []);
    expect(specs[0]!.raw).toEqual({ instructions: "env:HELLO", pack: "a" });
    const bad = (config: Record<string, unknown>) => () => packSpecsFrom(config, null, []);
    expect(bad({ packs: [pack("a", 1, { extends: "nowhere" })] })).toThrow(/extends "nowhere", which is neither a template nor a pack/);
    expect(bad({ packs: [pack("a", 1, { extends: "b" }), pack("b", 2, { extends: "a" })] })).toThrow(/loop \(a → b → a\)/);
    expect(bad({ templates: { a: {} }, packs: [pack("a", 1), pack("b", 2, { extends: "a" })] })).toThrow(/both a pack and a template/);
    expect(bad({ templates: { campaign: { pack: "x" } }, packs: [pack("a", 1)] })).toThrow(/pack can't be set in a template/);
    expect(bad({ templates: { campaign: { panel: "dock" } }, packs: [pack("a", 1)] })).toThrow(/panel can't be set/);
    expect(bad({ templates: { campaign: {} }, datasets: [1] })).toThrow(/with one pack, write its words in overlay/);
    expect(bad({ packs: [pack("a", 1, { extends: 3 })] })).toThrow(/extends names a template/);
  });
});

describe("packView", () => {
  it("shows one pack only its own boards", async () => {
    const inner = memoryStore();
    await inner.create({ id: "superset-7", pack: { pack: "nets", version: 1 }, title: "Nets" });
    await inner.create({ id: "superset-8", pack: { pack: "doses", version: 1 }, title: "Doses" });
    const nets = packView(inner, "nets");
    expect((await nets.list()).map((b) => b.id)).toEqual(["superset-7"]);
    expect(await nets.get("superset-8")).toBeNull();
    expect(await nets.versions("superset-8")).toEqual([]);
    expect(await nets.share("superset-8", { everyone: true, people: [] })).toBeNull();
    expect(await nets.patch({ id: "superset-8", ops: [{ op: "set_title", title: "x" }], catalogue: { dimensions: [], measures: [], entities: [] } as never })).toMatchObject({ ok: false });
    await expect(nets.replaceConfig({ id: "superset-8", config: (await inner.get("superset-8"))!.config })).rejects.toThrow(/no board/);
    await nets.delete("superset-8");
    expect(await inner.get("superset-8")).not.toBeNull();
    expect((await nets.get("superset-7"))?.id).toBe("superset-7");
  });
});

// Two datasets, two dashboards: dashboard 7 shows nets (dataset 1), dashboard 8 doses (dataset 2).
const NETS = { id: 1, table_name: "nets", schema: "public", main_dttm_col: "created_at", columns: [{ column_name: "created_at", is_dttm: true, type: "TIMESTAMP" }, { column_name: "region", groupby: true, type: "TEXT" }], metrics: [{ metric_name: "nets_given", expression: "SUM(nets)" }] };
const DOSES = { id: 2, table_name: "doses", schema: "public", main_dttm_col: "created_at", columns: [{ column_name: "created_at", is_dttm: true, type: "TIMESTAMP" }, { column_name: "region", groupby: true, type: "TEXT" }], metrics: [{ metric_name: "doses_given", expression: "COUNT(*)" }] };
const DASH: Record<string, string> = { "7": "Nets", "8": "Doses" };

/** Just enough Superset: sign-in, datasets, dashboards, the identity key, and each user's access (RLS per user). */
function fakeSuperset(rls: Record<string, Record<string, string[]>>) {
  const asked: { user: string; datasets: string }[] = [];
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const send = (body: unknown, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const path = url.pathname;
    if (path === "/api/v1/security/login") return send({ access_token: "token" });
    if (path === "/api/v1/security/csrf_token/") return send({ result: "csrf" });
    if (path === "/api/v1/dataset/1") return send({ result: NETS });
    if (path === "/api/v1/dataset/2") return send({ result: DOSES });
    // Another region's nets: the same columns and metric as dataset 1, in another table.
    if (path === "/api/v1/dataset/3") return send({ result: { ...NETS, id: 3, table_name: "nets_b" } });
    if (path === "/api/v1/lenspack/identity-key") return send({ result: { key: KEY } });
    if (path === "/api/v1/lenspack/access") {
      const user = url.searchParams.get("user")!;
      const ids = (name: string) => (url.searchParams.get(name) ?? "").split(",").filter(Boolean);
      asked.push({ user, datasets: url.searchParams.get("datasets") ?? "" });
      return send({ result: { datasets: Object.fromEntries(ids("datasets").map((d) => [d, { access: true, rls: rls[user]?.[d] ?? [] }])), dashboards: Object.fromEntries(ids("dashboards").map((d) => [d, true])) } });
    }
    const dash = /^\/api\/v1\/dashboard\/(\d+)(\/charts)?$/.exec(path);
    if (dash && DASH[dash[1]!]) return send({ result: dash[2] ? [] : { id: Number(dash[1]), dashboard_title: DASH[dash[1]!], position_json: null, json_metadata: null, changed_on: "2026-01-01T00:00:00" } });
    if (path === "/api/v1/dashboard/") return send({ result: Object.entries(DASH).map(([id, t]) => ({ id: Number(id), dashboard_title: t, changed_on_delta_humanized: "a day ago" })) });
    send({ message: "not here" }, 404);
  });
  return { server, asked };
}

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });

/** bin/serve.ts on a config, against a stand-in Superset; call(path, as) signs as Superset's route would. */
async function serve(lines: (port: number, dir: string) => string[], rls: Record<string, Record<string, string[]>> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "lenspack-packs-"));
  const superset = fakeSuperset(rls);
  await new Promise<void>((r) => superset.server.listen(0, "127.0.0.1", r));
  const supersetUrl = `http://127.0.0.1:${(superset.server.address() as AddressInfo).port}`;
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const config = join(dir, "superset.yaml");
  writeFileSync(config, ["superset: { url: env:TEST_SUPERSET_URL }", `port: ${port}`, `state: ${join(dir, "state", "boards.json")}`, ...lines(port, dir), ""].join("\n"));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(LENSPACK_|ANTHROPIC_|OPENROUTER_|SUPERSET_)/.test(k)));
  let output = "";
  const child: ChildProcess = spawn(join(root, "node_modules/.bin/tsx"), ["--tsconfig", join(root, "tsconfig.base.json"), join(root, "packages/hosts/superset/bin/serve.ts"), config], {
    cwd: root,
    env: { ...env, TEST_SUPERSET_URL: supersetUrl, LENSPACK_SUPERSET_PASSWORD: "service-password" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout!.on("data", (c) => (output += c));
  child.stderr!.on("data", (c) => (output += c));
  for (let i = 0; i < 300 && !output.includes(`${base}/`); i++) {
    if (child.exitCode !== null) throw new Error(`the server stopped: ${output}`);
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!output.includes(`${base}/`)) throw new Error(`the server did not start: ${output}`);
  const call = async (path: string, as: Partial<Identity> & { u: string }) => {
    const r = await fetch(`${base}${path}`, { headers: { [IDENTITY_HEADER]: signIdentity({ a: false, t: now(), ...as }, KEY) } });
    const text = await r.text();
    let body: any = text;
    try {
      body = JSON.parse(text);
    } catch {
      /* a page */
    }
    return { status: r.status, body };
  };
  return {
    call,
    asked: superset.asked,
    output: () => output,
    close: () => {
      child.kill();
      superset.server.close();
    },
  };
}

/** The Superset request an explain compiles: its dataset and its filters. */
const compiled = (body: { sql?: string }) => {
  const q = JSON.parse(body.sql!) as { datasource: { id: number }; queries: { filters: unknown[] }[] };
  return { dataset: q.datasource.id, filters: q.queries[0]!.filters };
};
const valueOf = (measure: string) => `q=${encodeURIComponent(JSON.stringify({ kind: "value", measure }))}`;

describe("several packs on one Superset, end to end", () => {
  let s: Awaited<ReturnType<typeof serve>>;
  const VIEWER = { u: "viewer", r: ["Gamma"] };
  const SALES = { u: "sam", r: ["Gamma", "Sales"] };
  const ADMIN = { u: "boss", a: true };
  const onBoard = (who: Partial<Identity> & { u: string }, d: number, pack: string) => ({ ...who, d, b: `superset-${d}`, p: pack, v: true });

  beforeAll(async () => {
    s = await serve(() => [
      "packs:",
      "  - name: nets",
      "    datasets: [1]",
      "    dashboards: [7]",
      "    scope: [{ dimension: region, op: eq, value: region-a }]",
      "    overlay:",
      "      instructions: Answer about nets.",
      "      examples: [{ question: Nets given, query: { kind: value, measure: nets_given } }]",
      "  - name: doses",
      "    datasets: [2]",
      "    dashboards: [8]",
      "    overlay: { instructions: Answer about doses. }",
      "    access:",
      "      - match: { role: Sales }",
    ]);
  }, 60_000);
  afterAll(() => s?.close());

  it("says each pack at start", () => {
    expect(s.output()).toContain("pack nets: 1 datasets");
    expect(s.output()).toContain("pack doses: 1 datasets");
    expect(s.output()).toContain("1 access rule(s)");
  });

  it("lets the dashboard pick the pack: binding names it and its suggested questions", async () => {
    const nets = await s.call("/_superset/bind?dashboard=7", { ...VIEWER, d: 7 });
    expect(nets).toMatchObject({ status: 200, body: { board: "superset-7", pack: "nets", examplesByLang: { en: ["Nets given"] } } });
    expect((await s.call("/_superset/bind?dashboard=8", { ...SALES, d: 8 })).body).toMatchObject({ board: "superset-8", pack: "doses" });
  });

  it("keeps a pack's dashboards from someone its access rules leave out", async () => {
    expect(await s.call("/_superset/bind?dashboard=8", { ...VIEWER, d: 8 })).toMatchObject({ status: 403, body: { code: "not-in-pack" } });
    expect((await s.call("/api/doses/superset-8", onBoard(VIEWER, 8, "doses"))).status).toBe(404);
    expect((await s.call("/api/doses/superset-8", onBoard(SALES, 8, "doses"))).status).toBe(200);
  });

  it("offers a request without a dashboard only the packs the person may open", async () => {
    const names = async (who: Partial<Identity> & { u: string }) => ((await s.call("/api/", who)).body.examples as { example: string }[]).map((e) => e.example);
    expect(await names(VIEWER)).toEqual(["nets"]);
    expect(await names(SALES)).toEqual(["nets", "doses"]);
  });

  it("never opens a dashboard through another pack", async () => {
    // Superset signed the path's pack and board; the dashboard belongs to nets, so doses doesn't have it.
    expect((await s.call("/api/doses/superset-7", onBoard(SALES, 7, "doses"))).status).toBe(404);
    const nets = await s.call("/api/nets/superset-7", onBoard(SALES, 7, "nets"));
    expect(nets).toMatchObject({ status: 200, body: { board: { id: "superset-7", pack: "nets" } } });
    expect((await s.call("/api/nets", SALES)).body.instructions).toBe("Answer about nets.");
    expect((await s.call("/api/doses", SALES)).body.instructions).toBe("Answer about doses.");
  });

  it("asks each pack's own datasets, with its own row scope", async () => {
    const nets = await s.call(`/api/nets/explain?${valueOf("nets_given")}`, VIEWER);
    expect(compiled(nets.body)).toEqual({ dataset: 1, filters: [{ col: "region", op: "==", val: "region-a" }] });
    const doses = await s.call(`/api/doses/explain?${valueOf("doses_given")}`, SALES);
    expect(compiled(doses.body)).toEqual({ dataset: 2, filters: [] });
    // Superset's access was asked over the datasets of the pack the request is about.
    expect(s.asked.filter((a) => a.user === "sam").map((a) => a.datasets)).toContain("2");
    expect(s.asked.filter((a) => a.user === "viewer").map((a) => a.datasets)).toContain("1");
  });

  it("keeps each pack's runtime settings apart, and lists every pack in the settings", async () => {
    expect((await s.call("/_superset/settings/pack?pack=doses", ADMIN)).body.pack).toMatchObject({ name: "doses", datasets: 1 });
    expect((await s.call("/_superset/settings/pack", ADMIN)).body.pack).toMatchObject({ name: "nets" });
    expect((await s.call("/_superset/settings/pack?pack=other", ADMIN)).status).toBe(404);
    const settings = (await s.call("/_superset/settings", ADMIN)).body;
    expect(settings.packs.map((p: { name: string; dashboards: number[] }) => [p.name, p.dashboards])).toEqual([
      ["nets", [7]],
      ["doses", [8]],
    ]);
    expect(settings.packs[1].access).toEqual([{ match: { role: "Sales" } }]);
  });
});

describe("packs alike in all but their data and people, written once", () => {
  let s: Awaited<ReturnType<typeof serve>>;
  beforeAll(async () => {
    s = await serve(() => [
      "templates:",
      "  campaign:",
      "    instructions: Answer about the spring campaign.",
      "    labels: { nets_given: Nets handed out }",
      "    examples: [{ question: Nets handed out, query: { kind: value, measure: nets_given } }]",
      "packs:",
      "  - { name: region_a, extends: campaign, datasets: [1], dashboards: [7], access: [{ match: { user: ana } }] }",
      "  - { name: region_b, extends: campaign, datasets: [3], dashboards: [8], access: [{ match: { user: ben } }] }",
    ]);
  }, 60_000);
  afterAll(() => s?.close());

  it("gives every pack the shared words over its own datasets, and each person only their own pack", async () => {
    const a = await s.call("/api/region_a", { u: "ana" });
    expect(a.body.instructions).toBe("Answer about the spring campaign.");
    expect(a.body.catalogue.measures.find((m: { key: string }) => m.key === "nets_given")?.label).toBe("Nets handed out");
    expect((await s.call("/api/region_b", { u: "ana" })).status).toBe(404);
    expect((await s.call("/_superset/bind?dashboard=8", { u: "ben", d: 8 })).body).toMatchObject({ pack: "region_b", examplesByLang: { en: ["Nets handed out"] } });
    // region_b reads its own dataset (the same columns, another table), though its words came from the shared template.
    expect(compiled((await s.call(`/api/region_b/explain?${valueOf("nets_given")}`, { u: "ben" })).body).dataset).toBe(3);
  });
});

describe("one pack, tenants kept apart by Superset's row-level security", () => {
  let s: Awaited<ReturnType<typeof serve>>;
  beforeAll(async () => {
    s = await serve(() => ["datasets: [1]", "dashboards: [7]", "overlay: { pack: nets, instructions: One set of instructions for everyone. }"], {
      ana: { 1: ["region = 'region-a'"] },
      ben: { 1: ["region = 'region-b'"] },
    });
  }, 60_000);
  afterAll(() => s?.close());

  it("gives two people with different row-level security different rows, from the same pack and instructions", async () => {
    const ana = await s.call(`/api/nets/explain?${valueOf("nets_given")}`, { u: "ana", r: ["Gamma"] });
    const ben = await s.call(`/api/nets/explain?${valueOf("nets_given")}`, { u: "ben", r: ["Gamma"] });
    expect(compiled(ana.body)).toEqual({ dataset: 1, filters: [{ col: "region", op: "==", val: "region-a" }] });
    expect(compiled(ben.body)).toEqual({ dataset: 1, filters: [{ col: "region", op: "==", val: "region-b" }] });
    const same = await Promise.all(["ana", "ben"].map(async (u) => (await s.call("/api/nets", { u, r: ["Gamma"] })).body.instructions));
    expect(same).toEqual(["One set of instructions for everyone.", "One set of instructions for everyone."]);
  });

  it("runs the single-pack config as before: one pack, its own name, no packs list", async () => {
    expect(s.output()).toContain("pack nets: 1 datasets");
    const info = (await s.call("/_superset/info", { u: "ana" })).body;
    expect(info.pack).toBe("nets");
    expect(info).not.toHaveProperty("packs");
    expect((await s.call("/_superset/bind?dashboard=7", { u: "ana", d: 7 })).body).toMatchObject({ board: "superset-7", pack: "nets" });
  });
});
