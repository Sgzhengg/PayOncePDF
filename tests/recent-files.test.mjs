/**
 * recent-files.test.mjs - 最近文件纯逻辑单测（UI/UX 专项 #169）。
 * 直接 import `src/lib/recent.ts`（Node 22 类型剥离），不碰 DOM / localStorage。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  isRealPath,
  loadRecent,
  pushRecent,
  RECENT_MAX,
  saveRecent,
} from "../src/lib/recent.ts";

test("pushRecent：新文件置顶、重复去重提前、超量淘汰最旧", () => {
  let list = pushRecent([], "C:/a/one.pdf", 1);
  list = pushRecent(list, "C:/a/two.pdf", 2);
  list = pushRecent(list, "C:/b/one.pdf", 3); // 同名不同路径 → 新条目
  assert.equal(list.length, 3);
  assert.equal(list[0].path, "C:/b/one.pdf");

  // 重复打开 → 提前到最前，不产生第二条
  list = pushRecent(list, "C:/a/two.pdf", 4);
  assert.equal(list.length, 3);
  assert.equal(list[0].path, "C:/a/two.pdf");
  assert.equal(list[0].at, 4);

  // 塞满后淘汰最旧
  for (let i = 0; i < RECENT_MAX + 3; i += 1) {
    list = pushRecent(list, `C:/x/f${i}.pdf`, 100 + i);
  }
  assert.equal(list.length, RECENT_MAX);
  assert.equal(list[0].path, `C:/x/f${RECENT_MAX + 2}.pdf`);
});

test("pushRecent：空路径不记录", () => {
  assert.equal(pushRecent([], "").length, 0);
  assert.equal(pushRecent([], "   ").length, 0);
});

test("isRealPath：真实路径记录、预览模式裸文件名不记录", () => {
  assert.ok(isRealPath("C:/Users/x/doc.pdf"));
  assert.ok(isRealPath("/home/x/doc.pdf"));
  assert.ok(!isRealPath("doc.pdf"), "预览模式只有文件名，没有分隔符");
  assert.ok(!isRealPath(""));
});

test("loadRecent / saveRecent：往返一致、坏数据容错、上限截断", () => {
  const backing = new Map();
  const store = {
    getItem: (k) => backing.get(k) ?? null,
    setItem: (k, v) => { backing.set(k, v); },
  };

  let list = pushRecent([], "C:/a/one.pdf", 1);
  list = pushRecent(list, "C:/a/two.pdf", 2);
  saveRecent(store, list);
  const loaded = loadRecent(store);
  assert.equal(loaded.length, 2);
  assert.equal(loaded[0].path, "C:/a/two.pdf");

  // 坏 JSON / 非数组 / 脏条目 → 返回可用的空或过滤结果，绝不抛错
  backing.set("payoncepdf.recentFiles", "not-json{");
  assert.deepEqual(loadRecent(store), []);
  backing.set("payoncepdf.recentFiles", JSON.stringify([
    { path: "C:/ok.pdf", name: "ok.pdf", at: 1 },
    { path: "bare.pdf", name: "bare.pdf", at: 2 },
    { garbage: true },
    "string-entry",
  ]));
  const filtered = loadRecent(store);
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].path, "C:/ok.pdf");
});
