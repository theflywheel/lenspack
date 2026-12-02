import { mkdtempSync, writeFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";

import { cachedExecutor } from "@lenspack/sql";
import { openDuckdb } from "@lenspack/sql/duckdb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { seed } from "../../../../examples/campaign/seed";
import { type AuditEvent, type ExportConfig, type Host, createApp, csvCell, exportFrom, openConfig, readConfig, seedBoards } from "../src";

const campaign = fileURLToPath(new URL("../../../../examples/campaign/", import.meta.url));

/** The parts of a zip by name, read from its central directory (sizes there, as a streamed part has none up front). */
function unzip(buf: Buffer): Map<string, string> {
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = buf.readUInt16LE(end + 10);
  let at = buf.readUInt32LE(end + 16);
  const out = new Map<string, string>();
  for (let i = 0; i < count; i++) {
    const csize = buf.readUInt32LE(at + 20);
    const nameLen = buf.readUInt16LE(at + 28);
    const offset = buf.readUInt32LE(at + 42);
    const name = buf.subarray(at + 46, at + 46 + nameLen).toString();
    const data = offset + 30 + buf.readUInt16LE(offset + 26);
    out.set(name, inflateRawSync(buf.subarray(data, data + csize)).toString("utf8"));
    at += 46 + nameLen;
  }
  return out;
}

/** CSV text as rows of cells (quotes, doubled quotes, commas and line breaks inside quotes). */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') (cell += '"'), i++;
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") row.push(cell), (cell = "");
    else if (c === "\n") row.push(cell), rows.push(row), (row = []), (cell = "");
    else if (c !== "\r") cell += c;
  }
  return rows;
}

describe("exports", () => {
  const dir = mkdtempSync(join(tmpdir(), "lenspack-export-"));
  const servers: Server[] = [];
  const closers: (() => Promise<void>)[] = [];
  const events: AuditEvent[] = [];
  let hosts: Host[];
  let total = 0;

  // Who a request is: x-user names them; alice may export, bob may not.
  const start = async (exportBlock: unknown) => {
    const app = createApp(hosts, { access: (req) => ({ user: String(req.headers["x-user"] ?? "alice"), edit: true }), audit: (e) => events.push(e), export: exportFrom(exportBlock as ExportConfig) });
    const server = createServer(app);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    servers.push(server);
    return `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
  };
  const as = (user: string) => ({ headers: { "x-user": user } });

  let api: string;
  let board: string;
  beforeAll(async () => {
    const db = await openDuckdb(join(dir, "campaign.duckdb"));
    await seed(db.writer, "duckdb", { households: 600 });
    await db.close();
    const file = join(dir, "lenspack.yaml");
    // A source row cap of 300 per statement: an export reads past it, a page at a time.
    writeFileSync(file, `sources:\n  data: { url: "duckdb:./campaign.duckdb", maxRows: 300 }\npacks:\n  - pack: ${campaign}pack.yaml\n    source: data\n    boards: ${campaign}boards\n    now: "2026-09-01T00:00:00Z"\nstore: { kind: memory }\n`);
    const { config, dir: base } = readConfig(file);
    const opened = await openConfig(config, base);
    closers.push(opened.close);
    hosts = opened.hosts;
    for (const h of hosts) await seedBoards(h);
    api = await start({ maxRows: 100_000, pageRows: 1000, // clamped to the source cap, 299 rows a statement
      who: ["alice", "role:analyst"] });
    const post = async (url: string, body: unknown) => (await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json() as Promise<any>;
    board = (await post(`${api}/campaign/boards`, { title: "export", temporary: true })).id;
    await post(`${api}/campaign/${board}/ops`, {
      ops: [
        { op: "add_widget", id: "visits", widget: { kind: "table", title: "Visits", query: { kind: "rows", entity: "task", columns: ["district", "village", "delivered_by"], limit: 10 }, pageSize: 5 } },
        { op: "add_widget", id: "by_district", widget: { kind: "table", title: "By district", query: { kind: "breakdown", dimension: "district", measure: "visits", limit: 50 } } },
        { op: "add_filter", filter: { id: "district", field: "district", label: "District", type: "select", applies: ["*"] } },
      ],
    });
    const value = (await (await fetch(`${api}/campaign/${board}/data`)).json()) as Record<string, any>;
    total = value.by_district.rows.reduce((n: number, r: any) => n + r.count, 0);
    expect(total).toBeGreaterThan(300);
  });
  afterAll(async () => {
    for (const s of servers) s.close();
    for (const c of closers) await c();
  });

  it("downloads every row of a table of rows as CSV, past the source's row cap, under labels, and audits it without rows", async () => {
    const r = await fetch(`${api}/campaign/${board}/export?widget=visits&format=csv`, as("alice"));
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toMatch(/text\/csv/);
    expect(r.headers.get("content-disposition")).toMatch(/attachment; filename="Visits-\d{4}-\d\d-\d\d\.csv"/);
    const bytes = Buffer.from(await r.arrayBuffer());
    // A byte order mark, so a spreadsheet reads the file as UTF-8.
    expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const rows = parseCsv(bytes.subarray(3).toString("utf8"));
    expect(rows[0]).toEqual(["District", "Village", "Delivered by"]);
    // Every row once: more than one page and more than the source returns in one statement.
    expect(rows.length - 1).toBe(total);
    expect(rows.at(-1)![0]).not.toMatch(/^#/);
    const line = events.find((e) => e.action === "export" && e.outcome === "ok")!;
    expect(line).toMatchObject({ user: "alice", pack: "campaign", board, export: { widget: "visits", format: "csv", rows: total, capped: false } });
    expect(JSON.stringify(line)).not.toContain(rows[1]![1]!);
  });

  it("applies the board's selections, and says in the file where it stopped at the cap", async () => {
    const district = parseCsv((await (await fetch(`${api}/campaign/${board}/export?widget=visits&format=csv`)).text()))[1]![0]!;
    const narrowed = parseCsv((await (await fetch(`${api}/campaign/${board}/export?widget=visits&format=csv&f_district=${encodeURIComponent(district)}`)).text()));
    expect(narrowed.length).toBeGreaterThan(1);
    expect(narrowed.slice(1).every((r) => r[0] === district)).toBe(true);
    expect(events.at(-1)?.export?.filters).toEqual({ district });

    const capped = await start({ maxRows: 250, pageRows: 100 });
    const rows = parseCsv((await (await fetch(`${capped}/campaign/${board}/export?widget=visits&format=csv`)).text()));
    expect(rows.length).toBe(1 + 250 + 1);
    expect(rows.at(-1)![0]).toMatch(/^# Stopped at 250 rows \(this server's export limit of 250\); there are more/);
    expect(events.at(-1)?.export).toMatchObject({ rows: 250, capped: true });
  });

  it("writes the same rows as an .xlsx a spreadsheet opens: a data sheet and an About sheet", async () => {
    const r = await fetch(`${api}/campaign/${board}/export?widget=visits&format=xlsx`);
    expect(r.headers.get("content-type")).toMatch(/spreadsheetml/);
    const parts = unzip(Buffer.from(await r.arrayBuffer()));
    expect([...parts.keys()]).toEqual(expect.arrayContaining(["[Content_Types].xml", "xl/workbook.xml", "xl/worksheets/sheet1.xml", "xl/worksheets/sheet2.xml"]));
    const sheet = parts.get("xl/worksheets/sheet1.xml")!;
    expect(sheet.match(/<row>/g)!.length).toBe(total + 1);
    expect(sheet).toContain(`<t xml:space="preserve">Delivered by</t>`);
    expect(parts.get("xl/worksheets/sheet2.xml")).toContain(`<t xml:space="preserve">${total}</t>`);
  });

  it("exports an aggregate table as its widget draws it, and a chat answer's query in full", async () => {
    const groups = parseCsv((await (await fetch(`${api}/campaign/${board}/export?widget=by_district&format=csv`)).text()));
    expect(groups[0]).toEqual(["District", "Households visited", "Records"]);
    // A chat answer's rows query asked for 5 rows; the download has all of them.
    const q = { kind: "rows", entity: "task", columns: ["village"], limit: 5 };
    const r = await fetch(`${api}/campaign/${board}/export?format=csv&q=${encodeURIComponent(JSON.stringify(q))}&now=2026-09-01T00:00:00Z&title=Villages`);
    expect(r.headers.get("content-disposition")).toMatch(/filename="Villages-/);
    expect(parseCsv(await r.text()).length - 1).toBe(total);
    const refused = await fetch(`${api}/campaign/${board}/export?format=csv&q=${encodeURIComponent(JSON.stringify({ ...q, columns: ["vilage"] }))}`);
    expect(refused.status).toBe(400);
  });

  it("is off unless the config turns it on, and open only to those it names; the index tells the UI", async () => {
    expect((await (await fetch(api, as("alice"))).json()).export).toEqual({ formats: ["csv", "xlsx"], maxRows: 100_000 });
    expect((await (await fetch(api, as("bob"))).json()).export).toBeNull();
    // The pack's own board, which bob may see: what stops him is the export list.
    const denied = await fetch(`${api}/campaign/overview/export?widget=visits&format=csv`, as("bob"));
    expect(denied.status).toBe(403);
    expect(events.at(-1)).toMatchObject({ user: "bob", action: "export", outcome: "denied" });
    const off = await start(undefined);
    expect((await fetch(`${off}/campaign/${board}/export?widget=visits`)).status).toBe(403);
    const csvOnly = await start({ formats: ["csv"] });
    expect((await fetch(`${csvOnly}/campaign/${board}/export?widget=visits&format=xlsx`)).status).toBe(400);
    expect(exportFrom(false)).toBeNull();
    expect(exportFrom({ enabled: false })).toBeNull();
  });

  it("keeps text a spreadsheet would run as a formula as text, and leaves numbers and phone numbers alone", () => {
    expect(csvCell("=HYPERLINK(1)")).toBe("'=HYPERLINK(1)");
    expect(csvCell("-2+3+cmd|' /C calc'!A0")).toBe(`'-2+3+cmd|' /C calc'!A0`);
    expect(csvCell("+91 98765 43210")).toBe("+91 98765 43210");
    expect(csvCell(-12.5)).toBe("-12.5");
    expect(csvCell('say "hi", then go')).toBe('"say ""hi"", then go"');
  });

  it("never keeps an export's pages in the source's cache", async () => {
    let runs = 0;
    const cached = cachedExecutor({ dialect: "duckdb", query: async () => (runs++, [{ a: 1 }]) }, { ttlMs: 60_000 });
    await cached.query("select 1", [], { cache: false });
    await cached.query("select 1", []);
    expect(runs).toBe(2);
  });
});
