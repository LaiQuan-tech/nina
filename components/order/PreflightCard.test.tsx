import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import PreflightCard from "./PreflightCard";
import { preflightCardModel } from "@/lib/preflight/view";

const base = {
  v: 1,
  kind: "ai-pdf",
  app: "Adobe Illustrator",
  appVersion: "27.0",
  pages: 1,
  trimMm: { w: 90, h: 54 },
  mediaMm: { w: 92, h: 56 },
  bleedMm: 1,
  colorSpaces: ["DeviceCMYK", "DeviceRGB"],
  checkedAt: "2026-12-12T01:00:00.000Z",
};

test("PreflightCard：不是 ai/cdr/pdf → 不渲染任何東西", () => {
  assert.equal(renderToStaticMarkup(<PreflightCard applicable={false} preflight={{ ...base, status: "ok", issues: [] }} />), "");
});

test("PreflightCard：preflight 為 null／undefined／壞資料 → 顯示「尚未檢查」，不 crash", () => {
  for (const raw of [null, undefined, "x", 42, [], { v: 1 }, { v: 1, status: "ok", kind: "pdf", issues: "nope" }]) {
    const html = renderToStaticMarkup(<PreflightCard applicable preflight={raw} />);
    if (raw && typeof raw === "object" && !Array.isArray(raw) && "status" in raw) {
      // issues 不是陣列：仍可顯示（issues 視為空）
      assert.match(html, /檔案預檢/);
    } else {
      assert.match(html, /尚未檢查/);
    }
  }
});

test("PreflightCard：四種狀態徽章與問題配色（error 紅、warn 橘、info 灰）", () => {
  const cases: Array<[string, string]> = [
    ["ok", "通過"],
    ["warn", "注意"],
    ["error", "有問題"],
    ["unsupported", "無法檢查"],
  ];
  for (const [status, label] of cases) {
    const html = renderToStaticMarkup(
      <PreflightCard
        applicable
        preflight={{
          ...base,
          status,
          issues: [
            { level: "error", code: "FONT_NOT_EMBEDDED", message: "字體未嵌入／未轉外框：MingLiU" },
            { level: "warn", code: "BLEED_INSUFFICIENT", message: "出血不足" },
            { level: "info", code: "SPOT_COLORS", message: "含特別色：PANTONE 186 C" },
          ],
        }}
      />
    );
    assert.match(html, new RegExp(label));
    assert.match(html, /color:#b91c1c[^>]*>字體未嵌入/);
    assert.match(html, /color:#c2410c[^>]*>出血不足/);
    assert.match(html, /color:#64748b[^>]*>含特別色/);
    assert.match(html, /90 × 54 mm/);
    assert.match(html, /Adobe Illustrator 27.0/);
    assert.match(html, /1 mm/);
  }
});

test("preflightCardModel：CDR（沒有尺寸資訊）、出血無法判斷、沒有問題", () => {
  const cdr = preflightCardModel(true, { v: 1, status: "ok", kind: "cdr-zip", app: "CorelDRAW", appVersion: "X7（v17）", issues: [], checkedAt: "" });
  assert.equal(cdr.state, "checked");
  if (cdr.state === "checked") {
    assert.deepEqual(cdr.rows.map((r) => r.label), ["格式", "版本"]);
    assert.equal(cdr.checkedAt, null);
  }
  const noTrim = preflightCardModel(true, { ...base, status: "ok", trimMm: undefined, bleedMm: null, issues: [] });
  assert.ok(noTrim.state === "checked" && noTrim.rows.some((r) => r.label === "出血" && r.value === "無法判斷"));
  const html = renderToStaticMarkup(<PreflightCard applicable preflight={{ ...base, status: "ok", issues: [] }} />);
  assert.match(html, /沒有發現問題/);
});
