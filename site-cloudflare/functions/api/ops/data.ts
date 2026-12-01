// GET /api/ops/data —— 运维看板数据聚合（同源 /ops 调用，Basic Auth 由中间件保证）。
// 支持服务端筛选与分页（对齐 Grabber /api/admin/* 的做法）：
//   orderQ / orderStatus  —— 订单搜索（订单号/邮箱/备注/**机器码**）与状态过滤；
//     orderQ 命中 licenses.machine 或 devices.machine 即视为命中（投诉反查核心：
//     客户报出机器码 → 直接找到订单）
//   evKind / evQ / evLimit / evOffset —— 审计日志类型过滤、文本搜索、分页
import type { Env } from "../_lib/ops_core";
import { json, snapshot } from "../_lib/ops_core";

export const onRequestGet: PagesFunction<Env> = async ({ env, request }) => {
  const url = new URL(request.url);

  // ── 订单筛选 ──
  const orderQ = (url.searchParams.get("orderQ") ?? "").trim();
  const orderStatus = (url.searchParams.get("orderStatus") ?? "").trim();
  // 机器码候选：8-64 位纯 hex 才启用机器码反查（D1 对 LIKE 模式长度有硬限制，
  // 实测 ~56 字符即报 "LIKE or GLOB pattern too complex"，因此长 hex 一律走
  // substr 前缀比较，绝不用长 LIKE 模式）。
  const machineQ = /^[0-9a-f]{8,64}$/i.test(orderQ) ? orderQ.toLowerCase() : null;
  const orderWhere: string[] = [];
  const orderBinds: unknown[] = [];
  if (orderQ) {
    const parts: string[] = [];
    // 超 40 字符的查询串必是机器码粘贴（订单号 13 位 / 邮箱没这么长）：
    // 此时连 id/email 的 LIKE 模式（+2 个通配符）都会撞上 D1 模式长度限制，全部跳过。
    if (orderQ.length <= 40) {
      orderBinds.push(`%${orderQ}%`);
      const i = orderBinds.length;
      parts.push(`id LIKE ?${i}`, `email LIKE ?${i}`, `provider_ref LIKE ?${i}`, `note LIKE ?${i}`);
    }
    if (machineQ) {
      orderBinds.push(machineQ);
      const i = orderBinds.length;
      parts.push(
        `EXISTS(SELECT 1 FROM licenses l WHERE l.order_id = orders.id AND substr(l.machine, 1, length(?${i})) = ?${i})`,
        `EXISTS(SELECT 1 FROM devices d WHERE d.order_id = orders.id AND substr(d.machine, 1, length(?${i})) = ?${i})`,
      );
    }
    // 两个分支都不命中（超长且非 hex）→ 不加筛选条件，绝不生成空括号 SQL。
    if (parts.length) orderWhere.push("(" + parts.join(" OR ") + ")");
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

  // ── 授权 + 设备报到：按订单分组内联（Grabber 订单表「设备」列同构）──
  // licenses = 已激活（有签发记录）；devices = 设备机器码报到（可能尚未激活）。
  // 同一机器码两者都有时只保留 license（已激活状态更权威）。
  const { results: licRows } = await env.OPS_DB
    .prepare(
      "SELECT id, order_id, machine, substr(machine,1,16) || '…' AS machine_hint, edition, created_at, revoked_at FROM licenses ORDER BY created_at DESC LIMIT 500"
    )
    .all();
  const devicesByOrder = new Map<
    string,
    Array<{
      kind: "license" | "checkin";
      id?: string;
      machine: string;
      machine_hint: string;
      revoked_at: number | null;
      last_seen_at?: number;
      platform?: string | null;
      app_version?: string | null;
    }>
  >();
  const licensedMachines = new Set<string>();
  for (const l of licRows ?? []) {
    const arr = devicesByOrder.get(l.order_id) ?? [];
    arr.push({
      kind: "license",
      id: l.id,
      machine: l.machine,
      machine_hint: l.machine_hint,
      revoked_at: l.revoked_at,
    });
    devicesByOrder.set(l.order_id, arr);
    licensedMachines.add(l.machine);
  }

  // 设备报到：已绑定订单的并入订单设备列；未绑定（order_id IS NULL）进独立列表。
  const { results: deviceRows } = await env.OPS_DB
    .prepare(
      "SELECT machine, order_id, platform, app_version, first_seen_at, last_seen_at FROM devices WHERE unbound_at IS NULL AND order_id IS NOT NULL ORDER BY last_seen_at DESC LIMIT 500"
    )
    .all();
  for (const d of deviceRows ?? []) {
    if (licensedMachines.has(d.machine)) continue; // 已激活设备以 license 为准
    const arr = devicesByOrder.get(d.order_id) ?? [];
    arr.push({
      kind: "checkin",
      machine: d.machine,
      machine_hint: d.machine.slice(0, 16) + "…",
      revoked_at: null,
      last_seen_at: d.last_seen_at,
      platform: d.platform,
      app_version: d.app_version,
    });
    devicesByOrder.set(d.order_id, arr);
  }
  const orders = (orderRows ?? []).map((o) => ({ ...o, devices: devicesByOrder.get(o.id) ?? [] }));

  // 未关联订单的设备（试用中 / 未填订单号）：独立列表供运维排查。
  const { results: orphanDevices } = await env.OPS_DB
    .prepare(
      "SELECT machine, substr(machine,1,16) || '…' AS machine_hint, platform, app_version, first_seen_at, last_seen_at, unbound_at FROM devices WHERE order_id IS NULL OR unbound_at IS NOT NULL ORDER BY last_seen_at DESC LIMIT 50"
    )
    .all();
  const deviceStats = await env.OPS_DB
    .prepare(
      "SELECT COUNT(*) AS total, " +
        "SUM(CASE WHEN last_seen_at >= ?1 THEN 1 ELSE 0 END) AS online7d, " +
        "SUM(CASE WHEN order_id IS NOT NULL AND unbound_at IS NULL THEN 1 ELSE 0 END) AS bound " +
        "FROM devices"
    )
    .bind(Date.now() - 7 * 24 * 3600 * 1000)
    .first<{ total: number; online7d: number | null; bound: number | null }>();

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
    deviceStats: {
      total: deviceStats?.total ?? 0,
      online7d: deviceStats?.online7d ?? 0,
      bound: deviceStats?.bound ?? 0,
    },
    orphanDevices: orphanDevices ?? [],
    closedIncidents: closedIncidents ?? [],
    probeRuns: probeRuns ?? [],
    events: events ?? [],
    eventsPage: { limit: evLimit, offset: evOffset, total: evTotalRow?.n ?? 0 },
  });
};
