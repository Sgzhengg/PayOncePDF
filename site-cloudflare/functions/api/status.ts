// GET /api/status —— /api/health 的别名（外部监控习惯用 status）。
import type { Env } from "./_lib/ops_core";
import { json, snapshot } from "./_lib/ops_core";

export const onRequestGet: PagesFunction<Env> = async ({ env }) => {
  const data = await snapshot(env);
  return json(data, 200);
};
