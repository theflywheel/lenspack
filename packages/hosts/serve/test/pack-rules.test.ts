import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { openDuckdb } from "@lenspack/sql/duckdb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { seed } from "../../../../examples/campaign/seed";
import { type Host, attributesFrom, authFrom, authSchema, createApp, openConfig, readConfig, seedBoards } from "../src";
import { fakeIssuer, listen } from "./fake-issuer";

// Pack access rules that match on a user, a role or an identity attribute, end to end on the standalone server: the
// attributes come from each sign-in (a token's attributes, a proxy's headers, OpenID Connect claims), and a rule's row
// filter takes its value from them. A caller without the attribute a rule needs does not get the pack.

const campaign = fileURLToPath(new URL("../../../../examples/campaign/", import.meta.url));
const SECRET = "p".repeat(32);

describe("pack rules on identity attributes", () => {
  const dir = mkdtempSync(join(tmpdir(), "lenspack-rules-"));
  let hosts: Host[];
  let close: () => Promise<void>;
  const closers: (() => void)[] = [];

  beforeAll(async () => {
    const db = await openDuckdb(join(dir, "campaign.duckdb"));
    await seed(db.writer, "duckdb", { households: 2000 });
    await db.close();
    const file = join(dir, "lenspack.yaml");
    writeFileSync(
      file,
      `sources:
  data: { kind: duckdb, path: ${join(dir, "campaign.duckdb")} }
packs:
  - pack: ${campaign}pack.yaml
    source: data
    boards: ${campaign}boards
    now: "2026-09-01T00:00:00Z"
    access:
      - match: { user: lead }
      - match: { role: eastern-viewers }
        scope: [{ dimension: province, op: eq, value: Eastern }]
      - match: { attribute: region }
        scope: [{ dimension: province, op: in, value: "{attribute:region}" }]
store: { kind: memory }
`,
    );
    const { config, dir: base } = readConfig(file);
    const opened = await openConfig(config, base);
    for (const h of opened.hosts) await seedBoards(h);
    hosts = opened.hosts;
    close = opened.close;
  });
  afterAll(async () => {
    for (const c of closers) c();
    await close();
  });

  async function server(auth: unknown) {
    const s = createServer();
    const base = await listen(s);
    const { adapter, rights } = authFrom(authSchema.parse(auth));
    s.on("request", createApp(hosts, { auth: adapter, rights }));
    closers.push(() => s.close());
    return base;
  }
  /** The provinces a caller's board data covers, or the status when they don't get the pack. */
  const provinces = async (base: string, headers: Record<string, string>) => {
    const r = await fetch(`${base}/api/campaign/overview/data`, { headers });
    if (r.status !== 200) return r.status;
    const rows = ((await r.json()) as { by_province: { rows: Record<string, unknown>[] } }).by_province.rows;
    return [...new Set(rows.map((row) => String(row.group)))].sort();
  };

  it("fills the row filter from a token's attributes; a token without the attribute gets no pack", async () => {
    const base = await server({
      kind: "tokens",
      users: [
        { user: "lead", token: "t-lead" },
        { user: "eve", token: "t-eve", roles: ["eastern-viewers"] },
        { user: "nia", token: "t-nia", attributes: { region: "Northern" } },
        { user: "two", token: "t-two", attributes: { region: ["Northern", "Western"] } },
        { user: "none", token: "t-none", attributes: { region: "" } },
        { user: "bare", token: "t-bare" },
      ],
    });
    const as = (t: string) => provinces(base, { authorization: `Bearer ${t}` });
    expect(await as("t-lead")).toEqual(["Eastern", "Northern", "Western"]);
    expect(await as("t-eve")).toEqual(["Eastern"]);
    expect(await as("t-nia")).toEqual(["Northern"]);
    expect(await as("t-two")).toEqual(["Northern", "Western"]);
    expect(await as("t-none")).toBe(404);
    expect(await as("t-bare")).toBe(404);
  });

  it("reads attributes from a login proxy's headers", async () => {
    const base = await server({ kind: "proxy", secret: SECRET, attributeHeaders: { region: "x-forwarded-region" } });
    const as = (user: string, region?: string) => provinces(base, { "x-lenspack-proxy-secret": SECRET, "x-forwarded-user": user, ...(region !== undefined ? { "x-forwarded-region": region } : {}) });
    expect(await as("wes", "Western")).toEqual(["Western"]);
    expect(await as("pair", "Western, Eastern")).toEqual(["Eastern", "Western"]);
    expect(await as("wes")).toBe(404);
    expect(await as("wes", " , ")).toBe(404);
  });

  it("reads attributes from OpenID Connect claims, kept in the session", async () => {
    const idp = fakeIssuer();
    idp.state.url = await listen(idp.server);
    closers.push(() => idp.server.close());
    const s = createServer();
    const base = await listen(s);
    const { adapter, rights } = authFrom(authSchema.parse({ kind: "oidc", issuer: idp.state.url, clientId: "lenspack", clientSecret: "client-secret", baseUrl: base, sessionSecret: "s".repeat(40), attributeClaims: { region: "assignment.region" } }));
    s.on("request", createApp(hosts, { auth: adapter, rights }));
    closers.push(() => s.close());
    const signIn = async (claims: Record<string, unknown>) => {
      idp.state.user = { preferred_username: "oi", groups: [], ...claims };
      const login = await fetch(`${base}/auth/login`, { redirect: "manual" });
      const loginCookie = login.headers.getSetCookie()[0]!.split(";")[0]!;
      const atIdp = await fetch(login.headers.get("location")!, { redirect: "manual" });
      const back = await fetch(atIdp.headers.get("location")!, { redirect: "manual", headers: { cookie: loginCookie } });
      return { cookie: back.headers.getSetCookie().find((c) => c.startsWith("lenspack_session="))!.split(";")[0]! };
    };
    expect(await provinces(base, await signIn({ assignment: { region: "Western" } }))).toEqual(["Western"]);
    expect(await provinces(base, await signIn({}))).toBe(404);
  });

  it("reads claims as text or lists of text, and leaves out anything else", () => {
    const claims = { a: "x", n: 7, list: ["p", 3, "", { no: 1 }], empty: "", obj: { k: "v" }, nested: { deep: "d" } };
    expect(attributesFrom(claims, { a: "a", n: "n", list: "list", empty: "empty", obj: "obj", missing: "missing", deep: "nested.deep" })).toEqual({ a: "x", n: "7", list: ["p", "3"], deep: "d" });
  });

  it("stops at startup on a misspelt reference in a rule's filter", async () => {
    const file = join(dir, "typo.yaml");
    writeFileSync(file, `sources:\n  data: { kind: duckdb, path: ${join(dir, "campaign.duckdb")} }\npacks:\n  - pack: ${campaign}pack.yaml\n    source: data\n    access: [{ match: { attribute: region }, scope: [{ dimension: province, op: eq, value: "{atribute:region}" }] }]\n`);
    expect(() => readConfig(file)).toThrow(/not a reference/);
  });
});
