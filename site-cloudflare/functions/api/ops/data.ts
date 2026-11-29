// GET /api/ops/data —— 运维看板数据聚合（同源 /ops 调用，Basic Auth 由中间件保证）。
import type { Env } from "../_lib/ops_core";
import { json, snapshot } from "../_lib/ops_core";

export const onRequestGet: PagesFunction<Env> = async ({ env }) => {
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
  const { results: orders } = await env.OPS_DB
    .prepare("SELECT id, provider, email, status, amount_cents, currency, seats, created_at, paid_at FROM orders ORDER BY created_at DESC LIMIT 20")
    .all();
  const { results: licenses } = await env.OPS_DB
    .prepare("SELECT id, order_id, substr(machine,1,8) || '…' AS machine_hint, edition, created_at, revoked_at FROM licenses ORDER BY created_at DESC LIMIT 20")
    .all();
  const { results: events } = await env.OPS_DB
    .prepare("SELECT id, kind, ref, detail, at FROM events ORDER BY at DESC LIMIT 30")
    .all();
  const orderStats = await env.OPS_DB
    .prepare(
      "SELECT COUNT(*) AS total, SUM(CASE WHEN status='paid' THEN 1 ELSE 0 END) AS paid, " +
      "SUM(CASE WHEN status='refunded' THEN 1 ELSE 0 END) AS refunded FROM orders"
    )
    .first<{ total: number; paid: number | null; refunded: number | null }>();
  const licenseCount = await env.OPS_DB
    .prepare("SELECT COUNT(*) AS active FROM licenses WHERE revoked_at IS NULL")
    .first<{ active: number }>();

  return json({
    ...snap,
    orders: orders ?? [],
    ordersStats: { total: orderStats?.total ?? 0, paid: orderStats?.paid ?? 0, refunded: orderStats?.refunded ?? 0 },
    licenses: licenses ?? [],
    licensesActive: licenseCount?.active ?? 0,
    closedIncidents: closedIncidents ?? [],
    probeRuns: probeRuns ?? [],
    events: events ?? [],
  });
};
