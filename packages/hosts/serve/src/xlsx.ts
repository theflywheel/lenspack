import { type DeflateRaw, createDeflateRaw, deflateRawSync } from "node:zlib";

// A spreadsheet written as it is read: an .xlsx is a zip of XML parts, and the one large part (the
// sheet) is deflated as rows arrive, so a file of a million rows never sits in memory. No zip64:
// a file stops growing well before 4 GiB (writer.full), and Excel stops at 1,048,576 rows anyway.

/** Rows a sheet holds, the header row included. */
export const XLSX_MAX_ROWS = 1_048_576;
/** Excel's longest text in a cell. */
const CELL_CHARS = 32_767;
/** Past this many bytes of sheet XML (or of file), no more rows are taken: zip without zip64 counts to 4 GiB. */
const MAX_BYTES = 3_500_000_000;

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf: Uint8Array, prev = 0): number {
  let c = ~prev >>> 0;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return ~c >>> 0;
}

// DOS time and date of now, as zip headers want them.
function dosTime(d = new Date()) {
  return { time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate() };
}

/** Where the bytes go: resolves once the sink can take more (a response's drain). */
export type Sink = (chunk: Buffer) => Promise<void>;

type Entry = { name: Buffer; crc: number; csize: number; usize: number; offset: number; streamed: boolean };

/** A zip written front to back: small parts whole, one large part streamed with a data descriptor. */
function zipWriter(sink: Sink) {
  const { time, date } = dosTime();
  const entries: Entry[] = [];
  let offset = 0;
  const put = async (b: Buffer) => {
    offset += b.length;
    await sink(b);
  };
  const local = (e: Entry) => {
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0);
    h.writeUInt16LE(20, 4);
    // bit 3: sizes follow the data; bit 11: the name is UTF-8.
    h.writeUInt16LE(e.streamed ? 0x0808 : 0x0800, 6);
    h.writeUInt16LE(8, 8);
    h.writeUInt16LE(time, 10);
    h.writeUInt16LE(date, 12);
    h.writeUInt32LE(e.streamed ? 0 : e.crc, 14);
    h.writeUInt32LE(e.streamed ? 0 : e.csize, 18);
    h.writeUInt32LE(e.streamed ? 0 : e.usize, 22);
    h.writeUInt16LE(e.name.length, 26);
    return Buffer.concat([h, e.name]);
  };
  return {
    get offset() {
      return offset;
    },
    /** A small part, written whole. */
    async file(name: string, text: string) {
      const raw = Buffer.from(text, "utf8");
      const data = deflateRawSync(raw);
      const e: Entry = { name: Buffer.from(name), crc: crc32(raw), csize: data.length, usize: raw.length, offset, streamed: false };
      entries.push(e);
      await put(local(e));
      await put(data);
    },
    /** A large part, deflated as it is written; end() before the next part. */
    async stream(name: string) {
      const e: Entry = { name: Buffer.from(name), crc: 0, csize: 0, usize: 0, offset, streamed: true };
      entries.push(e);
      await put(local(e));
      const deflate: DeflateRaw = createDeflateRaw({ level: 6 });
      // The deflated bytes go to the sink in order; a slow sink holds the deflater back.
      let pending: Promise<void> = Promise.resolve();
      deflate.on("data", (chunk: Buffer) => {
        e.csize += chunk.length;
        deflate.pause();
        pending = pending.then(() => put(chunk)).finally(() => deflate.resume());
      });
      const ended = new Promise<void>((resolve, reject) => {
        deflate.on("end", () => void pending.then(resolve, reject));
        deflate.on("error", reject);
      });
      return {
        get bytes() {
          return e.usize;
        },
        async write(text: string) {
          const raw = Buffer.from(text, "utf8");
          e.crc = crc32(raw, e.crc);
          e.usize += raw.length;
          if (!deflate.write(raw)) await new Promise<void>((r) => deflate.once("drain", r));
          await pending;
        },
        async end() {
          deflate.end();
          await ended;
          const d = Buffer.alloc(16);
          d.writeUInt32LE(0x08074b50, 0);
          d.writeUInt32LE(e.crc, 4);
          d.writeUInt32LE(e.csize, 8);
          d.writeUInt32LE(e.usize, 12);
          await put(d);
        },
        destroy() {
          deflate.destroy();
        },
      };
    },
    /** The central directory: the zip is complete. */
    async close() {
      const start = offset;
      const parts = entries.map((e) => {
        const h = Buffer.alloc(46);
        h.writeUInt32LE(0x02014b50, 0);
        h.writeUInt16LE(20, 4);
        h.writeUInt16LE(20, 6);
        h.writeUInt16LE(e.streamed ? 0x0808 : 0x0800, 8);
        h.writeUInt16LE(8, 10);
        h.writeUInt16LE(time, 12);
        h.writeUInt16LE(date, 14);
        h.writeUInt32LE(e.crc, 16);
        h.writeUInt32LE(e.csize, 20);
        h.writeUInt32LE(e.usize, 24);
        h.writeUInt16LE(e.name.length, 28);
        h.writeUInt32LE(e.offset, 42);
        return Buffer.concat([h, e.name]);
      });
      const dir = Buffer.concat(parts);
      const end = Buffer.alloc(22);
      end.writeUInt32LE(0x06054b50, 0);
      end.writeUInt16LE(entries.length, 8);
      end.writeUInt16LE(entries.length, 10);
      end.writeUInt32LE(dir.length, 12);
      end.writeUInt32LE(start, 16);
      await put(Buffer.concat([dir, end]));
    },
  };
}

// Characters XML 1.0 does not allow, which a source's text may still hold.
const INVALID_XML = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g;
const esc = (s: string) => s.replace(INVALID_XML, "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** One cell: a number as a number, true/false as a boolean, anything else as text (never a formula). */
function cellXml(v: unknown, style = 0): string {
  const s = style ? ` s="${style}"` : "";
  if (v === null || v === undefined) return `<c${s}/>`;
  if (typeof v === "number" && Number.isFinite(v)) return `<c${s}><v>${v}</v></c>`;
  if (typeof v === "boolean") return `<c t="b"${s}><v>${v ? 1 : 0}</v></c>`;
  const text = v instanceof Date ? v.toISOString() : typeof v === "string" ? v : typeof v === "bigint" ? v.toString() : JSON.stringify(v);
  return `<c t="inlineStr"${s}><is><t xml:space="preserve">${esc(text.slice(0, CELL_CHARS))}</t></is></c>`;
}

const rowXml = (cells: unknown[], style = 0) => `<row>${cells.map((c) => cellXml(c, style)).join("")}</row>`;

const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`;
const ROOT_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`;
const WORKBOOK_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`;
// Style 1 is the header row: bold.
const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;
const SHEET_OPEN = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><sheetData>`;
const SHEET_CLOSE = `</sheetData></worksheet>`;

// A sheet's name: at most 31 characters, none of []:*?/\.
const sheetName = (s: string) => esc(s.replace(/[[\]:*?/\\]/g, " ").trim().slice(0, 31) || "Data");

/**
 * An .xlsx streamed to a sink: header() once, rows() per page, then end() with the lines for the
 * second sheet ("About": what was exported, and whether it stopped short). full is true once the
 * sheet cannot take more rows; rows() then takes none and returns how many it took.
 */
export async function xlsxWriter(sink: Sink, o: { sheet?: string } = {}) {
  const zip = zipWriter(sink);
  await zip.file("[Content_Types].xml", CONTENT_TYPES);
  await zip.file("_rels/.rels", ROOT_RELS);
  await zip.file("xl/_rels/workbook.xml.rels", WORKBOOK_RELS);
  await zip.file("xl/styles.xml", STYLES);
  await zip.file(
    "xl/workbook.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${sheetName(o.sheet ?? "Data")}" sheetId="1" r:id="rId1"/><sheet name="About" sheetId="2" r:id="rId2"/></sheets></workbook>`,
  );
  const sheet = await zip.stream("xl/worksheets/sheet1.xml");
  await sheet.write(SHEET_OPEN);
  let rows = 0;
  const full = () => rows >= XLSX_MAX_ROWS || sheet.bytes >= MAX_BYTES || zip.offset >= MAX_BYTES;
  return {
    get full() {
      return full();
    },
    async header(labels: string[]) {
      await sheet.write(rowXml(labels, 1));
      rows++;
    },
    /** Writes rows until the sheet is full; returns how many it took. */
    async rows(page: unknown[][]): Promise<number> {
      let taken = 0;
      let chunk = "";
      for (const r of page) {
        if (full()) break;
        chunk += rowXml(r);
        rows++;
        taken++;
        // Flushed every so often, so neither the text nor the deflater's input grows with the page.
        if (chunk.length > 256_000) {
          await sheet.write(chunk);
          chunk = "";
        }
      }
      if (chunk) await sheet.write(chunk);
      return taken;
    },
    async end(about: [string, string][]) {
      await sheet.write(SHEET_CLOSE);
      await sheet.end();
      await zip.file("xl/worksheets/sheet2.xml", `${SHEET_OPEN.replace(/<sheetViews>.*<\/sheetViews>/, "")}${about.map(([k, v]) => rowXml([k, v])).join("")}${SHEET_CLOSE}`);
      await zip.close();
    },
    /** Stops without finishing the file (the reader went away). */
    destroy() {
      sheet.destroy();
    },
  };
}
