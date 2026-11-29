// POST /api/ops/resolve —— 手动关闭事件（后台人工处理完成后使用）。
import type { Env } from "../_lib/ops_core";
import { json } from "../_lib/ops_core";

export const onRequestPost: PagesFunction<Env> = async ({ env, request }) => {
  let body: { id?: number; reason?: string };
  try {
    body = (await request.json()) as { id?: number; reason?: string };
  } catch {
    return json({ error: "invalid json" }, 400);
  }
  const id = Number(body.id);
  if (!Number.isInteger(id) || id <= 0) return json({ error: "id required" }, 400);
  const reason = (body.reason ?? "manual").slice(0, 200);

  const now = Date.now();
  const inc = await env.OPS_DB
    .prepare("SELECT id, target FROM incidents WHERE id = ?1 AND closed_at IS NULL")
    .bind(id)
    .first<{ id: number; target: string }>();
  if (!inc) return json({ error: "incident not found or already closed" }, 404);

  await env.OPS_DB
    .prepare("UPDATE incidents SET closed_at = ?1, close_reason = ?2 WHERE id = ?3")
    .bind(now, reason, id)
    .run();
  const ua = request.headers.get("user-agent") ?? "";
  await env.OPS_DB
    .prepare("INSERT INTO events (kind, ref, detail, ua, at) VALUES ('ops_resolve', ?1, ?2, ?3, ?4)")
    .bind(String(id), `手动关闭事件（${reason}）`, ua, now)
    .run();
  return json({ ok: true, id, target: inc.target });
};
