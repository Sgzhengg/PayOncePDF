// GET /api/health —— 与 /api/status 同一份健康快照。
// ok=false / degraded=true 表示监控链路不可信或存在未关闭事件，不无条件宣告成功。
// ?strict=1 时 degraded 返回 503，供只看 HTTP 状态码的外部健康检查使用。
import type { Env } from "./_lib/ops_core";
import { json, snapshot } from "./_lib/ops_core";

export const onRequestGet: PagesFunction<Env> = async ({ env, request }) => {
  const data = await snapshot(env);
  const strict = new URL(request.url).searchParams.get("strict") === "1";
  return json(data, strict && data.degraded ? 503 : 200);
};
