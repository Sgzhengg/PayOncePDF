// GET /api/ops/data —— 运维看板数据聚合（同源 /ops 调用，Basic Auth 由中间件保证）。
// 支持服务端筛选与分页（对齐 Grabber /api/admin/* 的做法）：
//   orderQ / orderStatus  —— 订单搜索（订单号/邮箱模糊）与状态过滤
//   evKind / evQ / evLimit / evOffset —— 审计日志类型过滤、文本搜索、分页
import type { Env } from "../_lib/ops_core";
import { json, snapshot } from "../_lib/ops_core";

export const onRequestGet: PagesFunction<Env> = async ({ env, request }) => {
  const url = new URL(request.url);

  // ── 订单筛选 ──
  const orderQ = (url.searchParams.get("orderQ") ?? "").trim();
  const orderStatus = (url.searchParams.get("orderStatus") ?? "").trim();
  const orderWhere: string[] = [];
  const orderBinds: unknown[] = [];
  if (orderQ) {
    orderWhere.push("(id LIKE ?1 OR email LIKE ?1 OR provider_ref LIKE ?1 OR note LIKE ?1)");
    orderBinds.push(`%${orderQ}%`);
  }
  if (orderStatus) {
    orderWhere.push(`status = ?${orderBinds.length + 1}`);
    orderBinds.push(orderStatus);
  }
  const orderFilter = orderWhere.length ? " WHERE " + orderWhere.join(" AND ") : "";
  const { results: orderRows } = await env.OPS_DB
    .prepare(
      "SELECT id, provider, provider_ref, email, plan, status, amount_cents, currency, seats, created_at, paid_at, note, formal FROM orders" +
        orderFilter +
        " ORDER BY created_at DESC LIMIT 50"
    )
    .bind(...orderBinds)
    .all();
  const ordersTotalRow = await env.OPS_DB
    .prepare("SELECT COUNT(*) AS n FROM orders" + orderFilter)
    .bind(...orderBinds)
    .first<{ n: number }>();

  // ── 授权：按订单分组内联（Grabber 订单表「设备」列同构）──
  const { results: licRows } = await env.OPS_DB
    .prepare(
      "SELECT id, order_id, substr(machine,1,8) || '…' AS machine_hint, edition, created_at, revoked_at FROM licenses ORDER BY created_at DESC LIMIT 500"
    )
    .all();
  const devicesByOrder = new Map<string, Array<{ id: string; machine_hint: string; revoked_at: number | null }>>();
  for (const l of licRows ?? []) {
    const arr = devicesByOrder.get(l.order_id) ?? [];
    arr.push({ id: l.id, machine_hint: l.machine_hint, revoked_at: l.revoked_at });
    devicesByOrder.set(l.order_id, arr);
  }
  const orders = (orderRows ?? []).map((o) => ({ ...o, devices: devicesByOrder.get(o.id) ?? [] }));

  // ── 审计日志：服务端筛选 + 分页 ──
  const evKind = (url.searchParams.get("evKind") ?? "").trim();
  const evQ = (url.searchParams.get("evQ") ?? "").trim();
  const evLimit = Math.min(Math.max(parseInt(url.searchParams.get("evLimit") ?? "30", 10) || 30, 1), 200);
  const evOffset = Math.max(parseInt(url.searchParams.get("evOffset") ?? "0", 10) || 0, 0);
  const evWhere: string[] = [];
  const evBinds: unknown[] = [];
  if (evKind) {
    evWhere.push(`kind = ?${evBinds.length + 1}`);
    evBinds.push(evKind);
  }
  if (evQ) {
    evWhere.push(`(ref LIKE ?${evBinds.length + 1} OR detail LIKE ?${evBinds.length + 1})`);
    evBinds.push(`%${evQ}%`);
  }
  const evFilter = evWhere.length ? " WHERE " + evWhere.join(" AND ") : "";
  const { results: events } = await env.OPS_DB
    .prepare(
      "SELECT id, kind, ref, detail, ip, ua, at FROM events" + evFilter + " ORDER BY at DESC LIMIT ? OFFSET ?"
    )
    .bind(...evBinds, evLimit, evOffset)
    .all();
  const evTotalRow = await env.OPS_DB
    .prepare("SELECT COUNT(*) AS n FROM events" + evFilter)
    .bind(...evBinds)
    .first<{ n: number }>();

  // ── 其余固定区（快照 / 自检 / 已关闭事件）──
  const snap = await snapshot(env);
  const { results: probeRuns } = await env.OPS_DB
    .prepare(
      "SELECT target, ok, http_code, size_bytes, expected_bytes, error_code, detail, source, started_at FROM probe_runs ORDER BY started_at DESC LIMIT 50"
    )
    .all();
  const { results: closedIncidents } = await env.OPS_DB
    .prepare(
      "SELECT id, target, kind, level, error_code, summary, opened_at, closed_at, close_reason FROM incidents WHERE closed_at IS NOT NULL ORDER BY closed_at DESC LIMIT 10"
    )
    .all();

  // ── 订单 / 授权统计（对齐 Grabber 订单区统计卡）──
  const dayStart = new Date();
  dayStart.setHours(0, 0, 0, 0);
  const orderStats = await env.OPS_DB
    .prepare(
      "SELECT COUNT(*) AS total, " +
        "SUM(CASE WHEN status='paid' THEN 1 ELSE 0 END) AS paid, " +
        "SUM(CASE WHEN status='refunded' THEN 1 ELSE 0 END) AS refunded, " +
        "SUM(CASE WHEN created_at >= ?1 THEN 1 ELSE 0 END) AS today, " +
        "SUM(CASE WHEN status='paid' AND formal=1 AND currency='USD' THEN amount_cents ELSE 0 END) AS revenue_cents " +
        "FROM orders"
    )
    .bind(dayStart.getTime())
    .first<{ total: number; paid: number | null; refunded: number | null; today: number | null; revenue_cents: number | null }>();
  const licenseStats = await env.OPS_DB
    .prepare(
      "SELECT COUNT(*) AS total, " +
        "SUM(CASE WHEN revoked_at IS NULL THEN 1 ELSE 0 END) AS active, " +
        "SUM(CASE WHEN revoked_at IS NOT NULL THEN 1 ELSE 0 END) AS revoked FROM licenses"
    )
    .first<{ total: number; active: number | null; revoked: number | null }>();

  return json({
    ...snap,
    orders,
    ordersTotal: ordersTotalRow?.n ?? 0,
    ordersStats: {
      total: orderStats?.total ?? 0,
      paid: orderStats?.paid ?? 0,
      refunded: orderStats?.refunded ?? 0,
      today: orderStats?.today ?? 0,
      revenueCents: orderStats?.revenue_cents ?? 0,
    },
    licenseStats: {
      total: licenseStats?.total ?? 0,
      active: licenseStats?.active ?? 0,
      revoked: licenseStats?.revoked ?? 0,
    },
    closedIncidents: closedIncidents ?? [],
    probeRuns: probeRuns ?? [],
    events: events ?? [],
    eventsPage: { limit: evLimit, offset: evOffset, total: evTotalRow?.n ?? 0 },
  });
};
