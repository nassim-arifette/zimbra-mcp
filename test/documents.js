// Text extraction from attachments, offline: builds small Word, Excel, PowerPoint, LibreOffice and
// PDF files and checks their text. Usage: node test/documents.js
import zlib from "node:zlib";
import { documentKind, documentText } from "../src/documents.js";

/** A zip archive of [name, content] entries (deflated). */
function zip(entries, { encrypted = false } = {}) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of entries) {
    const data = Buffer.from(content);
    const comp = zlib.deflateRawSync(data);
    const n = Buffer.from(name);
    const crc = zlib.crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(encrypted ? 1 : 0, 6);
    lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(n.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(encrypted ? 1 : 0, 8);
    ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(n.length, 28);
    ch.writeUInt32LE(offset, 42);
    locals.push(lh, n, comp);
    centrals.push(ch, n);
    offset += 30 + n.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

/** A PDF with one line of text per page. */
function pdf(pages) {
  const objs = ["<< /Type /Catalog /Pages 2 0 R >>", `<< /Type /Pages /Kids [${pages.map((_, i) => `${3 + i * 2} 0 R`).join(" ")}] /Count ${pages.length} >>`];
  const font = 3 + pages.length * 2;
  pages.forEach((t, i) => {
    const s = `BT /F1 14 Tf 72 760 Td (${t}) Tj ET`;
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${4 + i * 2} 0 R >>`);
    objs.push(`<< /Length ${s.length} >>\nstream\n${s}\nendstream`);
  });
  objs.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  let out = "%PDF-1.4\n";
  const offsets = objs.map((o, i) => {
    const at = out.length;
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
    return at;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

const docx = zip([
  [
    "word/document.xml",
    `<w:document><w:body>
<w:p><w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr><w:r><w:t>Convention de stage</w:t></w:r></w:p>
<w:p><w:r><w:t xml:space="preserve">Nom :</w:t></w:r><w:r><w:tab/><w:t>Dupont &amp; Co &#233;t&#xE9;</w:t></w:r><w:r><w:br/><w:t>Ligne 2</w:t></w:r></w:p>
<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Début</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Fin</w:t></w:r></w:p></w:tc></w:tr>
<w:tr><w:tc><w:p><w:r><w:t>01/02/2027</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>30/06/2027</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
<w:p><w:del><w:r><w:delText>deleted</w:delText></w:r></w:del><w:r><w:t>End</w:t></w:r></w:p></w:body></w:document>`,
  ],
]);
const xlsx = zip([
  ["xl/workbook.xml", `<workbook><sheets><sheet name="Budget &amp; dates" sheetId="1" r:id="rId2"/><sheet name="Empty" sheetId="2" r:id="rId3"/></sheets></workbook>`],
  ["xl/_rels/workbook.xml.rels", `<Relationships><Relationship Id="rId2" Target="worksheets/sheet1.xml"/><Relationship Id="rId3" Target="/xl/worksheets/sheet2.xml"/></Relationships>`],
  ["xl/sharedStrings.xml", `<sst><si><t>Item</t></si><si><t>Amount</t></si><si><r><t>Monthly</t></r><r><t xml:space="preserve"> rent</t></r></si><si><t>Date</t></si></sst>`],
  ["xl/styles.xml", `<styleSheet><numFmts><numFmt numFmtId="164" formatCode="dd/mm/yyyy"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="164"/><xf numFmtId="4"/><xf numFmtId="22"/></cellXfs></styleSheet>`],
  [
    "xl/worksheets/sheet1.xml",
    `<worksheet><sheetData>
<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>3</v></c></row>
<row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2" s="2"><v>650.5</v></c><c r="C2" s="1"><v>46419</v></c><c r="D2" s="3"><v>46419.5</v></c></row>
<row r="3"><c r="A3" t="inlineStr"><is><t>Total</t></is></c><c r="B3"><f>SUM(B2)</f><v>650.5</v></c><c r="D3" t="b"><v>1</v></c><c r="E3"/></row>
</sheetData></worksheet>`,
  ],
  ["xl/worksheets/sheet2.xml", `<worksheet><sheetData/></worksheet>`],
]);
const pptx = zip([
  ["ppt/presentation.xml", `<p:presentation><p:sldIdLst><p:sldId id="256" r:id="rId9"/><p:sldId id="257" r:id="rId8"/></p:sldIdLst></p:presentation>`],
  ["ppt/_rels/presentation.xml.rels", `<Relationships><Relationship Id="rId8" Target="slides/slide1.xml"/><Relationship Id="rId9" Target="slides/slide2.xml"/></Relationships>`],
  ["ppt/slides/slide1.xml", `<p:sld><a:p><a:r><a:t>Second (file slide1)</a:t></a:r></a:p></p:sld>`],
  ["ppt/slides/slide2.xml", `<p:sld><a:p><a:pPr><a:tabLst><a:tab pos="1"/></a:tabLst></a:pPr><a:r><a:t>Title</a:t></a:r></a:p><a:p><a:r><a:t>Point A</a:t></a:r><a:br/><a:r><a:t>more</a:t></a:r></a:p></p:sld>`],
]);
const odt = zip([
  [
    "content.xml",
    `<?xml version="1.0"?><office:document-content><office:body><office:text>
<text:h text:outline-level="1">Minutes</text:h>
<text:p>Hello<text:s text:c="3"/>to <text:span>all</text:span>,<text:tab/>end<text:line-break/>new line</text:p>
<text:p/>
<table:table table:name="T1"><table:table-row><table:table-cell><text:p>a1</text:p></table:table-cell><table:table-cell><text:p>b1</text:p><text:p>more b1</text:p></table:table-cell></table:table-row></table:table>
</office:text></office:body></office:document-content>`,
  ],
]);
const ods = zip([
  [
    "content.xml",
    `<office:document-content><office:body><office:spreadsheet>
<table:table table:name="Sheet1"><table:table-row><table:table-cell><text:p>Name</text:p></table:table-cell><table:table-cell table:number-columns-repeated="2"><text:p>x</text:p></table:table-cell><table:table-cell table:number-columns-repeated="16380"/></table:table-row>
<table:table-row table:number-rows-repeated="1048570"><table:table-cell table:number-columns-repeated="16384"/></table:table-row></table:table>
<table:table table:name="Sheet2"><table:table-row><table:table-cell/><table:table-cell><text:p>3,5</text:p></table:table-cell></table:table-row></table:table>
</office:spreadsheet></office:body></office:document-content>`,
  ],
]);
const odp = zip([
  [
    "content.xml",
    `<office:document-content><office:body><office:presentation>
<draw:page draw:name="p1"><draw:frame><draw:text-box><text:p>Intro</text:p></draw:text-box></draw:frame></draw:page>
<draw:page draw:name="p2"><draw:frame><draw:text-box><text:p>Plan</text:p><text:list><text:list-item><text:p>Item 1</text:p></text:list-item></text:list></draw:text-box></draw:frame></draw:page>
</office:presentation></office:body></office:document-content>`,
  ],
]);

let failed = 0;
const check = (ok, msg) => {
  console.log(ok ? "✓" : "✗", msg);
  if (!ok) failed++;
};
const cases = [
  ["contract.docx", "application/octet-stream", docx, "Convention de stage\nNom :\tDupont & Co été\nLigne 2\nDébut\tFin\n01/02/2027\t30/06/2027\nEnd"],
  ["budget.xlsx", "", xlsx, "[Sheet: Budget & dates]\nItem\tAmount\tDate\nMonthly rent\t650.5\t2027-02-01\t2027-02-01 12:00\nTotal\t650.5\t\tTRUE"],
  ["slides", "application/vnd.openxmlformats-officedocument.presentationml.presentation", pptx, "[Slide 1]\nTitle\nPoint A\nmore\n\n[Slide 2]\nSecond (file slide1)"],
  ["minutes.odt", "", odt, "Minutes\nHello   to all,\tend\nnew line\n\na1\tb1 more b1"],
  ["sheet.ods", "", ods, "[Sheet: Sheet1]\nName\tx\tx\n\n[Sheet: Sheet2]\n\t3,5"],
  ["talk.odp", "", odp, "[Slide 1]\nIntro\n\n[Slide 2]\nPlan\nItem 1"],
  ["invoice.pdf", "application/pdf", pdf(["Invoice 42, total 123,45 EUR.", "Due 15/01/2027."]), "[Page 1]\nInvoice 42, total 123,45 EUR.\n\n[Page 2]\nDue 15/01/2027."],
  ["scan.pdf", "application/pdf", pdf([""]), ""],
];
for (const [name, ct, data, want] of cases) {
  const kind = documentKind(ct, name);
  const got = await documentText(kind, data);
  check(got === want, `${name} (${kind})${got === want ? "" : `\n  got:  ${JSON.stringify(got)}\n  want: ${JSON.stringify(want)}`}`);
}
const errors = [
  ["zip bomb", "docx", zip([["word/document.xml", `<w:t>${"A".repeat(60_000_000)}</w:t>`]]), /too large/],
  ["encrypted zip entry", "docx", zip([["word/document.xml", "<w:t>x</w:t>"]], { encrypted: true }), /password/],
  ["encrypted Office file", "docx", Buffer.concat([Buffer.from("d0cf11e0a1b11ae1", "hex"), Buffer.alloc(600)]), /password-protected or in an old Office format/],
  ["not a zip", "xlsx", Buffer.from("definitely not a zip file, just some text"), /not a valid Office file/],
  ["truncated", "xlsx", xlsx.subarray(0, 200), /not a valid Office file/],
];
for (const [label, kind, data, re] of errors) {
  let msg = "no error";
  try {
    await documentText(kind, data);
  } catch (e) {
    msg = e.message;
  }
  check(re.test(msg), `${label} refused: ${msg}`);
}
const kinds = [["a.DOCX", ""], ["b", "application/pdf"], ["old.doc", "application/msword"], ["c.bin", "application/octet-stream"], ["d", "application/vnd.oasis.opendocument.text"]].map(([n, ct]) => documentKind(ct, n));
check(JSON.stringify(kinds) === JSON.stringify(["docx", "pdf", null, null, "odt"]), `file types recognized: ${JSON.stringify(kinds)}`);
if (failed) process.exit(1);
console.log("\nAll document checks passed");
