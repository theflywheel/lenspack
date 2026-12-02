import type { ServerResponse } from "node:http";

import { fullTable } from "@lenspack/agent";
import type { Query } from "@lenspack/core";
import { type ExportEnd, type RunOptions, type WidgetData, describeQuery, exportPages } from "@lenspack/engine";
import { catalogueFrom } from "@lenspack/pack";
import type { Principal } from "@lenspack/policy";
import { z } from "zod";

import { XLSX_MAX_ROWS, xlsxWriter } from "./xlsx";

// Downloads: a widget's data, or a chat answer's query, as CSV or XLSX, in full. Off unless
// lenspack.yaml says `export:`. Rows are read from the source a page at a time (engine
// exportPages) and written to the response as they come, waiting whenever the reader is slower,
// so one page is the most an export holds in memory. The file says where it stopped short.

export const EXPORT_FORMATS = ["csv", "xlsx"] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

/** `export:` in lenspack.yaml: true, or the settings. A block without enabled: false turns exports on. */
export const exportSchema = z.union([
  z.boolean(),
  z
    .object({
      enabled: z.boolean().default(true),
      /** Rows in one file at most; the file says so when there were more. XLSX also stops at Excel's 1,048,575. */
      maxRows: z.number().int().positive().max(10_000_000).default(100_000),
      /** Rows per statement; kept under the source's own row cap (maxRows on the source). */
      pageRows: z.number().int().positive().max(100_000).default(5_000),
      formats: z.array(z.enum(EXPORT_FORMATS)).min(1).default(["csv", "xlsx"]),
      /** Who may export: user names, "role:<name>", or "*". Absent: everyone who can see the data. */
      who: z.array(z.string().min(1)).optional(),
      /** Exports running at once on this server; one more is told to try again (429). Each person runs one at a time. */
      concurrent: z.number().int().positive().max(50).default(2),
      /** An export still reading after this long stops, and its file says so. */
      maxSeconds: z.number().int().positive().max(86_400).default(600),
    })
    .strict(),
]);
export type ExportConfig = z.input<typeof exportSchema>;
export type ExportSettings = { maxRows: number; pageRows: number; formats: ExportFormat[]; who?: string[]; concurrent: number; maxSeconds: number };

/** The settings an `export:` block gives; null when exports are off. */
export function exportFrom(c: ExportConfig | undefined): ExportSettings | null {
  if (!c) return null;
  const o = exportSchema.parse(c === true ? {} : c);
  if (o === false || o === true || !o.enabled) return null;
  const { enabled: _enabled, ...settings } = o;
  return settings;
}

/** Whether this caller may export: exports on, and the caller on the list (or no list). */
export function mayExport(s: ExportSettings | null | undefined, who: Pick<Principal, "user" | "roles">): boolean {
  if (!s) return false;
  if (!s.who) return true;
  return s.who.some((e) => e === "*" || (e.startsWith("role:") ? who.roles.includes(e.slice(5)) : e.toLowerCase() === who.user.toLowerCase()));
}

/** How many exports run at once, and one per person. take() answers a release, or why not. */
export function exportSlots(limit: () => number) {
  const running = new Set<string>();
  return {
    take(user: string): (() => void) | string {
      const key = user.toLowerCase();
      if (running.has(key)) return "Your last export is still running; try again when it has finished";
      if (running.size >= limit()) return "Other exports are running; try again in a minute";
      running.add(key);
      return () => running.delete(key);
    },
  };
}

// A text cell a spreadsheet would read as a formula (=, @, a tab or return, or + or - before
// anything but a number), with a ' in front so it stays text. A phone number or -12.5 is left as it is.
const FORMULA = /^(?:[=@\t\r]|[+-](?![\d\s().,-]*$))/;

export function csvCell(v: unknown): string {
  if (v === null || v === undefined) return "";
  const s = typeof v === "string" ? (FORMULA.test(v) ? `'${v}` : v) : v instanceof Date ? v.toISOString() : typeof v === "object" ? JSON.stringify(v) : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
const csvRow = (cells: unknown[]) => `${cells.map(csvCell).join(",")}\r\n`;

/** A file name for the download: the title's letters and digits, and the date. */
export function fileName(title: string, format: ExportFormat, at = new Date()): { ascii: string; utf8: string } {
  const base = title.normalize("NFKC").replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "export";
  const name = `${base}-${at.toISOString().slice(0, 10)}.${format}`;
  return { ascii: name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_"), utf8: encodeURIComponent(name) };
}

/** What an export holds, in words: a table of rows is read past its own limit, up to the export's. */
export const describeExport = (query: Query, pack: RunOptions["pack"], maxRows: number, now?: Date) =>
  describeQuery(query.kind === "rows" ? { ...query, limit: maxRows } : query, pack, now ? { now } : {});

const TYPES: Record<ExportFormat, string> = { csv: "text/csv; charset=utf-8", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" };

export type ExportJob = {
  query: Query;
  run: RunOptions;
  format: ExportFormat;
  settings: ExportSettings;
  /** Names the file and the sheet: the widget's title, or the chat answer's. */
  title: string;
  /** The source's own row cap (its maxRows), when it has one: a page stays under it. */
  rowCap?: number;
  /** Lines for the XLSX "About" sheet, after what the export says of itself: the board, the filters. */
  about?: [string, string][];
};

/** How an export went, for the audit line. */
export type ExportResult = ExportEnd & { format: ExportFormat; stopped?: "time" | "error" | "closed"; error?: string; ms: number };

/**
 * Runs an export into the response. The first page is read before anything is sent, so a refusal
 * or a source error throws here and the caller answers it as JSON; after that, a failure ends the
 * file with a line that says so.
 */
export async function streamExport(res: ServerResponse, job: ExportJob): Promise<ExportResult> {
  const started = Date.now();
  const { settings, format } = job;
  const pageRows = Math.max(1, Math.min(settings.pageRows, job.rowCap ? job.rowCap - 1 : Infinity));
  const maxRows = format === "xlsx" ? Math.min(settings.maxRows, XLSX_MAX_ROWS - 1) : settings.maxRows;
  // Listened for before anything is read: a reader gone during the first page must not leave a write waiting.
  let closed = false;
  res.on("close", () => (closed = !res.writableFinished));
  const pages = exportPages(job.query, job.run, { pageRows, maxRows });
  const first = await pages.next();

  const sink = (chunk: Buffer | string) =>
    closed || res.destroyed || res.write(chunk)
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          const done = () => {
            res.off("drain", done);
            res.off("close", done);
            resolve();
          };
          res.once("drain", done);
          res.once("close", done);
        });
  const name = fileName(job.title, format);
  res.writeHead(200, {
    "content-type": TYPES[format],
    "content-disposition": `attachment; filename="${name.ascii}"; filename*=UTF-8''${name.utf8}`,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });

  const now = job.run.ctx?.now;
  // Headers as the board names its columns: the catalogue's labels.
  const catalogue = catalogueFrom(job.run.pack);
  const labels = new Map([...catalogue.dimensions, ...catalogue.measures].map((x) => [x.key, x.label]));
  const label = (key: string) => labels.get(key) ?? key;
  const table = (data: WidgetData) => fullTable(job.query, data, job.run.pack, label);
  const firstData: WidgetData = first.done ? { rows: [], records: [], total: 0, format: "number" } : first.value;
  const { columns } = table(firstData);
  const xlsx = format === "xlsx" ? await xlsxWriter((b) => sink(b), { sheet: job.title }) : null;
  if (xlsx) await xlsx.header(columns.map((c) => c.label));
  else await sink(`\uFEFF${csvRow(columns.map((c) => c.label))}`);

  let written = 0;
  let end: ExportEnd | null = first.done ? first.value : null;
  let stopped: ExportResult["stopped"];
  let error: string | undefined;
  let full = false;
  const write = async (data: WidgetData) => {
    const rows = table(data).rows;
    if (xlsx) {
      written += await xlsx.rows(rows);
      full = xlsx.full;
      return;
    }
    let chunk = "";
    for (const r of rows) {
      chunk += csvRow(r);
      if (chunk.length > 256_000) {
        await sink(chunk);
        chunk = "";
      }
    }
    if (chunk) await sink(chunk);
    written += rows.length;
  };
  try {
    if (!first.done) await write(first.value);
    while (!end && !closed && !full) {
      if (Date.now() - started > settings.maxSeconds * 1000) {
        stopped = "time";
        break;
      }
      const next = await pages.next();
      if (next.done) end = next.value;
      else await write(next.value);
    }
  } catch (e) {
    stopped = "error";
    error = (e instanceof Error ? e.message : String(e)).slice(0, 300);
  } finally {
    // Stops the reading when the loop ended early: no further page is asked for.
    if (!end) await pages.return({ rows: written, capped: false }).catch(() => undefined);
  }
  if (closed && !end) stopped = "closed";
  const capped = !!end?.capped || full;
  const limit = full && written < maxRows ? "the spreadsheet's size limit" : maxRows < settings.maxRows ? `Excel's limit of ${maxRows} rows; CSV takes more` : `this server's export limit of ${maxRows}`;
  const note =
    stopped === "error"
      ? `Stopped at ${written} rows: the source answered "${error}". The rows after that are not in this file.`
      : stopped === "time"
        ? `Stopped at ${written} rows after ${settings.maxSeconds} s (export.maxSeconds); there are more. Narrow the filters or the dates to export the rest.`
        : capped
          ? `Stopped at ${written} rows (${limit}); there are more. Narrow the filters or the dates to export the rest.`
          : null;
  if (stopped !== "closed") {
    if (xlsx) {
      const about: [string, string][] = [
        ["Exported", new Date().toISOString()],
        ["What", describeExport(job.query, job.run.pack, maxRows, now)],
        ...(job.about ?? []),
        ["Rows", String(written)],
        ...(note ? ([["Note", note]] as [string, string][]) : []),
      ];
      await xlsx.end(about).catch(() => undefined);
    } else if (note) await sink(`${csvRow([`# ${note}`])}`);
    res.end();
  } else {
    xlsx?.destroy();
    res.destroy();
  }
  return { rows: written, capped, format, ...(stopped ? { stopped } : {}), ...(error ? { error } : {}), ms: Date.now() - started };
}
