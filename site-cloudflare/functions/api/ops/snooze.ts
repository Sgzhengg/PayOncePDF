// POST /api/ops/snooze —— 「标记处理 2h」：静音期间不再推送该 target 的告警（事件照常记录）。
import type { Env } from "../_lib/ops_core";
import { json } from "../_lib/ops_core";

export const onRequestPost: PagesFunction<Env> = async ({ env, request }) => {
  let body: { target?: string };
  try {
    body = (await request.json()) as { target?: string };
  } catch {
    return json({ error: "invalid json" }, 400);
  }
  const target = (body.target ?? "").trim();
  if (!target) return json({ error: "target required" }, 400);

  const now = Date.now();
  const until = now + 2 * 60 * 60 * 1000;
  const exists = await env.OPS_DB.prepare("SELECT target FROM site_status WHERE target = ?1").bind(target).first();
  if (!exists) {
    await env.OPS_DB
      .prepare("INSERT INTO site_status (target, state, consecutive_fail, snooze_until, updated_at) VALUES (?1, 'unknown', 0, ?2, ?3)")
      .bind(target, until, now)
      .run();
  } else {
    await env.OPS_DB
      .prepare("UPDATE site_status SET snooze_until = ?1, updated_at = ?2 WHERE target = ?3")
      .bind(until, now, target)
      .run();
  }
  const ua = request.headers.get("user-agent") ?? "";
  await env.OPS_DB
    .prepare("INSERT INTO events (kind, ref, detail, ua, at) VALUES ('ops_snooze', ?1, '静音 2 小时', ?2, ?3)")
    .bind(target, ua, now)
    .run();
  return json({ ok: true, target, snooze_until: until });
};
