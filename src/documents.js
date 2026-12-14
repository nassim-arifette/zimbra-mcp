// Text of attachments that the assistant can't read as they are: PDF, Word, Excel, PowerPoint and
// their LibreOffice equivalents. Office files are zip archives of XML, read here with Node's zlib.
import zlib from "node:zlib";

const KINDS = {
  pdf: [/\.pdf$/i, /^application\/pdf$/i],
  docx: [/\.(docx|docm|dotx)$/i, /wordprocessingml\.(document|template)/i],
  xlsx: [/\.(xlsx|xlsm|xltx)$/i, /spreadsheetml\.(sheet|template)/i],
  pptx: [/\.(pptx|pptm|ppsx|potx)$/i, /presentationml\.(presentation|slideshow|template)/i],
  odt: [/\.(odt|ott)$/i, /opendocument\.text/i],
  ods: [/\.(ods|ots)$/i, /opendocument\.spreadsheet/i],
  odp: [/\.(odp|otp)$/i, /opendocument\.presentation/i],
};

/** Which readable document type a file is, from its name first, then its content type; or null. */
export function documentKind(contentType = "", filename = "") {
  const kinds = Object.keys(KINDS);
  return kinds.find((k) => KINDS[k][0].test(filename)) ?? kinds.find((k) => KINDS[k][1].test(contentType)) ?? null;
}

/** The document's text ("" if it has none). Throws on damaged or encrypted files. */
export async function documentText(kind, data) {
  if (kind === "pdf") return pdfText(data);
  const files = unzip(data, (name) => WANTED[kind](name));
  if (kind === "docx") return docxText(files);
  if (kind === "xlsx") return xlsxText(files);
  if (kind === "pptx") return pptxText(files);
  return odfText(kind, str(files.get("content.xml")));
}

async function pdfText(data) {
  const { getDocumentProxy, extractText } = await import("unpdf"); // loaded only for PDFs
  const { text } = await extractText(await getDocumentProxy(new Uint8Array(data)), { mergePages: false });
  if (!text.some((t) => t.trim())) return "";
  return text.map((t, i) => `[Page ${i + 1}]\n${t.trim()}`).join("\n\n");
}

// ---------- zip ----------
const WANTED = {
  docx: (n) => n === "word/document.xml",
  xlsx: (n) => /^xl\/(workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|styles\.xml|worksheets\/[^/]+\.xml)$/.test(n),
  pptx: (n) => /^ppt\/(presentation\.xml|_rels\/presentation\.xml\.rels|slides\/[^/]+\.xml)$/.test(n),
  odt: (n) => n === "content.xml",
  ods: (n) => n === "content.xml",
  odp: (n) => n === "content.xml",
};
const UNZIP_LIMIT = 50_000_000; // inflated bytes, against zip bombs

/** The wanted files of a zip archive, by name. */
function unzip(buf, want) {
  // Office's own format for encrypted documents (and for old .doc/.xls/.ppt) isn't a zip
  if (buf.length > 8 && buf.readUInt32BE(0) === 0xd0cf11e0) throw new Error("the file is password-protected or in an old Office format");
  let eocd = -1; // end of central directory record, in the last 64 KB
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("not a valid Office file");
  const files = new Map();
  let total = 0;
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = buf.readUInt16LE(eocd + 10); n > 0; n--) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("damaged file");
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const local = buf.readUInt32LE(p + 42);
    const nameLen = buf.readUInt16LE(p + 28);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
    if (!want(name)) continue;
    if (flags & 1) throw new Error("the file is password-protected");
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + size);
    let data = null;
    try {
      if (method === 0) data = raw;
      else if (method === 8) data = zlib.inflateRawSync(raw, { maxOutputLength: Math.max(1, UNZIP_LIMIT - total) });
    } catch (e) {
      throw new Error(e.code === "ERR_BUFFER_TOO_LARGE" ? "the document is too large to read" : "damaged file");
    }
    if (!data) continue;
    total += data.length;
    files.set(name, data);
  }
  return files;
}

// ---------- XML helpers ----------
const str = (b) => (b ? b.toString("utf8") : "");
const ENTITIES = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };
function xmlDecode(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => {
    if (e[0] !== "#") return ENTITIES[e] ?? m;
    const cp = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
  });
}
const attr = (tag, name) => {
  const v = new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];
  return v == null ? undefined : xmlDecode(v);
};
const tidy = (s) => s.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();

/**
 * Text of runs (<w:t>, <a:t>) with paragraph, line, tab and table-cell breaks. A bare <w:tab/> is a
 * tab character; tab stop definitions (<w:tab w:pos=…/>) have attributes and are skipped.
 */
function runsText(xml, ns) {
  const re = new RegExp(`<${ns}:t(?:\\s[^>]*)?>([^<]*)</${ns}:t>|<${ns}:(tab)/>|<${ns}:(br|cr)\\b[^>]*/>|</${ns}:(p|tc|tr)>`, "g");
  let out = "";
  for (const m of xml.matchAll(re)) {
    if (m[1] !== undefined) out += xmlDecode(m[1]);
    else if (m[2]) out += "\t";
    else if (m[3]) out += "\n";
    else if (m[4] === "p") out += "\n";
    else if (m[4] === "tc") out = `${out.replace(/\n+$/, "")}\t`; // a cell's paragraphs end with a tab
    else out = `${out.replace(/\t$/, "")}\n`; // end of a table row
  }
  return tidy(out);
}

// ---------- Word, PowerPoint ----------
const docxText = (files) => runsText(str(files.get("word/document.xml")), "w");

/** Relationship id -> target path, resolved from the archive root. */
function relTargets(files, relsPath, dir) {
  return new Map(
    [...str(files.get(relsPath)).matchAll(/<Relationship\b[^>]*>/g)].map(([t]) => {
      const target = attr(t, "Target") ?? "";
      return [attr(t, "Id"), target.startsWith("/") ? target.slice(1) : `${dir}/${target}`];
    }),
  );
}

function pptxText(files) {
  const rels = relTargets(files, "ppt/_rels/presentation.xml.rels", "ppt");
  let slides = [...str(files.get("ppt/presentation.xml")).matchAll(/<p:sldId\b[^>]*>/g)].map(([t]) => rels.get(attr(t, "r:id"))).filter((s) => files.has(s));
  if (!slides.length) {
    const num = (n) => Number(/(\d+)\.xml$/.exec(n)?.[1] ?? 0);
    slides = [...files.keys()].filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort((a, b) => num(a) - num(b));
  }
  const parts = slides.map((s, i) => [i + 1, runsText(str(files.get(s)), "a")]).filter(([, t]) => t);
  return parts.map(([n, t]) => `[Slide ${n}]\n${t}`).join("\n\n");
}

// ---------- Excel ----------
const colIndex = (ref) => [...(/^[A-Z]+/.exec(ref)?.[0] ?? "")].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;

/** For each cell style index: does it display a date? */
function dateStyles(xml) {
  const custom = new Map([...xml.matchAll(/<numFmt\b[^>]*>/g)].map(([t]) => [attr(t, "numFmtId"), attr(t, "formatCode") ?? ""]));
  const xfs = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(xml)?.[1] ?? "";
  return [...xfs.matchAll(/<xf\b[^>]*>/g)].map(([t]) => {
    const id = Number(attr(t, "numFmtId"));
    const code = custom.get(String(id));
    if (code != null) return /[dyh]/i.test(code.replace(/"[^"]*"|\[[^\]]*\]|\\./g, ""));
    return (id >= 14 && id <= 22) || (id >= 45 && id <= 47);
  });
}

function excelDate(serial) {
  const d = new Date(Math.round((serial - 25569) * 86_400_000)); // days since 1899-12-30
  if (Number.isNaN(d.getTime())) return String(serial);
  return Number.isInteger(serial) ? d.toISOString().slice(0, 10) : d.toISOString().slice(0, 16).replace("T", " ");
}

const runs = (xml) => [...xml.matchAll(/<t(?:\s[^>]*)?>([^<]*)<\/t>/g)].map((m) => xmlDecode(m[1])).join("");

function xlsxText(files) {
  const shared = [...str(files.get("xl/sharedStrings.xml")).matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => runs(m[1]));
  const isDate = dateStyles(str(files.get("xl/styles.xml")));
  const rels = relTargets(files, "xl/_rels/workbook.xml.rels", "xl");
  const sheets = [...str(files.get("xl/workbook.xml")).matchAll(/<sheet\b[^>]*>/g)].map(([t]) => ({ name: attr(t, "name"), path: rels.get(attr(t, "r:id")) }));
  const out = [];
  for (const { name, path } of sheets) {
    const rows = [];
    for (const [, row] of str(files.get(path)).matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells = [];
      for (const [, a, body = ""] of row.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const type = attr(a, "t");
        const raw = /<v>([^<]*)<\/v>/.exec(body)?.[1];
        let v;
        if (type === "s") v = shared[Number(raw)];
        else if (type === "inlineStr") v = runs(body);
        else if (type === "b") v = raw === "1" ? "TRUE" : "FALSE";
        else if (raw != null) v = !type && isDate[Number(attr(a, "s") ?? 0)] ? excelDate(Number(raw)) : xmlDecode(raw);
        if (v == null || v === "") continue;
        const ref = attr(a, "r");
        const col = ref ? colIndex(ref) : cells.length;
        cells[col >= 0 && col < cells.length + 100 ? col : cells.length] = v.replace(/\s*[\t\r\n]+\s*/g, " ");
      }
      if (cells.length) rows.push(Array.from(cells, (c) => c ?? "").join("\t"));
    }
    if (rows.length) out.push(`[Sheet: ${name}]\n${rows.join("\n")}`);
  }
  return out.join("\n\n");
}

// ---------- LibreOffice (OpenDocument) ----------
function odfText(kind, xml) {
  let out = "";
  let inText = 0; // inside a paragraph or heading: only there is text content
  let slide = 0;
  const cells = []; // start offset and repeat count of open table cells
  for (const [, close, tag, attrs, selfClose, text] of xml.matchAll(/<(\/?)([\w.-]+:[\w.-]+)([^>]*?)(\/?)>|([^<]+)/g)) {
    if (text !== undefined) {
      if (inText) out += xmlDecode(text).replace(/\s+/g, " ");
      continue;
    }
    if (tag === "text:p" || tag === "text:h") {
      if (close) {
        inText--;
        out += "\n";
      } else if (!selfClose) inText++;
      else out += "\n";
    } else if (tag === "text:s" && !close) out += " ".repeat(Math.min(100, Number(attr(attrs, "text:c") ?? 1)));
    else if (tag === "text:tab" && !close) out += "\t";
    else if (tag === "text:line-break" && !close) out += "\n";
    else if (tag === "draw:page" && !close && kind === "odp") out += `\n[Slide ${++slide}]\n`;
    else if (tag === "table:table" && !close && kind === "ods") out += `\n[Sheet: ${attr(attrs, "table:name") ?? ""}]\n`;
    else if (tag === "table:table-cell" || tag === "table:covered-table-cell") {
      const repeat = Math.min(Number(attr(attrs, "table:number-columns-repeated") ?? 1), 50);
      if (!close) cells.push([out.length, repeat]);
      if (close || selfClose) {
        const [start, n] = cells.pop() ?? [out.length, 1];
        const cell = out.slice(start).replace(/\s*\n\s*/g, " ").trim();
        out = out.slice(0, start) + (cell ? `${cell}\t`.repeat(n) : "\t");
      }
    } else if (tag === "table:table-row" && (close || selfClose)) out = `${out.replace(/\t+$/, "")}\n`;
  }
  return tidy(out);
}
