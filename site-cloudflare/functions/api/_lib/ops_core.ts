// 运维后台核心逻辑（参考 Grabber site/functions/api/_lib/ 的一套做法，按 PayOncePDF 裁剪）：
//   - recordProbe：探测结果入库 → site_status 红绿灯翻转 → 连续失败开 P1 / 恢复自动关
//   - readSideCheck：读取侧即巡检——用 R2 绑定直接对账下载对象大小与 releases 台账，
//     并做 STALE_PROBE 判定（探测停摆时看板不再显示假绿）
//   - snapshot：/api/health、/api/status 与看板共用一份快照
//   - notify：可选企业微信 webhook（ALERT_WEBHOOK），未配置时静默跳过
//
// 隐私口径：PayOncePDF 不做客户端遥测，这里的数据只来自外部探测机与读取侧巡检。

export interface Env {
  OPS_DB: D1Database;
  DL: R2Bucket;
  OPS_PASSWORD?: string;
  PROBE_TOKEN?: string;
  ALERT_WEBHOOK?: string;
}

export interface ProbeEntry {
  target: string;
  ok: boolean;
  http_code?: number | null;
  size_bytes?: number | null;
  expected_bytes?: number | null;
  error_code?: string | null;
  detail?: string | null;
  started_at?: number | null;
  finished_at?: number | null;
}

export function json(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extraHeaders },
  });
}

// ── 告警推送（企业微信群机器人；未配置则跳过）───────────────────────────────
export async function notify(env: Env, text: string): Promise<void> {
  const hook = env.ALERT_WEBHOOK;
  if (!hook) return;
  try {
    await fetch(hook, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ msgtype: "text", text: { content: `[PayOncePDF Ops] ${text}` } }),
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    // 告警通道失败不影响主链路
  }
}

function kindForTarget(target: string): string {
  if (target.startsWith("dl:")) return "DOWNLOAD_LINK";
  if (target.startsWith("sums:")) return "SUMS_MISMATCH";
  return "SITE_PAGE";
}

// ── 探测结果入库 + 红绿灯翻转 + 事件开/关 ──────────────────────────────────
export async function recordProbe(env: Env, entries: ProbeEntry[], source: string): Promise<{
  opened: number[];
  closed: number[];
}> {
  const opened: number[] = [];
  const closed: number[] = [];
  const now = Date.now();

  for (const e of entries) {
    const startedAt = e.started_at ?? now;
    await env.OPS_DB
      .prepare(
        "INSERT INTO probe_runs (target, ok, http_code, size_bytes, expected_bytes, error_code, detail, source, started_at, finished_at) " +
        "VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)"
      )
      .bind(
        e.target,
        e.ok ? 1 : 0,
        e.http_code ?? null,
        e.size_bytes ?? null,
        e.expected_bytes ?? null,
        e.error_code ?? null,
        e.detail ?? null,
        source,
        startedAt,
        e.finished_at ?? now,
      )
      .run();

    // 红绿灯翻转
    const row = await env.OPS_DB
      .prepare("SELECT consecutive_fail, snooze_until FROM site_status WHERE target = ?1")
      .bind(e.target)
      .first<{ consecutive_fail: number; snooze_until: number | null }>();
    if (!row) {
      await env.OPS_DB
        .prepare("INSERT INTO site_status (target, state, consecutive_fail, updated_at) VALUES (?1, 'unknown', 0, ?2)")
        .bind(e.target, now)
        .run();
    }
    const consecutive = e.ok ? 0 : ((row?.consecutive_fail ?? 0) + 1);
    await env.OPS_DB
      .prepare(
        "UPDATE site_status SET state = ?1, consecutive_fail = ?2, last_ok_at = ?3, last_fail_at = ?4, last_error_code = ?5, updated_at = ?6 WHERE target = ?7"
      )
      .bind(
        e.ok ? "green" : "red",
        consecutive,
        e.ok ? now : null,
        e.ok ? null : now,
        e.ok ? null : (e.error_code ?? "FAIL"),
        now,
        e.target,
      )
      .run();

    if (!e.ok && consecutive >= 2) {
      const kind = kindForTarget(e.target);
      const dup = await env.OPS_DB
        .prepare("SELECT id FROM incidents WHERE target = ?1 AND kind = ?2 AND closed_at IS NULL LIMIT 1")
        .bind(e.target, kind)
        .first<{ id: number }>();
      if (!dup) {
        const ins = await env.OPS_DB
          .prepare(
            "INSERT INTO incidents (target, kind, level, error_code, summary, opened_at) VALUES (?1, ?2, 'P1', ?3, ?4, ?5)"
          )
          .bind(
            e.target,
            kind,
            e.error_code ?? "FAIL",
            `${e.target} 连续 ${consecutive} 次探测失败${e.detail ? `：${e.detail}` : ""}`,
            now,
          )
          .run();
        const id = ins.meta?.last_row_id;
        if (typeof id === "number") opened.push(id);
        const snoozed = (row?.snooze_until ?? 0) > now;
        if (!snoozed) void notify(env, `P1 事件：${e.target} 连续失败（${e.error_code ?? "FAIL"}）`);
      }
    }

    if (e.ok) {
      const open = await env.OPS_DB
        .prepare("SELECT id FROM incidents WHERE target = ?1 AND closed_at IS NULL")
        .bind(e.target)
        .all<{ id: number }>();
      for (const inc of open.results ?? []) {
        await env.OPS_DB
          .prepare("UPDATE incidents SET closed_at = ?1, close_reason = 'recovered' WHERE id = ?2")
          .bind(now, inc.id)
          .run();
        closed.push(inc.id);
        void notify(env, `事件已恢复自动关闭：${e.target}`);
      }
    }
  }

  return { opened, closed };
}

// ── 读取侧巡检（read-side 即巡检，与定时器解耦）────────────────────────────
// 1. R2 对账：最新 release 的对象必须存在且大小与台账一致（不一致立即开 P1）。
// 2. STALE_PROBE：任一 target 超过 24h 没有探测记录 → 开 P1，恢复后自动关。
// 每次调用幂等：已有同类未关闭事件时不重复开。
const STALE_AFTER_MS = 24 * 60 * 60 * 1000;

async function openIncidentOnce(
  env: Env,
  target: string,
  kind: string,
  level: string,
  summary: string,
  errorCode: string,
  now: number,
): Promise<boolean> {
  const dup = await env.OPS_DB
    .prepare("SELECT id FROM incidents WHERE target = ?1 AND kind = ?2 AND closed_at IS NULL LIMIT 1")
    .bind(target, kind)
    .first<{ id: number }>();
  if (dup) return false;
  await env.OPS_DB
    .prepare("INSERT INTO incidents (target, kind, level, error_code, summary, opened_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
    .bind(target, kind, level, errorCode, summary, now)
    .run();
  void notify(env, `${level} 事件：${summary}`);
  return true;
}

export async function readSideCheck(env: Env): Promise<{
  r2Checks: ProbeEntry[];
  staleTargets: string[];
  opened: string[];
}> {
  const now = Date.now();
  const r2Checks: ProbeEntry[] = [];
  const staleTargets: string[] = [];
  const opened: string[] = [];

  // 1. R2 对账（有 releases 且绑定可用时才做；库为空 / 无绑定时降级为跳过）
  try {
    const { results: releases } = await env.OPS_DB
      .prepare("SELECT version, r2_key, size_bytes FROM releases ORDER BY released_at DESC LIMIT 3")
      .all<{ version: string; r2_key: string; size_bytes: number }>();
    for (const rel of releases ?? []) {
      let ok = false;
      let httpCode: number | null = null;
      let errorCode: string | null = null;
      let detail: string | null = null;
      let actualSize: number | null = null;
      try {
        const obj = await env.DL.head(rel.r2_key);
        if (obj) {
          actualSize = obj.size;
          httpCode = 200;
          ok = obj.size === rel.size_bytes;
          if (!ok) errorCode = "SIZE_MISMATCH";
          detail = `R2 实测 ${obj.size} B / 台账 ${rel.size_bytes} B`;
        } else {
          errorCode = "NOT_FOUND";
          detail = "R2 对象不存在";
        }
      } catch (err) {
        errorCode = "R2_ERROR";
        detail = err instanceof Error ? err.message : String(err);
      }
      const entry: ProbeEntry = {
        target: `dl:${rel.version}`,
        ok,
        http_code: httpCode,
        size_bytes: actualSize,
        expected_bytes: rel.size_bytes,
        error_code: errorCode,
        detail,
        started_at: now,
        finished_at: now,
      };
      r2Checks.push(entry);
      // 读侧观测是权威观测：失败无需连续两次，直接开事件（幂等）
      if (!ok) {
        const kind = errorCode === "NOT_FOUND" ? "DOWNLOAD_LINK" : "SUMS_MISMATCH";
        if (await openIncidentOnce(env, entry.target, kind, "P1", `${entry.target} ${detail ?? ""}`, errorCode ?? "FAIL", now)) {
          opened.push(`${entry.target}:${kind}`);
        }
        await env.OPS_DB
          .prepare("UPDATE site_status SET state = 'red', consecutive_fail = consecutive_fail + 1, last_fail_at = ?1, last_error_code = ?2, updated_at = ?1 WHERE target = ?3")
          .bind(now, errorCode ?? "FAIL", entry.target)
          .run();
      } else {
        const open = await env.OPS_DB
          .prepare("SELECT id FROM incidents WHERE target = ?1 AND closed_at IS NULL AND kind IN ('DOWNLOAD_LINK','SUMS_MISMATCH')")
          .bind(entry.target)
          .all<{ id: number }>();
        for (const inc of open.results ?? []) {
          await env.OPS_DB
            .prepare("UPDATE incidents SET closed_at = ?1, close_reason = 'recovered' WHERE id = ?2")
            .bind(now, inc.id)
            .run();
          void notify(env, `事件已恢复自动关闭：${entry.target}`);
        }
        await env.OPS_DB
          .prepare("UPDATE site_status SET state = 'green', consecutive_fail = 0, last_ok_at = ?1, updated_at = ?1 WHERE target = ?2")
          .bind(now, entry.target)
          .run();
      }
    }
    if (r2Checks.length) {
      await recordProbe(env, r2Checks, "read-side");
    }
  } catch {
    // D1 / R2 绑定不可用：快照层会以 degraded 呈现，这里不再抛出
  }

  // 2. STALE_PROBE：任一 target 超 24h 无探测（读取侧兜底，防止监控整体停摆仍显示全绿）
  try {
    const { results: targets } = await env.OPS_DB
      .prepare("SELECT target FROM site_status")
      .all<{ target: string }>();
    for (const t of targets ?? []) {
      const last = await env.OPS_DB
        .prepare("SELECT MAX(started_at) AS lastAt FROM probe_runs WHERE target = ?1")
        .bind(t.target)
        .first<{ lastAt: number | null }>();
      const lastAt = last?.lastAt ?? 0;
      if (now - lastAt > STALE_AFTER_MS) {
        staleTargets.push(t.target);
        if (await openIncidentOnce(env, t.target, "STALE_PROBE", "P1", `${t.target} 超过 24 小时无探测记录，监控链路可能停摆`, "STALE_PROBE", now)) {
          opened.push(`${t.target}:STALE_PROBE`);
        }
      }
    }
  } catch {
    // 同上：库不可用时快照层呈现 degraded
  }

  return { r2Checks, staleTargets, opened };
}

// ── 健康快照（/api/health、/api/status、看板共用）───────────────────────────
// 数据形状对齐 Grabber /ops（sites / sitesDetail / incidents / heartbeat / metrics），
// 看板 JS 与 Grabber 同构，字段语义一一对应；releases 是 PayOncePDF 追加的发布台账。
const iso = (ms: unknown): string | null =>
  typeof ms === "number" && ms > 0 ? new Date(ms).toISOString() : null;

export async function snapshot(env: Env) {
  // 读取侧即巡检：每次访问都会补跑一次幂等巡检（R2 对账 + stale 判定）
  const readSide = await readSideCheck(env);
  const now = Date.now();

  const { results: statuses } = await env.OPS_DB
    .prepare("SELECT target, state, consecutive_fail, last_ok_at, last_fail_at, last_error_code, snooze_until, updated_at FROM site_status ORDER BY target ASC")
    .all();
  const { results: incidents } = await env.OPS_DB
    .prepare("SELECT id, target, kind, level, error_code, summary, opened_at FROM incidents WHERE closed_at IS NULL ORDER BY opened_at ASC")
    .all();
  const { results: releases } = await env.OPS_DB
    .prepare("SELECT version, size_bytes, sha256, signed, updater_signed, released_at FROM releases ORDER BY released_at DESC LIMIT 5")
    .all();

  const rows = statuses ?? [];
  const openIncidents = incidents ?? [];
  const red = rows.filter((r) => r.state === "red").length;
  const yellow = rows.filter((r) => r.state === "yellow").length;
  const green = rows.filter((r) => r.state === "green").length;
  const unknown = rows.filter((r) => r.state === "unknown").length;

  // 探测机心跳：只认外部探测机（source='probe'）的上报；读取侧巡检随访问触发，
  // 不能用来证明监控链路活着（否则看板永远"心跳正常"，失去停摆兜底意义）。
  const HB_STALE_MS = 12 * 60 * 60 * 1000; // 探测 6h 一轮，12h 无心跳视为停摆
  const hbRow = await env.OPS_DB
    .prepare("SELECT MAX(started_at) AS lastAt FROM probe_runs WHERE source = 'probe'")
    .first<{ lastAt: number | null }>();
  const lastSeen = hbRow?.lastAt ?? null;
  const heartbeat = lastSeen
    ? {
        ok: now - lastSeen < HB_STALE_MS,
        lastSeenAt: iso(lastSeen),
        staleHours: Math.round(((now - lastSeen) / 3600000) * 10) / 10,
      }
    : { ok: false, lastSeenAt: null as string | null, staleHours: null as number | null };

  // 近 7 天平均恢复时长（MTTR），与 Grabber metrics.mttrHours 同义
  const mttrRow = await env.OPS_DB
    .prepare("SELECT AVG(closed_at - opened_at) AS avgMs FROM incidents WHERE closed_at IS NOT NULL AND closed_at > ?1")
    .bind(now - 7 * 86400000)
    .first<{ avgMs: number | null }>();

  const degraded = openIncidents.length > 0 || unknown === rows.length || !heartbeat.ok;
  return {
    ok: openIncidents.length === 0 && heartbeat.ok,
    degraded,
    // Grabber 同构字段
    generatedAt: new Date(now).toISOString(),
    sites: { total: rows.length, green, yellow, unknown, red },
    sitesDetail: rows.map((r) => ({
      site: r.target,
      state: r.state ?? "unknown",
      consecutiveFail: r.consecutive_fail ?? 0,
      updatedAt: iso(r.updated_at),
      lastOkAt: iso(r.last_ok_at),
      lastFailAt: iso(r.last_fail_at),
      lastErrorCode: r.last_error_code ?? null,
      snoozeUntil: iso(r.snooze_until),
      ignored: false,
    })),
    incidents: openIncidents.map((i) => ({
      id: i.id,
      site: i.target,
      level: i.level ?? "P1",
      kind: i.kind ?? "",
      errorCode: i.error_code ?? null,
      since: iso(i.opened_at),
      summary: i.summary ?? null,
    })),
    heartbeat,
    metrics: { mttrHours: mttrRow?.avgMs != null ? Math.round((mttrRow.avgMs / 3600000) * 10) / 10 : null },
    // PayOncePDF 追加：发布台账 + 读取侧结果
    releases,
    readSide: { staleTargets: readSide.staleTargets, opened: readSide.opened },
  };
}
