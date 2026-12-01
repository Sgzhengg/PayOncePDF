#!/usr/bin/env node
/**
 * release-windows.mjs — 把本机 release bundle 发成官网下载的新版本（零依赖，Node 22+）。
 *
 *   node scripts/release-windows.mjs              # 只校验产物 + 打印发版计划，不上传、不写文件
 *   node scripts/release-windows.mjs --publish    # 上传 R2（包 / SHA256SUMS.txt / .sig）并输出替换摘要
 *
 * 前置（缺一不可）：
 *   TAURI_SIGNING_PRIVATE_KEY + _PASSWORD 已设置 → npm run tauri build
 *   node scripts/rename-bundles.mjs --require --windows-only
 * 之后（本脚本故意不做，交由既有门禁）：
 *   把摘要里的字符串同步进官网/文档/契约常量 → npm test → npm run site:deploy
 *   → NODE_USE_ENV_PROXY=1 npm run site:verify -- https://payoncepdf.com
 *
 * 为什么单独成脚本：2026-12-01 用户反馈「做完深度优化却没发版」，根因是此前只提交了
 * 源码/测试/文档，没有走「构建 → 上传 R2 → 改官网直链与哈希」这条链路。脚本默认只读，
 * 显式 --publish 才对外写，避免误发。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLISH = process.argv.includes('--publish');
const conf = JSON.parse(fs.readFileSync(path.join(ROOT, 'src-tauri/tauri.conf.json'), 'utf8'));
const VER = conf.version;
const NAME = `PayOnce-PDF-Setup-${VER}.exe`;
const BUNDLE = path.join(ROOT, 'src-tauri', 'target', 'release', 'bundle', 'nsis');
const EXE = path.join(BUNDLE, NAME);
const SIG = `${EXE}.sig`;
const DL_BASE = 'https://dl.payoncepdf.com';
const PREFIX = `v${VER}`;
const BUCKET = 'payoncepdf-dl';

for (const f of [EXE, SIG]) {
  if (!fs.existsSync(f)) {
    console.error(`缺少产物：${f}\n请先跑 tauri build（带签名环境变量）与 rename-bundles.mjs。`);
    process.exit(1);
  }
}
const buf = fs.readFileSync(EXE);
const hash = crypto.createHash('sha256').update(buf).digest('hex');
const bytes = buf.length;
const mib = (bytes / 1048576).toFixed(2);
const sums = `${hash}  ${NAME}\n`;

// 从当前官网下载页解析「上一版」的值，供调用方做精确替换
const dl = fs.readFileSync(path.join(ROOT, 'site-cloudflare/download.html'), 'utf8');
const prevUrl = dl.match(/https:\/\/dl\.payoncepdf\.com\/(v[\d.]+)\/(PayOnce-PDF-Setup-[\d.]+\.exe)/);
const prevHash = (dl.match(/data-hash="([0-9a-f]{64})"/) || [])[1];
const prevMib = (dl.match(/· ([\d.]+) MiB/) || [])[1];
const prevBytes = (dl.match(/([\d,]+) B \//) || [])[1];

const summary = {
  version: VER,
  file: NAME,
  url: `${DL_BASE}/${PREFIX}/${NAME}`,
  sumsUrl: `${DL_BASE}/${PREFIX}/SHA256SUMS.txt`,
  sigUrl: `${DL_BASE}/${PREFIX}/${NAME}.sig`,
  sha256: hash,
  bytes,
  mib,
  previous: prevUrl
    ? { version: prevUrl[1], file: prevUrl[2], hash: prevHash, bytes: prevBytes, mib: prevMib }
    : null,
  sumsContent: sums,
};
console.log(JSON.stringify(summary, null, 2));

if (!PUBLISH) {
  console.log('\n[check] 只读模式：未上传、未写文件。确认无误后加 --publish 执行发版。');
  process.exit(0);
}

const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'payoncepdf-release-'));
const sumsPath = path.join(stage, 'SHA256SUMS.txt');
fs.writeFileSync(sumsPath, sums);

const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
// Windows 下 npx.cmd 经 cmd 转发，任何含空格的参数值都会被拆成多个参数
// （实测 "attachment; filename=..." 与 "text/plain; charset=utf-8" 都让 wrangler
//  报 Unknown argument）。因此参数值一律不含空白；`.exe` 仍需显式给 attachment，
// 否则浏览器可能内联处理（见 DEPLOYMENT.md「下载托管」），filename 由 URL 兜底。
const uploads = [
  { key: `${PREFIX}/${NAME}`, file: EXE, type: 'application/octet-stream', disp: 'attachment' },
  { key: `${PREFIX}/SHA256SUMS.txt`, file: sumsPath, type: 'text/plain' },
  { key: `${PREFIX}/${NAME}.sig`, file: SIG, type: 'application/octet-stream' },
];
for (const u of uploads) {
  if (/\s/.test(u.type) || (u.disp && /\s/.test(u.disp))) {
    throw new Error(`wrangler 参数值不能含空白：${u.type} / ${u.disp || ''}`);
  }
}

for (const u of uploads) {
  const args = [
    '--yes', 'wrangler', 'r2', 'object', 'put', `${BUCKET}/${u.key}`,
    '--file', u.file, '--content-type', u.type, '--remote',
  ];
  if (u.disp) args.push('--content-disposition', u.disp);
  console.log(`\n上传 ${u.key} …`);
  const r = spawnSync(npx, args, { cwd: ROOT, stdio: 'inherit', shell: process.platform === 'win32' });
  if (r.status !== 0) {
    console.error(`上传失败：${u.key}（退出码 ${r.status}）`);
    process.exit(1);
  }
}

fs.rmSync(stage, { recursive: true, force: true });
console.log(`\n[publish] 已上传 3 个对象到 ${BUCKET}/${PREFIX}/。旧版本目录未删除，可随时回滚。`);
console.log('下一步：用上面的 JSON 摘要更新官网/文档/契约常量，再跑 npm test + site:deploy + site:verify。');
