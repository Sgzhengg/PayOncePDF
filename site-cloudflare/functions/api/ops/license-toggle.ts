// POST /api/ops/license-toggle —— 吊销 / 恢复激活码（对齐 Grabber 后台的「拉黑/解封」）。
// 吊销：激活服务校验时将拒绝该 key；恢复：重新放行。写审计日志。
import type { Env } from "../_lib/ops_core";
import { json } from "../_lib/ops_core";

export const onRequestPost: PagesFunction<Env> = async ({ env, request }) => {
  let body: { id?: string; revoke?: boolean; reason?: string };
  try {
    body = (await request.json()) as { id?: string; revoke?: boolean; reason?: string };
  } catch {
    return json({ error: "invalid json" }, 400);
  }
  const id = (body.id ?? "").trim();
  if (!id) return json({ error: "id required" }, 400);
  if (typeof body.revoke !== "boolean") return json({ error: "revoke (boolean) required" }, 400);

  const now = Date.now();
  const exists = await env.OPS_DB
    .prepare("SELECT revoked_at FROM licenses WHERE id = ?1")
    .bind(id)
    .first<{ revoked_at: number | null }>();
  if (!exists) return json({ error: "license not found" }, 404);
  const revoking = body.revoke;
  if ((revoking && exists.revoked_at != null) || (!revoking && exists.revoked_at == null)) {
    return json({ ok: true, unchanged: true });
  }

  await env.OPS_DB
    .prepare(revoking ? "UPDATE licenses SET revoked_at = ?1 WHERE id = ?2" : "UPDATE licenses SET revoked_at = NULL WHERE id = ?1")
    .bind(...(revoking ? [now, id] : [id]))
    .run();

  const ua = request.headers.get("user-agent") ?? "";
  const ip = request.headers.get("cf-connecting-ip") ?? "";
  await env.OPS_DB
    .prepare("INSERT INTO events (kind, ref, detail, ip, ua, at) VALUES ('ops_license_toggle', ?1, ?2, ?3, ?4, ?5)")
    .bind(id, revoking ? `吊销${body.reason ? " · " + body.reason : ""}` : "恢复使用", ip, ua, now)
    .run();
  return json({ ok: true, id, revoked: revoking });
};
