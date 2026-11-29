// POST /api/ops/device-unbind —— 运维解绑单台设备（订单「设备」列的按台操作）。
//   body: { machine: 64hex, orderId: 订单号 }
//   1) devices 行置 unbound_at（保留 order_id 便于追溯，心跳不会恢复绑定，重新填单才重绑）；
//   2) 该订单名下同机器码的有效授权一并吊销（与「解绑后需重新激活」语义一致）；
//   3) 写审计事件 ops_device_unbind。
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
  const orderId = (body.orderId ?? "").trim();
  if (!/^[0-9a-f]{64}$/.test(machine)) return json({ error: "machine must be 64 hex" }, 400);
  if (!orderId) return json({ error: "orderId required" }, 400);

  const now = Date.now();
  const ua = request.headers.get("user-agent") ?? "";
  const ip = request.headers.get("cf-connecting-ip") ?? "";

  const dev = await env.OPS_DB
    .prepare("SELECT id, order_id, unbound_at FROM devices WHERE machine = ?1")
    .bind(machine)
    .first<{ id: number; order_id: string | null; unbound_at: number | null }>();
  if (!dev) return json({ error: "device not found" }, 404);
  if (dev.unbound_at !== null) return json({ ok: true, unchanged: true });

  // 实际绑定关系必须与请求一致，防止误传订单号错绑。
  if (dev.order_id !== orderId) return json({ error: "device not bound to this order" }, 409);

  await env.OPS_DB
    .prepare("UPDATE devices SET unbound_at = ?2 WHERE machine = ?1")
    .bind(machine, now)
    .run();
  const lic = await env.OPS_DB
    .prepare("UPDATE licenses SET revoked_at = ?3 WHERE machine = ?1 AND order_id = ?2 AND revoked_at IS NULL")
    .bind(machine, orderId, now)
    .run();
  const n = lic.meta?.changes ?? 0;
  await env.OPS_DB
    .prepare(
      "INSERT INTO events (kind, ref, detail, ip, ua, at) VALUES ('ops_device_unbind', ?1, ?2, ?3, ?4, ?5)"
    )
    .bind(orderId, `解绑设备 ${machine.slice(0, 16)}…（连带吊销授权 ${n} 条）`, ip, ua, now)
    .run();
  return json({ ok: true, machine, orderId, licensesRevoked: n });
};
