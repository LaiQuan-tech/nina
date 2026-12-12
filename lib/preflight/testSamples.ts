// 測試用：程式化合成預檢樣本（沒有真實客戶檔可用）。只給單元測試與 scripts/writePreflightSamples.ts 用。
import * as zlib from "node:zlib";
import { deflateRawSync, deflateSync } from "node:zlib";
import { PDFDocument, PDFName } from "pdf-lib";

const MM = 72 / 25.4;

/**
 * 合成一份「Illustrator 存的 PDF 相容 .ai」：
 *   CreatorTool=Adobe Illustrator 27.0、成品 90×54mm、出血 1mm（不足）、
 *   未嵌入 TrueType「MingLiU」與未嵌入標準 Type1「Helvetica」（無 FontDescriptor）、
 *   已嵌入 Type1（有 FontFile3，不應被列出）、Type3（應略過）、
 *   DeviceRGB 影像 XObject、Separation 特別色「PANTONE 186 C」、內容用 CMYK k 運算子。
 */
export async function buildIllustratorPdf(opts: { bleedMm?: number; trimMm?: { w: number; h: number }; withTrim?: boolean } = {}) {
  const bleed = opts.bleedMm ?? 1;
  const trimW = (opts.trimMm?.w ?? 90) * MM;
  const trimH = (opts.trimMm?.h ?? 54) * MM;
  const b = bleed * MM;
  const doc = await PDFDocument.create({ updateMetadata: false });
  const ctx = doc.context;
  const page = doc.addPage([trimW + 2 * b, trimH + 2 * b]);
  if (opts.withTrim !== false) {
    page.node.set(PDFName.of("TrimBox"), ctx.obj([b, b, b + trimW, b + trimH]));
    page.node.set(PDFName.of("BleedBox"), ctx.obj([0, 0, trimW + 2 * b, trimH + 2 * b]));
  }

  const unembeddedTT = ctx.register(
    ctx.obj({
      Type: "Font",
      Subtype: "TrueType",
      BaseFont: "MingLiU",
      FontDescriptor: ctx.register(ctx.obj({ Type: "FontDescriptor", FontName: "MingLiU", Flags: 32 })),
    })
  );
  const unembeddedStd = ctx.register(ctx.obj({ Type: "Font", Subtype: "Type1", BaseFont: "Helvetica" }));
  const fontFile = ctx.register(ctx.stream(new Uint8Array([1, 2, 3]), { Subtype: "Type1C" }));
  const embedded = ctx.register(
    ctx.obj({
      Type: "Font",
      Subtype: "Type1",
      BaseFont: "ABCDEF+MyriadPro-Regular",
      FontDescriptor: ctx.register(ctx.obj({ Type: "FontDescriptor", FontName: "ABCDEF+MyriadPro-Regular", FontFile3: fontFile })),
    })
  );
  const type3 = ctx.register(ctx.obj({ Type: "Font", Subtype: "Type3", FontDescriptor: ctx.register(ctx.obj({ Type: "FontDescriptor" })) }));

  const rgbImage = ctx.register(
    ctx.stream(new Uint8Array([255, 0, 0]), { Type: "XObject", Subtype: "Image", Width: 1, Height: 1, ColorSpace: "DeviceRGB", BitsPerComponent: 8 })
  );
  const tint = ctx.register(ctx.obj({ FunctionType: 2, Domain: [0, 1], C0: [0, 0, 0, 0], C1: [1, 0.8, 0, 0], N: 1 }));
  const spot = ctx.obj([PDFName.of("Separation"), PDFName.of("PANTONE 186 C"), PDFName.of("DeviceCMYK"), tint]);

  page.node.set(
    PDFName.of("Resources"),
    ctx.obj({
      Font: { F1: unembeddedTT, F2: unembeddedStd, F3: embedded, F4: type3 },
      XObject: { Im1: rgbImage },
      ColorSpace: { CS0: spot },
    })
  );
  const content = "q 0 0 0 1 k 0 0 10 10 re f /CS0 cs 1 scn 0 0 5 5 re f Q q 10 0 0 10 0 0 cm /Im1 Do Q BT /F1 12 Tf (Hi) Tj ET";
  page.node.set(PDFName.of("Contents"), ctx.register(ctx.flateStream(content)));

  const xmp =
    '<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
    '<rdf:Description xmlns:xmp="http://ns.adobe.com/xap/1.0/"><xmp:CreatorTool>Adobe Illustrator 27.0 (Windows)</xmp:CreatorTool></rdf:Description>' +
    '</rdf:RDF></x:xmpmeta><?xpacket end="w"?>';
  doc.catalog.set(PDFName.of("Metadata"), ctx.register(ctx.stream(xmp, { Type: "Metadata", Subtype: "XML" })));
  doc.setCreator("Adobe Illustrator 27.0");
  return doc.save({ useObjectStreams: true });
}

/** 乾淨的 CMYK PDF：無字體、無 RGB、出血 3mm、有 TrimBox。 */
export async function buildCleanPdf() {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const ctx = doc.context;
  const b = 3 * MM;
  const w = 90 * MM;
  const h = 54 * MM;
  const page = doc.addPage([w + 2 * b, h + 2 * b]);
  page.node.set(PDFName.of("TrimBox"), ctx.obj([b, b, b + w, b + h]));
  page.node.set(PDFName.of("Contents"), ctx.register(ctx.flateStream("0 0 0 1 k 0 0 10 10 re f")));
  doc.setCreator("Adobe Illustrator 28.1 (Macintosh)");
  return doc.save({ useObjectStreams: false });
}

/** 舊版（非 PDF 相容）的 PostScript .ai。 */
export function buildLegacyAi(): Uint8Array {
  const text =
    "%!PS-Adobe-3.0 EPSF-3.0\r\n%%Creator: Adobe Illustrator(R) 8.0\r\n%%Title: legacy.ai\r\n%%BoundingBox: 0 0 255 153\r\n%%EndComments\r\n" +
    "%%BeginProlog\r\n%%EndProlog\r\n%%BeginSetup\r\n%%EndSetup\r\n0 0 0 1 k\r\n%%Trailer\r\n%%EOF\r\n";
  return new Uint8Array(Buffer.from(text, "latin1"));
}

/** RIFF 檔：form type 'CDR' + 版本字元，後面接一個 vrsn chunk。 */
export function buildRiffCdr(versionChar: string): Uint8Array {
  const body = Buffer.concat([Buffer.from(`CDR${versionChar}`, "latin1"), Buffer.from("vrsn", "latin1"), u32(2), Buffer.from([0x6c, 0x06])]);
  return new Uint8Array(Buffer.concat([Buffer.from("RIFF", "latin1"), u32(body.length), body]));
}

function u16(n: number) {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n);
  return b;
}
function u32(n: number) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0);
  return b;
}

export type ZipSpec = { name: string; data: Uint8Array; store?: boolean; declaredSize?: number };

/** 手寫 ZIP（local headers + central directory + EOCD）。CRC 用 zlib.crc32（Node 22+；沒有就填 0，讀取器不驗 CRC）。 */
export function buildZip(specs: ZipSpec[]): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const s of specs) {
    const name = Buffer.from(s.name, "utf8");
    const method = s.store ? 0 : 8;
    const comp = s.store ? Buffer.from(s.data) : deflateRawSync(s.data);
    const size = s.declaredSize ?? s.data.length;
    const crcFn = (zlib as unknown as { crc32?: (d: Uint8Array) => number }).crc32;
    const crc = crcFn ? crcFn(s.data) : 0;
    const local = Buffer.concat([
      u32(0x04034b50), u16(20), u16(0x0800), u16(method), u16(0), u16(0), u32(crc),
      u32(comp.length), u32(size), u16(name.length), u16(0), name, comp,
    ]);
    const central = Buffer.concat([
      u32(0x02014b50), u16(20), u16(20), u16(0x0800), u16(method), u16(0), u16(0), u32(crc),
      u32(comp.length), u32(size), u16(name.length), u16(0), u16(0), u16(0), u16(0), u32(0), u32(offset), name,
    ]);
    locals.push(local);
    centrals.push(central);
    offset += local.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.concat([u32(0x06054b50), u16(0), u16(0), u16(specs.length), u16(specs.length), u32(cd.length), u32(offset), u16(0)]);
  return new Uint8Array(Buffer.concat([...locals, cd, eocd]));
}

/** ZIP 版 CDR（X4+ 結構）：content/riffData.cdr（RIFF....CDRH = X7）＋ previews/thumbnail.png。 */
export function buildZipCdr(png: Uint8Array, versionChar = "H"): Uint8Array {
  return buildZip([
    { name: "mimetype", data: Buffer.from("application/vnd.corel-draw"), store: true },
    { name: "content/riffData.cdr", data: buildRiffCdr(versionChar) },
    { name: "previews/thumbnail.png", data: png, store: true },
    { name: "META-INF/metadata.xml", data: Buffer.from("<x/>") },
  ]);
}

/** PDF 內含一支高壓縮比的物件串流（zip bomb）：解開會超過安全上限。 */
export function buildObjStmBombPdf(uncompressedBytes = 40 * 1024 * 1024): Uint8Array {
  const bomb = deflateSync(Buffer.alloc(uncompressedBytes, 0x20));
  const head = Buffer.from(
    `%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n` +
      `3 0 obj\n<< /Type /ObjStm /N 1 /First 4 /Filter /FlateDecode /Length ${bomb.length} >>\nstream\n`,
    "latin1"
  );
  const tail = Buffer.from(`\nendstream\nendobj\ntrailer\n<< /Root 1 0 R /Size 4 >>\n%%EOF\n`, "latin1");
  return new Uint8Array(Buffer.concat([head, bomb, tail]));
}

/**
 * CS 以後「沒勾建立 PDF 相容檔案」的 .ai：檔頭是 %PDF，但只有一張 Illustrator 佔位頁。
 * 佔位文字被拆成多段 TJ／十六進位字串（測試穩健性）；頁面上還放了未嵌入字體與 RGB 色，確認不會被拿來誤報。
 * compressed=false 時內容串流不壓縮（測原始 bytes 直接比對的路徑）。
 */
export async function buildNoPdfContentAi(opts: { compressed?: boolean } = {}) {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const ctx = doc.context;
  const page = doc.addPage([612, 792]);
  const font = ctx.register(ctx.obj({ Type: "Font", Subtype: "Type1", BaseFont: "Helvetica" }));
  const priv = ctx.register(ctx.stream(new Uint8Array([0x25, 0x41, 0x49]), {}));
  page.node.set(PDFName.of("Resources"), ctx.obj({ Font: { F1: font } }));
  page.node.set(
    PDFName.of("PieceInfo"),
    ctx.obj({ Illustrator: { Private: { AIPrivateData1: priv, NumBlock: 1 } } })
  );
  const content =
    "1 0 0 rg BT /F1 10 Tf 30 700 Td [(This is an Adobe\\256 Illustrator\\256 File that was saved with)-12(out PDF Con)] TJ <74656E742E> Tj " +
    "0 -14 Td (To place or open this file in other applications, it should be re-saved from) Tj " +
    '0 -14 Td (Adobe Illustrator with the "Create PDF Compatible File" option turned on.) Tj ET';
  page.node.set(PDFName.of("Contents"), ctx.register(opts.compressed === false ? ctx.stream(content) : ctx.flateStream(content)));
  doc.setCreator("Adobe Illustrator 27.0 (Windows)");
  return doc.save({ useObjectStreams: true });
}

/** 一個只有單一串流物件的極簡 PDF（給安全閘測試用）：dictBody 是串流字典內容，data 是資料區。 */
export function buildPdfWithStream(dictBody: string, data: Uint8Array): Uint8Array {
  const head = Buffer.from(
    `%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n` +
      `3 0 obj\n<< ${dictBody} /Length ${data.length} >>\nstream\n`,
    "latin1"
  );
  const tail = Buffer.from(`\nendstream\nendobj\ntrailer\n<< /Root 1 0 R /Size 4 >>\n%%EOF\n`, "latin1");
  return new Uint8Array(Buffer.concat([head, Buffer.from(data), tail]));
}

/** 高壓縮比的 Flate 資料（解開 uncompressedBytes 個空白）。 */
export function flateBomb(uncompressedBytes = 64 * 1024 * 1024): Uint8Array {
  return new Uint8Array(deflateSync(Buffer.alloc(uncompressedBytes, 0x20)));
}

/**
 * 複查的 PoC 手法：合法 Flate ObjStm（物件 1）裡藏物件 7＝/ObjStm（原始 bytes 看不到）；頂層放一個落單的 `(`
 * 讓詞法掃描器把後面當字串，而 pdf-lib 會跳過垃圾繼續解析；物件 8 用 `/Type 7 0 R` 間接指向 ObjStm、
 * 資料是 ASCIIHex＋Flate 炸彈。streamEol 可改成 " \r\n" 等變體（兩邊資料起點判斷不同）。
 */
export function buildIndirectTypeBombPdf(opts: { uncompressedBytes?: number; streamEol?: string } = {}): Uint8Array {
  const out = opts.uncompressedBytes ?? 64 * 1024 * 1024;
  const eol = opts.streamEol ?? "\n";
  const osBody = deflateSync(Buffer.from("7 0 /ObjStm "));
  const bombHex = Buffer.from(deflateSync(Buffer.alloc(out)).toString("hex").toUpperCase() + ">");
  return new Uint8Array(
    Buffer.concat([
      Buffer.from(`%PDF-1.5\n1 0 obj\n<< /Type /ObjStm /N 1 /First 4 /Filter /FlateDecode /Length ${osBody.length} >>\nstream\n`),
      osBody,
      Buffer.from(`\nendstream\nendobj\n(\n8 0 obj\n<< /Type 7 0 R /Filter [/ASCIIHexDecode /FlateDecode] /Length ${bombHex.length} >>\nstream${eol}`),
      bombHex,
      Buffer.from("\nendstream\nendobj\n"),
    ])
  );
}

/** 物件串流裡塞一個巨大的數字陣列（解出 decodedBytes）：測 pdf-lib 建物件時的記憶體放大。 */
export function buildNumberArrayObjStmPdf(decodedBytes: number): Uint8Array {
  const body = Buffer.concat([Buffer.from("9 0 ["), Buffer.alloc(Math.max(0, decodedBytes - 7), "0 "), Buffer.from("]")]);
  const c = deflateSync(body);
  return new Uint8Array(
    Buffer.concat([
      Buffer.from(`%PDF-1.5\n1 0 obj\n<< /Type /ObjStm /N 1 /First 4 /Filter /FlateDecode /Length ${c.length} >>\nstream\n`),
      c,
      Buffer.from("\nendstream\nendobj\n"),
    ])
  );
}

export type StructureKind = "a1" | "dict" | "dd" | "badobjs" | "mixed";

/**
 * 複查 amp2／amp3 的結構放大樣本（未壓縮）：
 *   a1＝`[0]`×n、dict＝`<<>>`×n、dd＝`<</a<<>>>>`×n（每單位 2 個 `<<`）、badobjs＝n 個無效物件 `N 0 obj ) endobj`、
 *   mixed＝`[0]`×n＋`<<>>`×n/2.5＋n/5 個無效物件（三種各自擦邊、加總測加權上限）。
 */
export function buildStructurePdf(kind: StructureKind, n: number): Uint8Array {
  const unit: Record<string, string> = { a1: "[0]", dict: "<<>>", dd: "<</a<<>>>>" };
  const badObjs = (count: number, from = 10) => {
    const p: string[] = [];
    for (let k = from; k < from + count; k++) p.push(`${k} 0 obj\n)\nendobj\n`);
    return p.join("");
  };
  let body: string;
  if (kind === "badobjs") body = badObjs(n);
  else if (kind === "mixed") body = `4 0 obj\n[${"[0]".repeat(n)}${"<<>>".repeat(Math.floor(n / 2.5))}]\nendobj\n${badObjs(Math.floor(n / 5))}`;
  else body = `4 0 obj\n[${unit[kind].repeat(n)}]\nendobj\n`;
  return new Uint8Array(
    Buffer.from(
      `%PDF-1.4\n1 0 obj\n<</Type/Catalog/Pages 3 0 R>>\nendobj\n3 0 obj\n<</Type/Pages/Kids[]/Count 0>>\nendobj\n${body}trailer\n<</Root 1 0 R>>\n%%EOF`,
      "latin1"
    )
  );
}

/** 物件串流裡放 `[0]`×n（原始 bytes 看不到，解開後才有）。 */
export function buildObjStmArraysPdf(n: number): Uint8Array {
  const body = Buffer.from(`9 0 [${"[0]".repeat(n)}]`);
  const c = deflateSync(body);
  return new Uint8Array(
    Buffer.concat([
      Buffer.from(`%PDF-1.5\n1 0 obj\n<< /Type /ObjStm /N 1 /First 4 /Filter /FlateDecode /Length ${c.length} >>\nstream\n`),
      c,
      Buffer.from("\nendstream\nendobj\n"),
    ])
  );
}
