import assert from "node:assert/strict";
import test from "node:test";
import { looksLikeHtml, sniffPrintFile, sniffSiteImageMime } from "./sniff";

const b = (...parts: Array<string | number[]>) =>
  new Uint8Array(Buffer.concat(parts.map((p) => (typeof p === "string" ? Buffer.from(p, "latin1") : Buffer.from(p)))));

test("magic bytes 要符合副檔名：pdf／ai／jpg／tif／psd／cdr", () => {
  assert.equal(sniffPrintFile(b("%PDF-1.7\n..."), "pdf").ok, true);
  assert.equal(sniffPrintFile(b("garbage\n%PDF-1.4"), "pdf").ok, true, "PDF 規格允許前面有少量垃圾");
  assert.equal(sniffPrintFile(b("%PDF-1.6"), "ai").ok, true, "Illustrator 9+ 是 PDF 相容");
  assert.equal(sniffPrintFile(b("%!PS-Adobe-3.0"), "ai").ok, true, "舊版 Illustrator 是 PostScript");
  assert.equal(sniffPrintFile(b([0xff, 0xd8, 0xff, 0xe0]), "jpg").ok, true);
  assert.equal(sniffPrintFile(b([0xff, 0xd8, 0xff, 0xe1]), "jpeg").ok, true);
  assert.equal(sniffPrintFile(b([0x49, 0x49, 0x2a, 0x00]), "tif").ok, true);
  assert.equal(sniffPrintFile(b([0x4d, 0x4d, 0x00, 0x2a]), "tiff").ok, true);
  assert.equal(sniffPrintFile(b("8BPS", [0, 1]), "psd").ok, true);
  assert.equal(sniffPrintFile(b("RIFF", [0, 0, 0, 0], "CDR9vrsn"), "cdr").ok, true);
  assert.equal(sniffPrintFile(b([0x50, 0x4b, 0x03, 0x04]), "cdr").ok, true, "CorelDRAW X4+ 是 ZIP");
});

test("內容跟副檔名不符一律拒絕（jpg 改名成 pdf、pdf 改名成 psd、zip 當 tif…）", () => {
  assert.deepEqual(sniffPrintFile(b([0xff, 0xd8, 0xff, 0xe0]), "pdf"), { ok: false, reason: "mismatch" });
  assert.deepEqual(sniffPrintFile(b("%PDF-1.7"), "psd"), { ok: false, reason: "mismatch" });
  assert.deepEqual(sniffPrintFile(b([0x50, 0x4b, 0x03, 0x04]), "tif"), { ok: false, reason: "mismatch" });
  assert.deepEqual(sniffPrintFile(b("hello world"), "ai"), { ok: false, reason: "mismatch" });
  assert.deepEqual(sniffPrintFile(b("%PDF-1.7"), "exe"), { ok: false, reason: "mismatch" });
  assert.deepEqual(sniffPrintFile(new Uint8Array(0), "pdf"), { ok: false, reason: "empty" });
});

test("🔴 HTML（雲端硬碟病毒掃描確認頁、登入頁）一律拒絕，就算裡面提到 %PDF", () => {
  const drivePage = b(
    "﻿".length ? [0xef, 0xbb, 0xbf] : [],
    "  \n<!DOCTYPE html><html><head><title>Google Drive - Virus scan warning</title></head><body>%PDF-</body></html>"
  );
  assert.equal(looksLikeHtml(drivePage), true);
  assert.deepEqual(sniffPrintFile(drivePage, "pdf"), { ok: false, reason: "html" });
  assert.deepEqual(sniffPrintFile(b("<html lang=zh><body>login</body></html>"), "ai"), { ok: false, reason: "html" });
  assert.deepEqual(sniffPrintFile(b("<head><meta charset=utf-8></head>"), "jpg"), { ok: false, reason: "html" });
  assert.equal(looksLikeHtml(b("%PDF-1.7 <html>")), false, "PDF 內文出現 <html> 不算網頁");
});

test("站圖 MIME 從內容判斷：只認 JPEG／PNG／WebP", () => {
  assert.equal(sniffSiteImageMime(b([0xff, 0xd8, 0xff, 0xdb])), "image/jpeg");
  assert.equal(sniffSiteImageMime(b([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), "image/png");
  assert.equal(sniffSiteImageMime(b("RIFF", [1, 2, 3, 4], "WEBPVP8 ")), "image/webp");
  assert.equal(sniffSiteImageMime(b("GIF89a")), null);
  assert.equal(sniffSiteImageMime(b("<svg xmlns='http://www.w3.org/2000/svg'/>")), null);
});
