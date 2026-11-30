/**
 * F10 体验化：previewEditLayout（输入即所见预览布局）的纯几何单测。
 * 与 tests/selection-geometry.test.mjs 同口径：无 DOM、无 React。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { estimateRectEditWidth, previewEditLayout } from "../src/lib/selection.ts";

/** 造一行 CJK 字符：每字 12pt 高、12pt 宽，基线外接框 bottom=100。 */
function cjkRow(n, bottom = 100) {
  return Array.from({ length: n }, (_, i) => ({
    index: i,
    ch: "中",
    left: 50 + i * 12,
    right: 50 + i * 12 + 12,
    bottom,
    top: bottom + 12,
  }));
}

test("previewEditLayout：基本布局——擦除区含垂直余量、基线在底部偏上、字号按 tight bounds 折算", () => {
  const chars = cjkRow(4);
  const hits = [0, 1, 2, 3];
  const layout = previewEditLayout(chars, hits, "测试", null);
  assert.ok(layout, "有效选区必须返回布局");
  // 字号 = 高度 12 / 0.72 ≈ 16.7pt
  assert.ok(Math.abs(layout.fontSizePt - 12 / 0.72) < 0.01);
  // 擦除区垂直余量 = 0.15em
  assert.ok(layout.eraseRect.bottom < 100, "擦除区应盖住字形底部");
  assert.ok(layout.eraseRect.top > 112, "擦除区应盖住字形顶部");
  assert.equal(layout.eraseRect.left, 50);
  assert.equal(layout.eraseRect.right, 50 + 4 * 12);
  // 基线 = bottom + 0.2em
  assert.ok(Math.abs(layout.originY - (100 + layout.fontSizePt * 0.2)) < 0.01);
  assert.equal(layout.originX, 50);
  // 无溢出估算时字距为 0，绝不拉伸
  assert.equal(layout.letterSpacingPt, 0);
});

test("previewEditLayout：替换更宽时压缩字距（负值），更窄时不拉伸", () => {
  // 原文 4 个 CJK（宽 48pt），替换 6 个 CJK → 明显更宽，应给负字距
  const chars = cjkRow(4);
  const hits = [0, 1, 2, 3];
  const est = estimateRectEditWidth(chars, hits, "测试测试测试");
  assert.ok(est && est.likelyOverflow, "六个全角字替换四个必然溢出");
  const layout = previewEditLayout(chars, hits, "测试测试测试", est);
  assert.ok(layout && layout.letterSpacingPt < 0, "溢出时字距必须为负（压缩）");

  const est2 = estimateRectEditWidth(chars, hits, "ab");
  assert.ok(est2 && !est2.likelyOverflow);
  const layout2 = previewEditLayout(chars, hits, "ab", est2);
  assert.ok(layout2 && layout2.letterSpacingPt === 0, "不溢出时绝不压缩");
});

test("previewEditLayout：单字符替换不给字距（无处可摊）、空选区返回 null", () => {
  const chars = cjkRow(4);
  const est = estimateRectEditWidth(chars, [0, 1, 2, 3], "测试测试测试");
  assert.ok(est);
  const single = previewEditLayout(chars, [0, 1, 2, 3], "长", est);
  assert.ok(single && single.letterSpacingPt === 0, "单字符无字距可用");

  assert.equal(previewEditLayout(chars, [], "x", null), null);
});

test("previewEditLayout：混合行高中取中位高度（不 skyrocket）", () => {
  // 三个正常字 + 一个异常高的字符框（上下伸部），中位数应仍取 12pt
  const chars = [
    ...cjkRow(3),
    { index: 3, ch: "长", left: 86, right: 98, bottom: 95, top: 130 },
  ];
  const layout = previewEditLayout(chars, [0, 1, 2, 3], "测试", null);
  assert.ok(layout);
  assert.ok(Math.abs(layout.fontSizePt - 12 / 0.72) < 0.01, "中位高度应为 12pt");
});
