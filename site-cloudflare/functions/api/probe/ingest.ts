// POST /api/probe/ingest —— 外部探测机上报（GitHub Actions scripts/probe_run.mjs）。
// 鉴权：Bearer PROBE_TOKEN（Pages secret；未配置时 503 fail-closed，防止匿名写入探测库）。
// 正文：{ "runs": [ { target, ok, http_code?, size_bytes?, expected_bytes?, error_code?, detail?, started_at?, finished_at? } ] }
import type { Env, ProbeEntry } from "../_lib/ops_core";
import { json, recordProbe } from "../_lib/ops_core";

interface IngestBody {
  runs?: ProbeEntry[];
}

export const onRequestPost: PagesFunction<Env> = async ({ env, request }) => {
  const token = env.PROBE_TOKEN;
  if (!token) return json({ error: "probe ingest disabled: missing PROBE_TOKEN" }, 503);

  const auth = request.headers.get("authorization") ?? "";
  if (auth !== `Bearer ${token}`) return json({ error: "unauthorized" }, 401);

  let body: IngestBody;
  try {
    body = (await request.json()) as IngestBody;
  } catch {
    return json({ error: "invalid json" }, 400);
  }
  const runs = (body.runs ?? []).filter(
    (r) => typeof r?.target === "string" && r.target.length > 0 && typeof r?.ok === "boolean",
  );
  if (runs.length === 0) return json({ error: "no valid runs" }, 400);
  if (runs.length > 50) return json({ error: "too many runs (max 50)" }, 400);

  const result = await recordProbe(env, runs, "probe");
  return json({ ok: true, accepted: runs.length, opened: result.opened.length, closed: result.closed.length });
};
