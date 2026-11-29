// 设备机器码报到（src/lib/device.ts）纯逻辑回归：
//   - orderShapedCode：只有「P + 12 位 hex」形态的激活码才作为订单号上报；
//   - shouldCheckinNow：24h 节流判定，未报到过 / 超时才联网。
import { test } from "node:test";
import assert from "node:assert/strict";

// device.ts 顶部 import 仅在运行期动态加载 backend，静态部分无 Tauri 依赖，
// 直接 import 纯函数即可（无 window 引用路径）。
import { orderShapedCode, shouldCheckinNow } from "../src/lib/device.ts";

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
