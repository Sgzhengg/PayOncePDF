// POST /api/ops/order-status —— 人工调整订单状态（对齐 Grabber 后台的退款/取消人工操作）。
// 用途：Gumroad 后台退款后同步标记（ webhook 缺失时的兜底）、误单取消。
// 仅允许 paid / refunded / cancelled / pending 四个状态；写审计日志。
import type { Env } from "../_lib/ops_core";
import { json } from "../_lib/ops_core";

const ALLOWED = new Set(["pending", "paid", "refunded", "cancelled"]);

export const onRequestPost: PagesFunction<Env> = async ({ env, request }) => {
  let body: { id?: string; status?: string; note?: string };
  try {
    body = (await request.json()) as { id?: string; status?: string; note?: string };
  } catch {
    return json({ error: "invalid json" }, 400);
  }
  const id = (body.id ?? "").trim();
  const status = (body.status ?? "").trim();
  if (!id) return json({ error: "id required" }, 400);
  if (!ALLOWED.has(status)) return json({ error: "status must be pending|paid|refunded|cancelled" }, 400);

  const now = Date.now();
  const exists = await env.OPS_DB.prepare("SELECT status FROM orders WHERE id = ?1").bind(id).first<{ status: string }>();
  if (!exists) return json({ error: "order not found" }, 404);
  if (exists.status === status) return json({ ok: true, unchanged: true });

  await env.OPS_DB
    .prepare(
      status === "paid"
        ? "UPDATE orders SET status = 'paid', paid_at = ?1 WHERE id = ?2"
        : "UPDATE orders SET status = ?1 WHERE id = ?2"
    )
    .bind(...(status === "paid" ? [now, id] : [status, id]))
    .run();

  const ua = request.headers.get("user-agent") ?? "";
  const ip = request.headers.get("cf-connecting-ip") ?? "";
  await env.OPS_DB
    .prepare("INSERT INTO events (kind, ref, detail, ip, ua, at) VALUES ('ops_order_status', ?1, ?2, ?3, ?4, ?5)")
    .bind(id, `状态 ${exists.status} → ${status}${body.note ? " · " + body.note : ""}`, ip, ua, now)
    .run();
  return json({ ok: true, id, status });
};
