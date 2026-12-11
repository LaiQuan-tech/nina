import type { SlotImage } from "@/components/mei/Slot";
import { createAdminSupabase } from "@/lib/supabase";
import { IMAGE_SLOTS, type ImageSlot } from "./imageSlots";
import { buildStoragePath, findImageSlot, type SiteImageExtension } from "./imageUpload";

const SITE_MEDIA_BUCKET = "site-media";

/**
 * uploadSiteImage 用到的 supabase-js 子集（只給單元測試注入假 client；正式一律 createAdminSupabase()）。
 * 型別刻意寬鬆：supabase-js 的 builder 泛型很深，這裡只描述會呼叫到的方法。
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
export type SupabaseLike = {
  from(table: string): any;
  storage: { from(bucket: string): any };
};
/* eslint-enable @typescript-eslint/no-explicit-any */

export type SiteImageRow = {
  slot_key: string;
  public_url: string | null;
  alt: string;
  width: number | null;
  height: number | null;
  is_active: boolean;
  status: string;
};

export type SiteImageAdminRecord = ImageSlot & {
  storagePath: string | null;
  publicUrl: string | null;
  source: string | null;
  status: string;
  width: number | null;
  height: number | null;
  updatedAt: string | null;
};

type SiteImageDbRecord = SiteImageRow & {
  storage_path: string | null;
  source: string | null;
  updated_at: string | null;
};

export function mapReadyRows(rows: SiteImageRow[]): Record<string, SlotImage> {
  const images: Record<string, SlotImage> = {};
  for (const row of rows) {
    if (!findImageSlot(row.slot_key) || !row.is_active || row.status !== "ready" || !row.public_url) continue;
    images[row.slot_key] = {
      url: row.public_url,
      alt: row.alt,
      width: row.width ?? undefined,
      height: row.height ?? undefined,
    };
  }
  return images;
}

export async function getReadySiteImageMap(): Promise<Record<string, SlotImage>> {
  const db = createAdminSupabase();
  if (!db) return {};

  const { data, error } = await db
    .from("site_images")
    .select("slot_key, public_url, alt, width, height, is_active, status")
    .eq("is_active", true)
    .eq("status", "ready");

  if (error) {
    console.error("[site-images] front-end image query failed", { code: error.code });
    return {};
  }
  return mapReadyRows((data ?? []) as SiteImageRow[]);
}

function toAdminRecord(slot: ImageSlot, row?: SiteImageDbRecord): SiteImageAdminRecord {
  return {
    ...slot,
    // 前台實際用的是 DB 的 alt（mapReadyRows）；改過就顯示改過的，沒有列才用程式預設。
    alt: row?.alt?.trim() ? row.alt : slot.alt,
    storagePath: row?.storage_path ?? null,
    publicUrl: row?.public_url ?? null,
    source: row?.source ?? null,
    status: row?.status ?? "empty",
    width: row?.width ?? null,
    height: row?.height ?? null,
    updatedAt: row?.updated_at ?? null,
  };
}

export async function listSiteImageRecords(): Promise<SiteImageAdminRecord[]> {
  const db = createAdminSupabase();
  if (!db) return IMAGE_SLOTS.map((slot) => toAdminRecord(slot));

  const { data, error } = await db
    .from("site_images")
    .select("slot_key, storage_path, public_url, alt, source, width, height, is_active, status, updated_at");
  if (error) throw new Error(`site_images_query_failed:${error.code}`);

  const bySlot = new Map(((data ?? []) as SiteImageDbRecord[]).map((row) => [row.slot_key, row]));
  return IMAGE_SLOTS.map((slot) => toAdminRecord(slot, bySlot.get(slot.slotKey)));
}

export async function uploadSiteImage(input: {
  slot: ImageSlot;
  bytes: Uint8Array;
  mimeType: string;
  extension: SiteImageExtension;
  adminId: string;
  width?: number;
  height?: number;
  /** 指定 alt；沒指定就用程式預設（圖位的 alt，跟以前後台換圖一樣——換了新圖，舊的描述不一定還對）。 */
  alt?: string;
  /** 'upload'（預設，後台／MCP 換圖）或 'ai'（MCP AI 重產）。 */
  source?: "upload" | "ai";
  model?: string | null;
  prompt?: string;
  /**
   * 樂觀鎖（MCP 兩步確認用）：預覽時看到的 storage_path（沒有圖＝null）。現況不同就丟 site_image_conflict，
   * DB 不動、這次上傳的新檔刪掉（例：預覽後同事在後台換過圖）。寫入是條件式（update … where storage_path=預期值），
   * 不是先查再寫，所以「查完、上傳的那幾秒裡被別人換掉」也擋得住。undefined＝不檢查（後台換圖，維持無條件 upsert）。
   */
  expectedPreviousPath?: string | null;
}, client?: SupabaseLike): Promise<SiteImageAdminRecord> {
  const db = client ?? (createAdminSupabase() as unknown as SupabaseLike | null);
  if (!db) throw new Error("site_images_db_not_configured");

  const { data: previous, error: previousError } = await db
    .from("site_images")
    .select("storage_path, alt")
    .eq("slot_key", input.slot.slotKey)
    .maybeSingle();
  if (input.expectedPreviousPath !== undefined) {
    if (previousError) throw new Error(`site_images_query_failed:${previousError.code}`);
    const current = (previous?.storage_path as string | null | undefined) ?? null;
    if (current !== input.expectedPreviousPath) throw new Error("site_image_conflict");
  }
  const alt = input.alt ?? input.slot.alt;
  const source = input.source ?? "upload";

  const storagePath = buildStoragePath(input.slot.slotKey, input.extension);
  const { error: uploadError } = await db.storage.from(SITE_MEDIA_BUCKET).upload(storagePath, input.bytes, {
    contentType: input.mimeType,
    cacheControl: "31536000",
    upsert: false,
  });
  if (uploadError) throw new Error(`site_image_storage_failed:${uploadError.message}`);

  const { data: publicData } = db.storage.from(SITE_MEDIA_BUCKET).getPublicUrl(storagePath);
  const publicUrl = publicData.publicUrl;
  const row = {
    slot_key: input.slot.slotKey,
    group_key: input.slot.groupKey,
    label: input.slot.label,
    storage_path: storagePath,
    public_url: publicUrl,
    alt,
    prompt: input.prompt ?? input.slot.subject,
    aspect: input.slot.aspect,
    source,
    model: input.model ?? null,
    width: input.width ?? null,
    height: input.height ?? null,
    sort: input.slot.sort,
    is_active: true,
    status: "ready",
    error: null,
    updated_by: input.adminId,
  };

  if (input.expectedPreviousPath === undefined) {
    const { error: dbError } = await db.from("site_images").upsert(row, { onConflict: "slot_key" });
    if (dbError) {
      await db.storage.from(SITE_MEDIA_BUCKET).remove([storagePath]);
      throw new Error(`site_image_db_failed:${dbError.code}`);
    }
  } else {
    // 條件式寫入：只有現況仍是預期的 storage_path 才寫；0 列＝被別人換過 → 刪掉新檔、丟衝突。
    let written = false;
    let dbError: { code?: string } | null = null;
    if (previous) {
      let q = db.from("site_images").update(row).eq("slot_key", input.slot.slotKey);
      q = input.expectedPreviousPath === null ? q.is("storage_path", null) : q.eq("storage_path", input.expectedPreviousPath);
      const r = await q.select("slot_key");
      dbError = r.error;
      written = !r.error && Array.isArray(r.data) && r.data.length === 1;
    } else {
      const r = await db.from("site_images").insert(row);
      dbError = r.error && r.error.code !== "23505" ? r.error : null;
      written = !r.error;
    }
    if (!written) {
      await db.storage.from(SITE_MEDIA_BUCKET).remove([storagePath]);
      if (dbError) throw new Error(`site_image_db_failed:${dbError.code}`);
      throw new Error("site_image_conflict");
    }
  }

  const oldPath = previous?.storage_path as string | null | undefined;
  if (oldPath && oldPath !== storagePath) {
    const { error: cleanupError } = await db.storage.from(SITE_MEDIA_BUCKET).remove([oldPath]);
    if (cleanupError) console.warn("[site-images] old image cleanup failed", { slotKey: input.slot.slotKey });
  }

  return {
    ...input.slot,
    storagePath,
    alt,
    publicUrl,
    source,
    status: "ready",
    width: input.width ?? null,
    height: input.height ?? null,
    updatedAt: new Date().toISOString(),
  };
}
