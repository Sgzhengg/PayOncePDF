#!/usr/bin/env node
/**
 * probe_run.mjs — PayOncePDF 外部探测机（零依赖，Node 20+，参考 Grabber scripts/probe_run.py 的定位）
 *
 * 探测三类目标并上报 /api/probe/ingest（Bearer PROBE_TOKEN）：
 *   1. site:*   —— 官网关键页 GET，期望 200 且含 "PayOnce PDF" 标识
 *   2. dl:*     —— R2 直链 HEAD，期望 200 且 Content-Length 与配置的 size_bytes 一致
 *   3. sums:*   —— SHA256SUMS.txt GET，期望 200 且包含对应版本行的 sha256
 *
 * 用法：
 *   node scripts/probe_run.mjs --dry-run            # 只探测打印，不上报
 *   PROBE_INGEST_URL=https://payoncepdf.com/api/probe/ingest \
 *   PROBE_TOKEN=<token> node scripts/probe_run.mjs  # 探测并上报
 *
 * 设计口径：
 *   - 只读不写：探测只发 HEAD/GET，绝不下载完整安装包（Actions 流量与时间考虑）。
 *   - 失败归类 TIMEOUT / HTTP_5XX / HTTP_4XX / SIZE_MISMATCH / MISSING_SHA / FETCH_FAILED。
 *   - SHA-256 全量校验放在本地构建发布流程里（每次发版已人工验过），线上只做体积对账。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CONFIG = JSON.parse(fs.readFileSync(path.join(ROOT, "scripts", "probe-targets.json"), "utf8"));
const SITE_ORIGIN = process.env.PROBE_SITE_ORIGIN || "https://payoncepdf.com";
const TIMEOUT_MS = 15_000;

const dryRun = process.argv.includes("--dry-run");
const INGEST_URL = process.env.PROBE_INGEST_URL;
const PROBE_TOKEN = process.env.PROBE_TOKEN;
if (!dryRun && (!INGEST_URL || !PROBE_TOKEN)) {
  console.error("缺少 PROBE_INGEST_URL / PROBE_TOKEN（或使用 --dry-run）");
  process.exit(1);
}

async function timedFetch(url, opts = {}) {
  const started = Date.now();
  const res = await fetch(url, { ...opts, redirect: "follow", signal: AbortSignal.timeout(TIMEOUT_MS) });
  return { res, ms: Date.now() - started };
}

function classify(res) {
  if (res.status >= 500) return "HTTP_5XX";
  if (res.status >= 400) return "HTTP_4XX";
  return null;
}

const runs = [];

// 1. 官网页面
for (const page of CONFIG.pages) {
  const started = Date.now();
  let ok = false;
  let httpCode = null;
  let errorCode = null;
  let detail = null;
  try {
    const { res, ms } = await timedFetch(SITE_ORIGIN + page.path);
    httpCode = res.status;
    errorCode = classify(res);
    if (!errorCode) {
      const body = await res.text();
      if (/PayOnce PDF/i.test(body)) {
        ok = true;
        detail = `${ms}ms`;
      } else {
        errorCode = "MISSING_MARK";
        detail = "页面缺少 PayOnce PDF 标识（可能被劫持或部署了错误内容）";
      }
    }
  } catch (e) {
    errorCode = /timeout/i.test(e?.message || "") ? "TIMEOUT" : "FETCH_FAILED";
    detail = e?.message || String(e);
  }
  runs.push({ target: page.target, ok, http_code: httpCode, error_code: errorCode, detail, started_at: started });
  console.log(`${ok ? "PASS" : "FAIL"}  ${page.target}  HTTP ${httpCode ?? "—"}  ${detail ?? ""}`);
}

// 2. 下载直链（HEAD + 体积对账）
for (const dl of CONFIG.downloads ?? []) {
  const started = Date.now();
  let ok = false;
  let httpCode = null;
  let errorCode = null;
  let detail = null;
  try {
    const { res, ms } = await timedFetch(dl.url, { method: "HEAD" });
    httpCode = res.status;
    errorCode = classify(res);
    const len = Number(res.headers.get("content-length"));
    if (!errorCode) {
      if (!len || len === dl.size_bytes) {
        ok = true;
        detail = `${ms}ms · Content-Length ${len || "?"} / 预期 ${dl.size_bytes}`;
      } else {
        errorCode = "SIZE_MISMATCH";
        detail = `Content-Length ${len} ≠ 预期 ${dl.size_bytes}（包被替换或配置未更新）`;
      }
    }
  } catch (e) {
    errorCode = /timeout/i.test(e?.message || "") ? "TIMEOUT" : "FETCH_FAILED";
    detail = e?.message || String(e);
  }
  runs.push({
    target: dl.target, ok, http_code: httpCode, size_bytes: ok ? dl.size_bytes : null,
    expected_bytes: dl.size_bytes, error_code: errorCode, detail, started_at: started,
  });
  console.log(`${ok ? "PASS" : "FAIL"}  ${dl.target}  HTTP ${httpCode ?? "—"}  ${detail ?? ""}`);
}

// 3. SHA256SUMS（GET + 内容含对应哈希）
for (const s of CONFIG.sums ?? []) {
  const dl = (CONFIG.downloads ?? []).find((d) => s.target === `sums:${d.target.slice(3)}`);
  const started = Date.now();
  let ok = false;
  let httpCode = null;
  let errorCode = null;
  let detail = null;
  try {
    const { res, ms } = await timedFetch(s.url);
    httpCode = res.status;
    errorCode = classify(res);
    if (!errorCode) {
      const body = await res.text();
      if (dl && dl.sha256 && body.toLowerCase().includes(dl.sha256.toLowerCase())) {
        ok = true;
        detail = `${ms}ms · SUMS 含 ${dl.sha256.slice(0, 12)}…`;
      } else if (dl) {
        errorCode = "MISSING_SHA";
        detail = "SUMS 存在但不含当前版本的哈希";
      } else {
        ok = true;
        detail = `${ms}ms · SUMS 可读`;
      }
    }
  } catch (e) {
    errorCode = /timeout/i.test(e?.message || "") ? "TIMEOUT" : "FETCH_FAILED";
    detail = e?.message || String(e);
  }
  runs.push({ target: s.target, ok, http_code: httpCode, error_code: errorCode, detail, started_at: started });
  console.log(`${ok ? "PASS" : "FAIL"}  ${s.target}  HTTP ${httpCode ?? "—"}  ${detail ?? ""}`);
}

const failed = runs.filter((r) => !r.ok).length;
console.log(`\n探测完成：${runs.length - failed} PASS / ${failed} FAIL`);

if (dryRun) {
  console.log("--dry-run：不上报。");
} else {
  const res = await fetch(INGEST_URL, {
    method: "POST",
    headers: { authorization: `Bearer ${PROBE_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ runs, finished_at: Date.now() }),
    signal: AbortSignal.timeout(20_000),
  });
  const body = await res.text();
  console.log(`上报：HTTP ${res.status} ${body.slice(0, 200)}`);
  if (res.status !== 200) process.exit(1);
}
process.exit(failed > 0 ? 0 : 0); // 探测失败本身不是脚本错误；告警由服务端事件翻转负责
