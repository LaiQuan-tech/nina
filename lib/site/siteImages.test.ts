/**
 * uploadSiteImage（後台換圖與 MCP 換圖／AI 重產共用）的單元測試：注入假 supabase client，不連資料庫。
 * 涵蓋：後台路徑維持無條件 upsert、alt 優先順序、MCP 樂觀鎖（先查擋得住、上傳期間被換掉也擋得住且不留孤兒檔）、
 * 沒有列時用 insert、source／model／prompt 寫進資料列。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { IMAGE_SLOTS } from "./imageSlots";
import { uploadSiteImage, type SupabaseLike } from "./siteImages";

type Row = Record<string, unknown>;

function fakeDb(initial: Row | null, opts: { duringUpload?: (set: (r: Row | null) => void) => void } = {}) {
  let row: Row | null = initial;
  const log: string[] = [];
  const set = (r: Row | null) => {
    row = r;
  };
  const storage = {
    from: () => ({
      upload: async (path: string) => {
        log.push(`upload ${path}`);
        opts.duringUpload?.(set);
        return { error: null };
      },
      remove: async (paths: string[]) => {
        log.push(`remove ${paths.join(",")}`);
        return { error: null };
      },
      getPublicUrl: (path: string) => ({ data: { publicUrl: `https://pub.example/${path}` } }),
    }),
  };
  const from = () => {
    const filters: Array<[string, unknown]> = [];
    let mode: "read" | "update" = "read";
    let payload: Row = {};
    const match = () => row !== null && filters.every(([k, v]) => ((row as Row)[k] ?? null) === v);
    const b = {
      select() {
        if (mode === "update") {
          const ok = match();
          if (ok) {
            row = { ...(row as Row), ...payload };
            log.push("update");
          }
          return Promise.resolve({ data: ok ? [{ slot_key: (row as Row).slot_key }] : [], error: null });
        }
        return b;
      },
      eq(k: string, v: unknown) {
        filters.push([k, v]);
        return b;
      },
      is(k: string, v: unknown) {
        filters.push([k, v]);
        return b;
      },
      maybeSingle: async () => ({ data: match() ? row : null, error: null }),
      upsert: async (r: Row) => {
        row = { ...(row ?? {}), ...r };
        log.push("upsert");
        return { error: null };
      },
      update(r: Row) {
        mode = "update";
        payload = r;
        return b;
      },
      insert: async (r: Row) => {
        if (row) return { error: { code: "23505" } };
        row = r;
        log.push("insert");
        return { error: null };
      },
    };
    return b;
  };
  return { client: { from, storage } as unknown as SupabaseLike, log, get row() { return row; } };
}

const slot = IMAGE_SLOTS.find((s) => s.slotKey === "hero.main")!;
const base = { slot, bytes: new Uint8Array([0xff, 0xd8, 0xff]), mimeType: "image/jpeg", extension: "jpg" as const, adminId: "admin-1", width: 1200, height: 900 };
const existing = (over: Row = {}): Row => ({ slot_key: "hero.main", storage_path: "slots/hero-main/old.jpg", alt: "業主改過的說明", ...over });

test("後台換圖（不帶 expectedPreviousPath）：維持無條件 upsert、刪舊檔；alt 沒指定就用程式預設（換了新圖舊描述不一定對）", async () => {
  const db = fakeDb(existing());
  const r = await uploadSiteImage(base, db.client);
  assert.ok(db.log.includes("upsert"));
  assert.ok(db.log.includes("remove slots/hero-main/old.jpg"));
  assert.equal(db.row?.alt, slot.alt);
  assert.equal(r.alt, slot.alt);
  assert.equal(db.row?.source, "upload");
  assert.equal(db.row?.model, null);
});

test("指定 alt、source、model、prompt 會寫進資料列", async () => {
  const db = fakeDb(existing());
  await uploadSiteImage({ ...base, alt: "指定的替代文字", source: "ai", model: "gemini-x", prompt: "P", expectedPreviousPath: "slots/hero-main/old.jpg" }, db.client);
  assert.deepEqual([db.row?.alt, db.row?.source, db.row?.model, db.row?.prompt], ["指定的替代文字", "ai", "gemini-x", "P"]);
  assert.ok(db.log.includes("update"));
  assert.ok(db.log.includes("remove slots/hero-main/old.jpg"));
});

test("🔴 MCP 樂觀鎖：預覽後圖位已被換過 → 上傳前就丟 site_image_conflict，什麼都不寫", async () => {
  const db = fakeDb(existing({ storage_path: "slots/hero-main/someone-else.jpg" }));
  await assert.rejects(uploadSiteImage({ ...base, expectedPreviousPath: "slots/hero-main/old.jpg" }, db.client), /site_image_conflict/);
  assert.deepEqual(db.log, []);
});

test("🔴 MCP 樂觀鎖：上傳的那幾秒裡被同事換掉 → 條件式更新 0 列 → 刪掉這次的新檔、不刪對方的圖、DB 保持對方的", async () => {
  const db = fakeDb(existing(), {
    duringUpload: (set) => set(existing({ storage_path: "slots/hero-main/colleague.jpg" })),
  });
  await assert.rejects(uploadSiteImage({ ...base, expectedPreviousPath: "slots/hero-main/old.jpg" }, db.client), /site_image_conflict/);
  assert.equal(db.row?.storage_path, "slots/hero-main/colleague.jpg");
  const uploaded = db.log.find((l) => l.startsWith("upload "))!.slice(7);
  assert.ok(db.log.includes(`remove ${uploaded}`), "這次上傳的新檔要刪掉，不留孤兒檔");
  assert.ok(!db.log.some((l) => l.includes("colleague.jpg")), "不可以刪到同事的圖");
  assert.ok(!db.log.includes("update"));
});

test("MCP：圖位還沒有列（預期 null）→ insert；同時被別人建了列 → 衝突並刪新檔", async () => {
  const db = fakeDb(null);
  await uploadSiteImage({ ...base, expectedPreviousPath: null }, db.client);
  assert.ok(db.log.includes("insert"));

  const raced = fakeDb(null, { duringUpload: (set) => set(existing({ storage_path: "slots/hero-main/other.jpg" })) });
  await assert.rejects(uploadSiteImage({ ...base, expectedPreviousPath: null }, raced.client), /site_image_conflict/);
  assert.equal(raced.log.filter((l) => l.startsWith("remove ")).length, 1);
  assert.equal(raced.row?.storage_path, "slots/hero-main/other.jpg");
});
