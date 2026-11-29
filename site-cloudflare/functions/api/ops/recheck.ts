// POST /api/ops/recheck —— 看板「立即自检」：同步跑一次读取侧巡检（R2 对账 + stale 判定）。
import type { Env } from "../_lib/ops_core";
import { json, readSideCheck } from "../_lib/ops_core";

export const onRequestPost: PagesFunction<Env> = async ({ env, request }) => {
  const result = await readSideCheck(env);
  const ua = request.headers.get("user-agent") ?? "";
  const ip = request.headers.get("cf-connecting-ip") ?? "";
  await env.OPS_DB
    .prepare("INSERT INTO events (kind, ref, detail, ip, ua, at) VALUES ('ops_recheck', NULL, ?1, ?2, ?3, ?4)")
    .bind(
      `R2 对账 ${result.r2Checks.filter((c) => c.ok).length}/${result.r2Checks.length} 通过` +
        (result.opened.length ? `；新开事件 ${result.opened.join(", ")}` : ""),
      ip,
      ua,
      Date.now(),
    )
    .run();
  return json({ ok: true, ...result });
};
