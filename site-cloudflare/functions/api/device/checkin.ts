// POST /api/device/checkin —— 设备机器码报到（公开端点，桌面端启动时 24h 节流静默调用）。
// 请求体：{ machine: 64hex 指纹, orderId?: "P"+12hex, platform?, appVersion? }
// 行为：
//   - machine 缺失 / 非 64hex → 400；
//   - 首次报到插入 devices；已有记录只刷新 last_seen_at / platform / app_version；
//   - 带 orderId 且订单存在 → 绑定（或改绑）并清除 unbound_at；订单不存在不报错
//     （返回 bound:false，避免被用来枚举订单号）；
//   - 只有「新设备」或「绑定关系变化」才写审计事件 device_bind，心跳不打扰事件流；
//   - 1.0.3：每次响应都带 serverNow / firstSeenAt，客户端据此写持久试用锚点，
//     卸载重装或改系统时间都无法重置 7 天试用（不新增任何上报字段）。
// 隐私边界：只收指纹 / 平台 / 版本 / 订单号，绝无文件内容；与官网隐私声明同步披露。
import type { Env } from "../_lib/ops_core";
import { json } from "../_lib/ops_core";

interface CheckinBody {
  machine?: string;
  orderId?: string;
  platform?: string;
  appVersion?: string;
}

export const onRequestPost: PagesFunction<Env> = async ({ env, request }) => {
  let body: CheckinBody;
  try {
    body = (await request.json()) as CheckinBody;
  } catch {
    return json({ error: "invalid json" }, 400);
  }

  const machine = (body.machine ?? "").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(machine)) {
    return json({ error: "machine must be 64 hex (sha256 fingerprint)" }, 400);
  }
  const platform = (body.platform ?? "").trim().slice(0, 32) || null;
  const appVersion = (body.appVersion ?? "").trim().slice(0, 32) || null;
  const orderId = (body.orderId ?? "").trim().toUpperCase();
  const now = Date.now();

  // 订单号格式合法才查库；订单不存在则不绑定（不枚举、不报错）。
  let bound = false;
  let orderExists = false;
  if (/^P[0-9A-F]{12}$/.test(orderId)) {
    const hit = await env.OPS_DB
      .prepare("SELECT id FROM orders WHERE id = ?1")
      .bind(orderId)
      .first<{ id: string }>();
    orderExists = hit !== null;
    bound = orderExists;
  }

  const existing = await env.OPS_DB
    .prepare("SELECT id, order_id, unbound_at, first_seen_at FROM devices WHERE machine = ?1")
    .bind(machine)
    .first<{ id: number; order_id: string | null; unbound_at: number | null; first_seen_at: number | null }>();

  if (!existing) {
    // 首次报到：绑定与否按订单是否存在决定。
    await env.OPS_DB
      .prepare(
        "INSERT INTO devices (machine, order_id, platform, app_version, first_seen_at, last_seen_at) VALUES (?1, ?2, ?3, ?4, ?5, ?5)"
      )
      .bind(machine, bound ? orderId : null, platform, appVersion, now)
      .run();
    if (bound) {
      await env.OPS_DB
        .prepare(
          "INSERT INTO events (kind, ref, detail, ip, ua, at) VALUES ('device_bind', ?1, ?2, ?3, ?4, ?5)"
        )
        .bind(orderId, `设备首次报到并绑定 · ${machine.slice(0, 16)}…${platform ? " · " + platform : ""}`, request.headers.get("cf-connecting-ip") ?? "", request.headers.get("user-agent") ?? "", now)
        .run();
    }
    return json({ ok: true, bound, serverNow: now, firstSeenAt: now });
  }

  const rebind = bound && (existing.order_id !== orderId || existing.unbound_at !== null);
  if (rebind) {
    await env.OPS_DB
      .prepare(
        "UPDATE devices SET order_id = ?2, unbound_at = NULL, platform = COALESCE(?3, platform), app_version = COALESCE(?4, app_version), last_seen_at = ?5 WHERE machine = ?1"
      )
      .bind(machine, orderId, platform, appVersion, now)
      .run();
    await env.OPS_DB
      .prepare(
        "INSERT INTO events (kind, ref, detail, ip, ua, at) VALUES ('device_bind', ?1, ?2, ?3, ?4, ?5)"
      )
      .bind(orderId, `设备绑定/改绑 · ${machine.slice(0, 16)}…`, request.headers.get("cf-connecting-ip") ?? "", request.headers.get("user-agent") ?? "", now)
      .run();
    return json({ ok: true, bound: true, serverNow: now, firstSeenAt: existing.first_seen_at ?? now });
  }

  // 普通心跳：只刷新在线时间；平台 / 版本缺省时保留上次上报值，绑定关系不动。
  await env.OPS_DB
    .prepare(
      "UPDATE devices SET platform = COALESCE(?2, platform), app_version = COALESCE(?3, app_version), last_seen_at = ?4 WHERE machine = ?1"
    )
    .bind(machine, platform, appVersion, now)
    .run();
  return json({
    ok: true,
    bound: existing.order_id !== null && existing.unbound_at === null,
    serverNow: now,
    firstSeenAt: existing.first_seen_at ?? now,
  });
};

// GET 仅用于探活，避免监控误报 405。
export const onRequestGet: PagesFunction<Env> = async () => json({ ok: true, endpoint: "device/checkin" });
