// POST /api/ops/order-status —— 订单管理动作（对齐 Grabber admin/orders 的 status / reset / delete）。
//   action=status（默认）：人工调整订单状态（Gumroad 后台退款后同步标记、误单取消）
//   action=reset：重置设备——吊销该订单名下全部授权（激活记录），订单状态不变，用户需重新激活
//   action=delete：删除订单——仅限 formal=0（测试/赠送等非收款单），连带删除名下授权记录
import type { Env } from "../_lib/ops_core";
import { json } from "../_lib/ops_core";

const ALLOWED = new Set(["pending", "paid", "refunded", "cancelled"]);

export const onRequestPost: PagesFunction<Env> = async ({ env, request }) => {
  let body: { id?: string; action?: string; status?: string; note?: string };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return json({ error: "invalid json" }, 400);
  }
  const id = (body.id ?? "").trim();
  const action = (body.action ?? "status").trim();
  if (!id) return json({ error: "id required" }, 400);
  if (!["status", "reset", "delete"].includes(action)) return json({ error: "action must be status|reset|delete" }, 400);

  const order = await env.OPS_DB
    .prepare("SELECT status, formal FROM orders WHERE id = ?1")
    .bind(id)
    .first<{ status: string; formal: number }>();
  if (!order) return json({ error: "order not found" }, 404);

  const now = Date.now();
  const ua = request.headers.get("user-agent") ?? "";
  const ip = request.headers.get("cf-connecting-ip") ?? "";

  if (action === "reset") {
    const res = await env.OPS_DB
      .prepare("UPDATE licenses SET revoked_at = ?1 WHERE order_id = ?2 AND revoked_at IS NULL")
      .bind(now, id)
      .run();
    const n = res.meta?.changes ?? 0;
    await env.OPS_DB
      .prepare("INSERT INTO events (kind, ref, detail, ip, ua, at) VALUES ('ops_order_reset', ?1, ?2, ?3, ?4, ?5)")
      .bind(id, `重置设备：吊销 ${n} 台设备的授权`, ip, ua, now)
      .run();
    return json({ ok: true, id, revoked: n });
  }

  if (action === "delete") {
    if (order.formal !== 0) {
      return json({ error: "正式收款订单不允许删除，只能退款" }, 403);
    }
    await env.OPS_DB.prepare("DELETE FROM licenses WHERE order_id = ?1").bind(id).run();
    await env.OPS_DB.prepare("DELETE FROM orders WHERE id = ?1").bind(id).run();
    await env.OPS_DB
      .prepare("INSERT INTO events (kind, ref, detail, ip, ua, at) VALUES ('ops_order_delete', ?1, ?2, ?3, ?4, ?5)")
      .bind(id, `删除非收款订单${body.note ? " · " + body.note : ""}（连带删除名下授权）`, ip, ua, now)
      .run();
    return json({ ok: true, id, deleted: true });
  }

  // action === "status"
  const status = (body.status ?? "").trim();
  if (!ALLOWED.has(status)) return json({ error: "status must be pending|paid|refunded|cancelled" }, 400);
  if (order.status === status) return json({ ok: true, unchanged: true });
  await env.OPS_DB
    .prepare(
      status === "paid"
        ? "UPDATE orders SET status = 'paid', paid_at = ?1 WHERE id = ?2"
        : "UPDATE orders SET status = ?1 WHERE id = ?2"
    )
    .bind(...(status === "paid" ? [now, id] : [status, id]))
    .run();
  await env.OPS_DB
    .prepare("INSERT INTO events (kind, ref, detail, ip, ua, at) VALUES ('ops_order_status', ?1, ?2, ?3, ?4, ?5)")
    .bind(id, `状态 ${order.status} → ${status}${body.note ? " · " + body.note : ""}`, ip, ua, now)
    .run();
  return json({ ok: true, id, status });
};
