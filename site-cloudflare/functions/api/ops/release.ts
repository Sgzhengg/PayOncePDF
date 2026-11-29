// POST /api/ops/release —— 登记新版本到发布台账（发版流程的最后一步）。
// 参数校验严格：version / r2_key / size_bytes / sha256 必填；sha256 必须 64 位十六进制。
// 登记后看板的 R2 对账会立即核对该对象的存在性与大小一致性。
import type { Env } from "../_lib/ops_core";
import { json } from "../_lib/ops_core";

interface ReleaseBody {
  version?: string;
  r2_key?: string;
  size_bytes?: number;
  sha256?: string;
  signed?: boolean;
  updater_signed?: boolean;
  notes?: string;
}

export const onRequestPost: PagesFunction<Env> = async ({ env, request }) => {
  let body: ReleaseBody;
  try {
    body = (await request.json()) as ReleaseBody;
  } catch {
    return json({ error: "invalid json" }, 400);
  }
  const version = (body.version ?? "").trim();
  const r2Key = (body.r2_key ?? "").trim();
  const size = Number(body.size_bytes);
  const sha256 = (body.sha256 ?? "").trim().toLowerCase();
  if (!version) return json({ error: "version required" }, 400);
  if (!r2Key) return json({ error: "r2_key required" }, 400);
  if (!Number.isInteger(size) || size <= 0) return json({ error: "size_bytes must be a positive integer" }, 400);
  if (!/^[0-9a-f]{64}$/.test(sha256)) return json({ error: "sha256 must be 64 hex chars" }, 400);

  const now = Date.now();
  await env.OPS_DB
    .prepare(
      "INSERT INTO releases (version, r2_key, size_bytes, sha256, signed, updater_signed, notes, released_at) " +
      "VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) " +
      "ON CONFLICT(version) DO UPDATE SET r2_key=?2, size_bytes=?3, sha256=?4, signed=?5, updater_signed=?6, notes=?7, released_at=?8"
    )
    .bind(version, r2Key, size, sha256, body.signed ? 1 : 0, body.updater_signed ? 1 : 0, body.notes ?? "", now)
    .run();
  await env.OPS_DB
    .prepare("INSERT OR IGNORE INTO site_status (target, state, consecutive_fail, updated_at) VALUES (?1, 'unknown', 0, ?2)")
    .bind(`dl:${version}`, now)
    .run();

  const ua = request.headers.get("user-agent") ?? "";
  await env.OPS_DB
    .prepare("INSERT INTO events (kind, ref, detail, ua, at) VALUES ('ops_release', ?1, ?2, ?3, ?4)")
    .bind(version, `登记 v${version}：${r2Key}（${size} B）`, ua, now)
    .run();
  return json({ ok: true, version });
};
