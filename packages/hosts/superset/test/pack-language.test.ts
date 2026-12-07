// A pack's own language (superset.yaml packs[].language) on one Superset serving several packs: the default the panel
// starts in on each pack's dashboards (/_superset/info?board=, and bind), the language of new titles in each pack's
// chat turns, a pack language the deployment doesn't offer stopping the start, and a deployment offer narrowed while the
// server runs falling back to the deployment's language, with a warning, instead of breaking. The server runs as a
// deployment runs it (bin/serve.ts in its own process), against a stand-in Superset that is also an OpenAI-compatible
// model provider and records each chat turn's system prompt.
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { IDENTITY_HEADER, type Identity, signIdentity } from "../src/identity";
import { packSpecsFrom } from "../src/packs";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const KEY = "k".repeat(64);
const now = () => Math.floor(Date.now() / 1000);

describe("packs[].language in the config", () => {
  const pack = (name: string, dashboards: number[], extra: Record<string, unknown> = {}) => ({ name, datasets: [1], dashboards, ...extra });

  it("reads a pack's own default, board and titles", () => {
    const { specs } = packSpecsFrom({ packs: [pack("a", [7], { language: { default: "auto", board: "en", titles: "speaker" } }), pack("b", [8])] }, null, []);
    expect(specs[0]!.language).toEqual({ default: "auto", board: "en", titles: "speaker" });
    expect(specs[1]).not.toHaveProperty("language");
  });

  it("is never taken from a pack or template a pack extends: it is not words", () => {
    const { specs } = packSpecsFrom({ packs: [pack("base", [7], { language: { default: "en", board: "en" }, overlay: { instructions: "Shared." } }), pack("child", [8], { extends: "base" })] }, null, []);
    expect(specs[1]!.overlay.instructions).toBe("Shared.");
    expect(specs[1]).not.toHaveProperty("language");
    expect(() => packSpecsFrom({ templates: { t: { instructions: "x", language: { board: "en" } } }, packs: [pack("a", [7], { extends: "t" })] }, null, [])).toThrow(/language can't be set in a template/);
  });

  it("stops the start on a language that isn't one", () => {
    const bad = (language: unknown) => () => packSpecsFrom({ packs: [pack("a", [7], { language })] }, null, []);
    expect(bad("en")).toThrow(/language must be a map/);
    expect(bad({ default: "xx" })).toThrow(/language.default must be one of auto, en, fr, hi, pt/);
    expect(bad({ board: "auto" })).toThrow(/language.board must be one of en, fr, hi, pt/);
    expect(bad({ titles: "reply" })).toThrow(/language.titles must be board or speaker/);
    expect(bad({ offer: ["en"] })).toThrow(/language.offer is not a setting of a pack's language/);
    expect(() => packSpecsFrom({ packs: [pack("a", [7], { overlay: { language: { board: "en" } } })] }, null, [])).toThrow(/language is set on the pack, beside its overlay/);
  });
});

// Two datasets, two dashboards: dashboard 7 (pack "nets") and dashboard 8 (pack "doses").
const DATASET = (id: number, table: string, metric: string) => ({ id, table_name: table, schema: "public", main_dttm_col: "created_at", columns: [{ column_name: "created_at", is_dttm: true, type: "TIMESTAMP" }, { column_name: "region", groupby: true, type: "TEXT" }], metrics: [{ metric_name: metric, expression: "COUNT(*)" }] });
const DASH: Record<string, string> = { "7": "Nets", "8": "Doses" };

/** Just enough Superset, and a model provider that answers "ok" and keeps each streamed turn's system prompt. */
function stand() {
  const prompts: string[] = [];
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const send = (body: unknown, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const path = url.pathname;
    if (path === "/v1/chat/completions") {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const body = JSON.parse(raw) as { stream?: boolean; messages: { role: string; content: unknown }[] };
        const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
        if (!body.stream) return send({ id: "x", object: "chat.completion", created: now(), model: "m", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage });
        prompts.push(body.messages.filter((m) => m.role === "system").map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n"));
        res.writeHead(200, { "content-type": "text/event-stream" });
        const chunk = (delta: unknown, finish: string | null, extra = {}) => `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: now(), model: "m", choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`;
        res.end(`${chunk({ role: "assistant", content: "ok" }, null)}${chunk({}, "stop", { usage })}data: [DONE]\n\n`);
      });
      return;
    }
    if (path === "/api/v1/security/login") return send({ access_token: "token" });
    if (path === "/api/v1/security/csrf_token/") return send({ result: "csrf" });
    if (path === "/api/v1/dataset/1") return send({ result: DATASET(1, "nets", "nets_given") });
    if (path === "/api/v1/dataset/2") return send({ result: DATASET(2, "doses", "doses_given") });
    if (path === "/api/v1/lenspack/identity-key") return send({ result: { key: KEY } });
    if (path === "/api/v1/lenspack/access") {
      const ids = (name: string) => (url.searchParams.get(name) ?? "").split(",").filter(Boolean);
      return send({ result: { datasets: Object.fromEntries(ids("datasets").map((d) => [d, { access: true, rls: [] }])), dashboards: Object.fromEntries(ids("dashboards").map((d) => [d, true])) } });
    }
    const dash = /^\/api\/v1\/dashboard\/(\d+)(\/charts)?$/.exec(path);
    if (dash && DASH[dash[1]!]) return send({ result: dash[2] ? [] : { id: Number(dash[1]), dashboard_title: DASH[dash[1]!], position_json: null, json_metadata: null, changed_on: "2026-01-01T00:00:00" } });
    if (path === "/api/v1/dashboard/") return send({ result: Object.entries(DASH).map(([id, t]) => ({ id: Number(id), dashboard_title: t, changed_on_delta_humanized: "a day ago" })) });
    send({ message: "not here" }, 404);
  });
  return { server, prompts };
}

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });

/** bin/serve.ts on a config; `stopped` is the output of a server that stopped while starting, else null. */
async function serve(lines: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "lenspack-pack-language-"));
  const s = stand();
  await new Promise<void>((r) => s.server.listen(0, "127.0.0.1", r));
  const standUrl = `http://127.0.0.1:${(s.server.address() as AddressInfo).port}`;
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const config = join(dir, "superset.yaml");
  writeFileSync(config, ["superset: { url: env:TEST_SUPERSET_URL }", `port: ${port}`, `state: ${join(dir, "state", "boards.json")}`, ...lines, ""].join("\n"));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(LENSPACK_|ANTHROPIC_|OPENROUTER_|SUPERSET_)/.test(k)));
  let output = "";
  const child: ChildProcess = spawn(join(root, "node_modules/.bin/tsx"), ["--tsconfig", join(root, "tsconfig.base.json"), join(root, "packages/hosts/superset/bin/serve.ts"), config], {
    cwd: root,
    env: { ...env, TEST_SUPERSET_URL: standUrl, LENSPACK_SUPERSET_PASSWORD: "service-password", LENSPACK_LLM_PROVIDERS: JSON.stringify([{ name: "small", baseUrl: `${standUrl}/v1`, apiKey: "test-only", model: "m-small" }]) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout!.on("data", (c) => (output += c));
  child.stderr!.on("data", (c) => (output += c));
  const close = () => {
    child.kill();
    s.server.close();
  };
  for (let i = 0; i < 300 && !output.includes(`${base}/`); i++) {
    if (child.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  if (child.exitCode !== null) {
    close();
    return { stopped: output } as const;
  }
  if (!output.includes(`${base}/`)) throw new Error(`the server did not start: ${output}`);
  const call = async (path: string, as: Partial<Identity> & { u: string }, init: { method?: string; body?: unknown } = {}) => {
    const r = await fetch(`${base}${path}`, {
      method: init.method ?? "GET",
      headers: { [IDENTITY_HEADER]: signIdentity({ a: false, t: now(), ...as }, KEY), ...(init.body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
    const text = await r.text();
    let body: any = text;
    try {
      body = JSON.parse(text);
    } catch {
      /* a stream or a page */
    }
    return { status: r.status, body };
  };
  return { stopped: null, call, prompts: s.prompts, output: () => output, close } as const;
}

// The deployment speaks French and offers English, French and Portuguese; the nets pack speaks English.
const DEPLOYMENT = ["language: { default: fr, board: fr, offer: [en, fr, pt] }"];
const PACKS = [
  "packs:",
  "  - name: nets",
  "    datasets: [1]",
  "    dashboards: [7]",
  "    language: { default: en, board: en }",
  "    overlay: { instructions: Answer about nets. }",
  "  - name: doses",
  "    datasets: [2]",
  "    dashboards: [8]",
  "    overlay: { instructions: Answer about doses. }",
];

describe("a French pack and an English pack on the same Superset", () => {
  let s: Extract<Awaited<ReturnType<typeof serve>>, { stopped: null }>;
  const ANA = { u: "ana", r: ["Gamma"] };
  const ADMIN = { u: "boss", a: true };
  const on = (d: number, pack: string) => ({ ...ANA, d, b: `superset-${d}`, p: pack, v: true });
  const ask = async (d: number, pack: string, text: string) => {
    const r = await s.call(`/api/${pack}/superset-${d}/chat?model=small&review=off`, on(d, pack), { method: "POST", body: { messages: [{ id: `u${Math.random()}`, role: "user", parts: [{ type: "text", text }] }], language: "auto" } });
    expect(r.status).toBe(200);
    return s.prompts.at(-1)!;
  };

  beforeAll(async () => {
    const started = await serve([...DEPLOYMENT, ...PACKS]);
    if (started.stopped !== null) throw new Error(`the server stopped: ${started.stopped}`);
    s = started;
    // Each dashboard is bound once, as the overlay does when it is opened.
    expect((await s.call("/_superset/bind?dashboard=7", { ...ANA, d: 7 })).body).toMatchObject({ pack: "nets", language: { default: "en" } });
    expect((await s.call("/_superset/bind?dashboard=8", { ...ANA, d: 8 })).body).toMatchObject({ pack: "doses", language: { default: "fr" } });
  }, 60_000);
  afterAll(() => s?.close());

  it("starts the panel in the pack's default on its dashboards, and in the deployment's elsewhere", async () => {
    const info = async (q: string) => (await s.call(`/_superset/info${q}`, ANA)).body.language;
    expect(await info("?board=superset-7")).toEqual({ default: "en", offer: ["en", "fr", "pt"], options: ["auto", "en", "fr", "pt"] });
    expect((await info("?board=superset-8")).default).toBe("fr");
    expect((await info("")).default).toBe("fr");
    expect((await info("?board=superset-99")).default).toBe("fr");
  });

  it("writes new titles in each pack's board language", async () => {
    expect(await ask(7, "nets", "nets by region")).toContain("Write new board and widget titles in English, the board's language");
    expect(await ask(8, "doses", "doses by region")).toContain("Write new board and widget titles in French, the board's language");
  });

  it("shows each pack's language in the settings", async () => {
    const settings = (await s.call("/_superset/settings", ADMIN)).body;
    expect(settings.packs.map((p: { name: string; language: unknown }) => [p.name, p.language])).toEqual([
      ["nets", { own: { default: "en", board: "en" }, applied: { default: "en", board: "en", titles: "board" } }],
      ["doses", null],
    ]);
    expect(settings.language.packs).toEqual({ nets: { own: { default: "en", board: "en" }, applied: { default: "en", board: "en", titles: "board" }, warnings: [] } });
  });

  it("falls back to the deployment's language, with a warning, when the offer is narrowed while running", async () => {
    const put = await s.call("/_superset/settings/language", ADMIN, { method: "PUT", body: { offer: ["fr", "pt"] } });
    expect(put.status).toBe(200);
    expect(put.body.packs.nets.applied).toEqual({ default: "fr", board: "fr", titles: "board" });
    expect(put.body.packs.nets.warnings).toEqual([
      "language.default (en) is no longer offered (fr, pt), so the deployment's default (fr) applies",
      "language.board (en) is no longer offered (fr, pt), so the deployment's board language (fr) applies",
    ]);
    expect((await s.call("/_superset/info?board=superset-7", ANA)).body.language).toEqual({ default: "fr", offer: ["fr", "pt"], options: ["auto", "fr", "pt"] });
    expect(await ask(7, "nets", "nets by region again")).toContain("titles in French, the board's language");
    const nets = (await s.call("/_superset/settings", ADMIN)).body.packs.find((p: { name: string }) => p.name === "nets");
    expect(nets.warnings).toContain("language.default (en) is no longer offered (fr, pt), so the deployment's default (fr) applies, on this pack's dashboards");
    expect(s.output()).toContain("warning: pack nets: language.board (en) is no longer offered");
    // Offered again: the pack's own language is back.
    expect((await s.call("/_superset/settings/language", ADMIN, { method: "PUT", body: { offer: null } })).status).toBe(200);
    expect((await s.call("/_superset/info?board=superset-7", ANA)).body.language.default).toBe("en");
  });
});

describe("a pack language the deployment doesn't offer", () => {
  it("stops the start, saying which pack and what is offered", async () => {
    const started = await serve([...DEPLOYMENT, ...PACKS.map((l) => l.replace("language: { default: en, board: en }", "language: { default: hi }"))]);
    expect(started.stopped).toContain(`pack "nets": language.default (hi) must be auto or one of the deployment's offered languages: en, fr, pt`);
  }, 60_000);
});

describe("one pack, no packs:", () => {
  it("keeps the deployment's language, as before", async () => {
    const started = await serve([...DEPLOYMENT, "datasets: [1]", "dashboards: [7]", "overlay: { pack: nets }"]);
    if (started.stopped !== null) throw new Error(`the server stopped: ${started.stopped}`);
    try {
      expect((await started.call("/_superset/info?board=superset-7", { u: "ana" })).body.language.default).toBe("fr");
      expect((await started.call("/_superset/settings", { u: "boss", a: true })).body.language).not.toHaveProperty("packs");
    } finally {
      started.close();
    }
  }, 60_000);
});
