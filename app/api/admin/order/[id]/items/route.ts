import { NextResponse } from "next/server";
import { getWorkOrder, isWorkOrderReadOnly, replaceWorkOrderItems, type WorkOrderItemInput } from "@/lib/workOrders";
import { listProcessingItems } from "@/lib/erp";
import { authorizeAdminRequest } from "@/lib/admin/adminRequest";
import { resolveItemRows, type RawItemRow } from "@/lib/workOrderItems";

export const runtime = "nodejs";

type RawRow = RawItemRow;

/** ERP 反查規則抽到 lib/workOrderItems.ts（後台表單與 MCP 共用），這裡只負責接上 ERP 目錄。 */
async function resolveRows(rawRows: RawRow[]): Promise<WorkOrderItemInput[]> {
  return resolveItemRows(rawRows, await listProcessingItems());
}

/** 從 FormData 撈出 `${prefix}_code_N` / `${prefix}_qty_N` / `${prefix}_unit_N`，依 N 排序回列陣列。 */
function parseIndexedRows(form: FormData, prefix: "proc" | "acc"): RawRow[] {
  const re = new RegExp(`^${prefix}_(code|qty|unit)_(\\d+)$`);
  const map = new Map<number, RawRow>();
  for (const [key, value] of form.entries()) {
    if (typeof value !== "string") continue;
    const m = re.exec(key);
    if (!m) continue;
    const idx = Number(m[2]);
    const row = map.get(idx) ?? {};
    (row as Record<string, unknown>)[m[1]] = value;
    map.set(idx, row);
  }
  return [...map.keys()].sort((a, b) => a - b).map((i) => map.get(i) as RawRow);
}

function isValidKind(v: unknown): v is "processing" | "accessory" {
  return v === "processing" || v === "accessory";
}

/**
 * POST → 整組取代某工單的加工說明／配件明細（work_order_items）。
 * 依 content-type 分流：
 *   - application/json（JS 已 hydrate，fetch 呼叫）：{ kind, rows:[{code,qty,unit}] }，回 JSON。
 *   - 其餘（無 JS 的原生 <form method="post"> submit）：FormData 帶
 *     kind + proc_code_N/proc_qty_N/proc_unit_N（配件用 acc_ 前綴），成功回 303 導回工單詳情頁。
 * demo 工單一律 403（route 層擋一次，replaceWorkOrderItems 內部也會再擋一次）。
 */
export async function POST(req: Request, { params }: { params: { id: string } }) {
  const auth = await authorizeAdminRequest(req);
  if (!auth.ok) return NextResponse.json({ ok: false, error: auth.error }, { status: auth.status });

  const order = await getWorkOrder(params.id);
  if (!order) return NextResponse.json({ ok: false, error: "not_found" }, { status: 404 });
  if (isWorkOrderReadOnly(order)) {
    return NextResponse.json({ ok: false, error: "demo_read_only" }, { status: 403 });
  }

  const contentType = req.headers.get("content-type") ?? "";
  const isJson = contentType.includes("application/json");

  if (isJson) {
    const body = (await req.json().catch(() => null)) as { kind?: unknown; rows?: unknown } | null;
    if (!body || !isValidKind(body.kind)) {
      return NextResponse.json({ ok: false, error: "bad_kind" }, { status: 400 });
    }
    const rawRows = Array.isArray(body.rows) ? (body.rows as RawRow[]) : [];
    const rows = await resolveRows(rawRows);
    const items = await replaceWorkOrderItems(order.id, body.kind, rows);
    if (items === null) return NextResponse.json({ ok: false, error: "update_failed" }, { status: 400 });
    return NextResponse.json({ ok: true, items });
  }

  // 無 JS：原生 form POST（multipart 或 urlencoded，Request.formData() 兩種都吃）。
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return NextResponse.json({ ok: false, error: "bad_form" }, { status: 400 });
  }

  const kind = form.get("kind");
  if (!isValidKind(kind)) {
    return NextResponse.json({ ok: false, error: "bad_kind" }, { status: 400 });
  }

  const rawRows = parseIndexedRows(form, kind === "processing" ? "proc" : "acc");
  const rows = await resolveRows(rawRows);
  const items = await replaceWorkOrderItems(order.id, kind, rows);
  if (items === null) return NextResponse.json({ ok: false, error: "update_failed" }, { status: 400 });

  return NextResponse.redirect(new URL(`/admin/orders/${order.id}`, req.url), { status: 303 });
}
