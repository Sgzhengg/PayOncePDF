// 设备机器码报到（src/lib/device.ts）纯逻辑回归：
//   - orderShapedCode：只有「P + 12 位 hex」形态的激活码才作为订单号上报；
//   - shouldCheckinNow：24h 节流判定，未报到过 / 超时才联网。
import { test } from "node:test";
import assert from "node:assert/strict";

// device.ts 顶部 import 仅在运行期动态加载 backend，静态部分无 Tauri 依赖，
// 直接 import 纯函数即可（无 window 引用路径）。
import fs from "node:fs";
import {
  ANCHOR_MIN_MS,
  deviceReportingEnabled,
  orderShapedCode,
  setDeviceReporting,
  shouldCheckinNow,
  shouldSyncAnchor,
} from "../src/lib/device.ts";

const readSrc = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("orderShapedCode: 订单号形态（P+12hex）原样大写返回", () => {
  assert.equal(orderShapedCode("p0757bb39254f"), "P0757BB39254F");
  assert.equal(orderShapedCode("  P0757BB39254F\n"), "P0757BB39254F");
});

test("orderShapedCode: 非订单号形态一律不上报（PAYONCE- 离线码 / 任意文本）", () => {
  assert.equal(orderShapedCode("PAYONCE-ABCD-EFGH-1234"), null);
  assert.equal(orderShapedCode(""), null);
  assert.equal(orderShapedCode(null), null);
  assert.equal(orderShapedCode("P123"), null); // 不足 12 位
  assert.equal(orderShapedCode("P0757BB39254Z"), null); // 含非 hex 字符
  assert.equal(orderShapedCode("hello@payoncepdf.com"), null);
});

test("shouldCheckinNow: 未报到过 → 立即上报", () => {
  assert.equal(shouldCheckinNow(undefined, 1_000), true);
});

test("shouldCheckinNow: 24h 内 → 跳过；超过 24h → 上报", () => {
  const now = 1_700_000_000_000;
  assert.equal(shouldCheckinNow(now - 23 * 3600 * 1000, now), false);
  assert.equal(shouldCheckinNow(now - 24 * 3600 * 1000, now), true);
  assert.equal(shouldCheckinNow(now - 25 * 3600 * 1000, now), true);
});

// ── 1.0.3 P0 回归：CSP 放行、服务端锚点、订单号即卡密、后台可见性 ──────────
test('CSP connect-src 放行官网 origin（否则 WebView 静默拦截机器码上报）', () => {
  const conf = JSON.parse(readSrc('src-tauri/tauri.conf.json'));
  const csp = conf.app.security.csp;
  assert.match(csp, /connect-src[^;]*https:\/\/payoncepdf\.com/, 'connect-src 必须包含官网域名');
  assert.match(csp, /dl\.payoncepdf\.com/, '下载域名一并放行');
});

test('服务端锚点时间必须合理，未来时间 / 远古脏数据一律拒绝', () => {
  const now = 1_796_000_000_000;
  assert.equal(shouldSyncAnchor(now - 86_400_000, now), true);
  assert.equal(shouldSyncAnchor(now + 3 * 86_400_000, now), false);
  assert.equal(shouldSyncAnchor(ANCHOR_MIN_MS - 1, now), false);
  assert.equal(shouldSyncAnchor('1796000000000', now), false);
  assert.equal(shouldSyncAnchor(undefined, now), false);
  assert.equal(shouldSyncAnchor(Number.NaN, now), false);
});

test('设备报到开关默认开启，可关闭（无 localStorage 时保守默认开）', () => {
  assert.equal(deviceReportingEnabled(), true);
  // Node 环境没有 localStorage，set 后仍是默认开：验证调用不抛错即可。
  assert.doesNotThrow(() => setDeviceReporting(false));
});

test('checkin 三个分支都返回 serverNow / firstSeenAt', () => {
  const s = readSrc('site-cloudflare/functions/api/device/checkin.ts');
  assert.match(s, /SELECT id, order_id, unbound_at, first_seen_at FROM devices/);
  assert.equal((s.match(/serverNow: now/g) || []).length, 3, '首次 / 改绑 / 心跳都要返回首见时间');
  assert.equal((s.match(/firstSeenAt:/g) || []).length, 3);
});

test('客户端把 firstSeenAt 交给 Rust 写持久锚点，且命令已注册', () => {
  const device = readSrc('src/lib/device.ts');
  assert.match(device, /syncTrialAnchor\(data\.firstSeenAt/);
  assert.match(device, /shouldSyncAnchor\(data\.firstSeenAt/);
  const backend = readSrc('src/lib/backend.ts');
  assert.match(backend, /syncTrialAnchor: "sync_trial_anchor"/);
  assert.match(readSrc('src-tauri/src/lib.rs'), /commands::app::sync_trial_anchor/);
});

test('订单号即卡密：后台签发的 P+12hex 能在客户端通过格式校验', () => {
  const rust = readSrc('src-tauri/src/license.rs');
  assert.match(rust, /fn is_order_shaped_key/);
  assert.match(rust, /fn validate_key_format[\s\S]*is_order_shaped_key/);
  assert.equal(orderShapedCode('P087EC3704579'), 'P087EC3704579');
});

test('试用凭据存到与 identifier 无关的持久目录，三处取最早', () => {
  const rust = readSrc('src-tauri/src/license.rs');
  assert.match(rust, /fn durable_dir/);
  assert.match(rust, /LOCALAPPDATA/);
  assert.match(rust, /fn resolve_trial/);
  assert.match(rust, /fn sync_trial_anchor/);
  assert.match(rust, /reinstall_after_uninstall_uses_durable_record/);
});

test('运维后台：已报到设备表默认展开，支持手动绑定订单', () => {
  const html = readSrc('site-cloudflare/ops.html');
  assert.match(html, /<details open id="ops-orphans"/);
  assert.match(readSrc('site-cloudflare/ops.js'), /\/api\/ops\/device-bind/);
  assert.match(readSrc('site-cloudflare/functions/api/ops/data.ts'), /unbound_at IS NOT NULL/);
  assert.match(readSrc('site-cloudflare/functions/api/ops/device-bind.ts'), /order not found/);
});
