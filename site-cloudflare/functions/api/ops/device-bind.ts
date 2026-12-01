// POST /api/ops/device-bind —— 运维把「已报到但未关联订单」的设备手动绑定到订单。
// 场景：客户口头报来机器码（试用用户没有订单号、或激活码格式与订单号不一致时
// 客户端不会自动绑定），运维在 /ops「已报到设备」表点「绑定订单」补上关联。
//   body: { machine: 64hex, orderId: "P"+12hex }
//   1) 订单必须存在（防枚举 / 防把设备挂到不存在的单上）；
//   2) devices 行存在则 UPDATE（顺带清 unbound_at，可重新绑定）；不存在则 INSERT
//      （允许运维按客户提供的机器码补录）；
//   3) 写审计事件 ops_device_bind。
import type { Env } from "../_lib/ops_core";
import { json } from "../_lib/ops_core";

export const onRequestPost: PagesFunction<Env> = async ({ env, request }) => {
  let body: { machine?: string; orderId?: string };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return json({ error: "invalid json" }, 400);
  }
  const machine = (body.machine ?? "").trim().toLowerCase();
  const orderId = (body.orderId ?? "").trim().toUpperCase();
  if (!/^[0-9a-f]{64}$/.test(machine)) return json({ error: "machine must be 64 hex" }, 400);
  if (!/^P[0-9A-F]{12}$/.test(orderId)) return json({ error: "orderId must be P + 12 hex" }, 400);

  const order = await env.OPS_DB
    .prepare("SELECT id FROM orders WHERE id = ?1")
    .bind(orderId)
    .first<{ id: string }>();
  if (!order) return json({ error: "order not found" }, 404);

  const now = Date.now();
  const ua = request.headers.get("user-agent") ?? "";
  const ip = request.headers.get("cf-connecting-ip") ?? "";
  const existing = await env.OPS_DB
    .prepare("SELECT id FROM devices WHERE machine = ?1")
    .bind(machine)
    .first<{ id: number }>();

  if (existing) {
    await env.OPS_DB
      .prepare("UPDATE devices SET order_id = ?2, unbound_at = NULL, last_seen_at = ?3 WHERE machine = ?1")
      .bind(machine, orderId, now)
      .run();
  } else {
    await env.OPS_DB
      .prepare(
        "INSERT INTO devices (machine, order_id, platform, app_version, first_seen_at, last_seen_at) VALUES (?1, ?2, NULL, NULL, ?3, ?3)"
      )
      .bind(machine, orderId, now)
      .run();
  }

  await env.OPS_DB
    .prepare(
      "INSERT INTO events (kind, ref, detail, ip, ua, at) VALUES ('ops_device_bind', ?1, ?2, ?3, ?4, ?5)"
    )
    .bind(orderId, `运维手动绑定设备 ${machine.slice(0, 16)}…`, ip, ua, now)
    .run();
  return json({ ok: true, machine, orderId, created: !existing });
};
