#!/usr/bin/env node
/**
 * verify-cloudflare-site.mjs — PayOncePDF 官网部署前后验收（零依赖，Node 22+）
 *
 *   node scripts/verify-cloudflare-site.mjs                          # 只查本地文件
 *   node scripts/verify-cloudflare-site.mjs http://127.0.0.1:8902     # 查本地预览
 *   node scripts/verify-cloudflare-site.mjs https://xxx.pages.dev      # 查线上站
 *
 * 退出码 0 = 无阻断项；1 = 存在阻断项。WARN 不阻断（例如本地普通静态服务器
 * 不支持 _redirects 干净路径）。
 *
 * 本地检查同时被 deploy-cloudflare-site.mjs 复用，作为部署前的门禁。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SITE = path.join(ROOT, 'site-cloudflare');

export const PAGES = [
  'index.html',
  'download.html',
  'mac.html',
  'pricing.html',
  'help.html',
  'privacy.html',
  'terms.html',
  'en/index.html',
  'en/download.html',
  'en/mac.html',
  'en/pricing.html',
  'en/help.html',
  'en/privacy.html',
  'en/terms.html',
];

const REQUIRED = [
  ...PAGES,
  'styles.css',
  '_headers',
  '_redirects',
  'wrangler.toml',
  'README.md',
  'verify-sha256.js',
  'get-build.js',
  // SEO 基础（2026-12-01）：抓取指引与站点地图
  'robots.txt',
  'sitemap.xml',
  // 运维后台（2026-11-29）：看板页 + 外部脚本（CSP script-src 'self' 禁内联）
  'ops.html',
  'ops.js',
];

// 干净路径只在 Cloudflare Pages / 专用预览脚本下生效，页面内链接必须直连 .html
const CLEAN_PATH = /^\/(?:download|mac|pricing|help|privacy|terms|en|en\/(?:download|mac|pricing|help|privacy|terms))\/?$/;
const VOID_TAGS = new Set([
  'meta', 'link', 'br', 'hr', 'img', 'input', 'source', 'wbr',
  'area', 'base', 'col', 'embed', 'param', 'track',
]);

const OK = (s) => `\x1b[32m${s}\x1b[0m`;
const BAD = (s) => `\x1b[31m${s}\x1b[0m`;
const WARN = (s) => `\x1b[33m${s}\x1b[0m`;

function tagBalance(html) {
  // 去掉注释与 script/style 内容，避免 JSON-LD / CSS 里的 "<" 干扰栈检查
  const cleaned = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');
  const stack = [];
  const errors = [];
  const re = /<\/?([a-zA-Z][a-zA-Z0-9-]*)\b[^>]*>/g;
  let m;
  while ((m = re.exec(cleaned)) !== null) {
    const raw = m[0];
    const tag = m[1].toLowerCase();
    if (raw.startsWith('<!')) continue;
    if (raw.endsWith('/>') || VOID_TAGS.has(tag)) continue;
    if (raw.startsWith('</')) {
      if (stack.length === 0) errors.push(`多余 </${tag}>`);
      else if (stack[stack.length - 1] === tag) stack.pop();
      else errors.push(`期望 </${stack[stack.length - 1]}> 却是 </${tag}>`);
    } else {
      stack.push(tag);
    }
  }
  if (stack.length) errors.push(`未闭合 ${stack.join(',')}`);
  return errors;
}

function printResults(results, blockers, warnings) {
  for (const r of results) {
    console.log(`  ${r.ok ? OK('PASS') : BAD('FAIL')}  ${r.name}: ${r.detail}`);
  }
  for (const w of warnings) console.log(`  ${WARN('WARN')}  ${w}`);
  if (blockers.length) {
    console.log(`\n=> 存在 ${blockers.length} 项阻断，禁止部署 / 上线`);
  } else {
    console.log('\n=> 官网验收通过（无阻断项）');
  }
}

/** 本地文件层验收。返回 { results, blockers, warnings, stats }。 */
export function checkLocalFiles() {
  const results = [];
  const blockers = [];
  const warnings = [];
  const add = (name, ok, detail) => {
    results.push({ name, ok, detail });
    if (!ok) blockers.push(`${name}: ${detail}`);
  };
  const read = (p) => fs.readFileSync(path.join(SITE, p), 'utf8');

  const missing = REQUIRED.filter((p) => !fs.existsSync(path.join(SITE, p)));
  add('必需文件齐全', missing.length === 0,
    missing.length ? `缺少 ${missing.join(', ')}` : `${REQUIRED.length} 个文件`);

  // 部署目录卫生：Cloudflare 会把目录内所有文件当静态资源发布
  const junk = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (ent.name === '__pycache__') junk.push(path.relative(SITE, p));
        walk(p);
      } else if (/\.(py|pyc)$/i.test(ent.name)) {
        junk.push(path.relative(SITE, p));
      }
    }
  };
  if (fs.existsSync(SITE)) walk(SITE);
  add('部署目录卫生', junk.length === 0,
    junk.length ? `混入 ${junk.join(', ')}` : '无 .py / .pyc / __pycache__');

  const balanceIssues = [];
  const navIssues = [];
  const linkIssues = [];
  const seoIssues = [];
  const priceIssues = [];
  let linkCount = 0;
  let ariaDisabled = 0;
  let fakeGumroad = 0;

  for (const p of PAGES) {
    if (!fs.existsSync(path.join(SITE, p))) continue;
    const html = read(p);

    const bal = tagBalance(html);
    if (bal.length) balanceIssues.push(`${p}: ${bal.slice(0, 2).join('; ')}`);

    const nav = html.match(/<nav\s+class="links"[^>]*>([\s\S]*?)<\/nav>/i);
    const anchors = nav ? [...nav[1].matchAll(/<a\b[^>]*>/gi)] : [];
    const active = anchors.filter((a) => /class="[^"]*\bactive\b/i.test(a[0])).length;
    if (anchors.length !== 4 || active !== 1) {
      navIssues.push(`${p}: ${anchors.length} 项 / ${active} active`);
    }

    const hrefs = [...html.matchAll(/<a\b[^>]*\bhref="([^"]*)"/gi)].map((m) => m[1]);
    linkCount += hrefs.length;
    for (const h of hrefs) {
      if (/^(https?:|mailto:|#)/i.test(h)) continue;
      const t = h.split('#')[0].split('?')[0];
      if (!t) continue;
      if (CLEAN_PATH.test(t)) linkIssues.push(`${p}: 干净路径残留 ${h}`);
      if (!fs.existsSync(path.join(SITE, t.replace(/^\//, '')))) {
        linkIssues.push(`${p}: 死链 ${h}`);
      }
    }

    const canonical = /rel="canonical"/i.test(html);
    const langs = ['en', 'zh-CN', 'x-default'].every((l) => html.includes(`hreflang="${l}"`));
    if (!canonical || !langs) seoIssues.push(`${p}: canonical=${canonical} hreflang=${langs}`);

    if (p.endsWith('pricing.html')) {
      if (!html.includes('$39') || !html.includes('¥199')) {
        priceIssues.push(`${p}: 未标注 $39 / ¥199 单一标价`);
      }
    }
    if (/\$29|¥149/.test(html)) priceIssues.push(`${p}: 残留早鸟价 $29 / ¥149`);
    ariaDisabled += (html.match(/aria-disabled="true"/g) || []).length;
    fakeGumroad += (html.match(/href="https:\/\/gumroad\.com\/l\//gi) || []).length;
  }

  add(`${PAGES.length} 页标签配平`, balanceIssues.length === 0,
    balanceIssues.length ? balanceIssues.join(' | ') : '全部配平');
  // 主导航固定四项；Mac 版下载页是独立芯片 + 顶栏 + 移动菜单 + footer 四处入口，不占导航项
  add(`${PAGES.length} 页导航 4 项 / 1 active`, navIssues.length === 0,
    navIssues.length ? navIssues.join(' | ') : '全部正确');
  add('站内链接可达', linkIssues.length === 0,
    linkIssues.length ? linkIssues.slice(0, 4).join(' | ') : `${linkCount} 条全部直连 .html`);
  add('canonical / hreflang', seoIssues.length === 0,
    seoIssues.length ? seoIssues.join(' | ') : `${PAGES.length} 页齐全`);
  add('价格口径', priceIssues.length === 0,
    priceIssues.length ? priceIssues.join(' | ') : '$39 / ¥199 单一标价');
  add('Gumroad 占位', ariaDisabled === 2 && fakeGumroad === 0,
    `aria-disabled=${ariaDisabled} / 假直链=${fakeGumroad}`);

  // 2026-12-01 SEO 深度优化：robots / sitemap / 分享卡（og/twitter）
  const robotsOk = (() => {
    if (!fs.existsSync(path.join(SITE, 'robots.txt'))) return false;
    const t = read('robots.txt');
    return t.includes('Sitemap: https://payoncepdf.com/sitemap.xml') && t.includes('Allow: /');
  })();
  const sitemapOk = (() => {
    if (!fs.existsSync(path.join(SITE, 'sitemap.xml'))) return false;
    const t = read('sitemap.xml');
    const locs = [...t.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
    const expected = PAGES.map((p) => `https://payoncepdf.com/${
      p === 'index.html' ? '' : p === 'en/index.html' ? 'en/' : p.replace(/\.html$/, '')
    }`);
    return locs.length === PAGES.length && expected.every((u) => locs.includes(u));
  })();
  const ogMissing = PAGES.filter((p) => {
    const h = read(p);
    return !(h.includes('property="og:title"') && h.includes('property="og:description"')
      && h.includes('property="og:url"') && h.includes('name="twitter:card"'));
  });
  add('robots.txt / sitemap.xml',
    robotsOk && sitemapOk,
    robotsOk && sitemapOk
      ? `robots 指向 sitemap；sitemap 覆盖全部 ${PAGES.length} 个干净 URL`
      : `robots=${robotsOk} / sitemap（${PAGES.length} URL 齐全）=${sitemapOk}`);
  add(`${PAGES.length} 页 OG 分享卡`, ogMissing.length === 0,
    ogMissing.length ? `缺 og:title/description/url：${ogMissing.join(', ')}` : 'og + twitter:card 齐全');

  // 2026-12-01 新增 Mac 版下载页：双渠道讲清、未发布状态诚实披露、绝不放假下载直链
  const macIssues = [];
  for (const p of ['mac.html', 'en/mac.html']) {
    if (!fs.existsSync(path.join(SITE, p))) { macIssues.push(`${p}: 文件缺失`); continue; }
    const h = read(p);
    const checks = p === 'mac.html'
      ? [[/Gumroad/, 'Gumroad 直发渠道'], [/\.dmg/, '.dmg 交付物'],
         [/Mac App Store/, '商店渠道'], [/Developer ID/, '签名方式'], [/公证/, '公证流程'],
         [/沙箱/, '沙箱差异'], [/收据/, '收据授权'], [/Universal/, 'Universal 构建'],
         [/还没有可下载的安装包/, '未发布状态披露']]
      : [[/Gumroad/, 'Gumroad 直发渠道'], [/\.dmg/, '.dmg 交付物'],
         [/Mac App Store/, '商店渠道'], [/Developer ID/, '签名方式'], [/notariz/i, 'notarization'],
         [/App Sandbox/, 'sandbox'], [/receipt/, 'receipt licensing'], [/Universal/, 'Universal build'],
         [/no downloadable Mac build yet/, 'release status disclosure']];
    for (const [re, label] of checks) {
      if (!re.test(h)) macIssues.push(`${p}: 缺少 ${label}`);
    }
    // 产物未就绪前，任何形如 http(s) 的 .dmg / Gumroad 商品 / App Store 链接都是假直链
    const fakeLinks = [...h.matchAll(/href="(https?:\/\/[^"]+)"/gi)]
      .map((m) => m[1])
      .filter((u) => /gumroad\.com\/l\/|apps\.apple\.com|\.dmg(\?|$)/i.test(u));
    if (fakeLinks.length) macIssues.push(`${p}: 出现未核验的下载/购买直链 ${fakeLinks.join(', ')}`);
  }
  add('Mac 版下载页双渠道与诚实状态', macIssues.length === 0,
    macIssues.length ? macIssues.slice(0, 4).join(' | ') : '中英两页讲清双渠道 + 未发布状态，且无假下载直链');

  if (fs.existsSync(path.join(SITE, '_headers'))) {
    const h = read('_headers');
    add('_headers 安全头', h.includes('Content-Security-Policy') && h.includes('Strict-Transport-Security'),
      h.includes('Content-Security-Policy') && h.includes('Strict-Transport-Security')
        ? 'CSP / HSTS 齐备' : '缺少 CSP 或 HSTS');
  }
  if (fs.existsSync(path.join(SITE, '_redirects'))) {
    const r = read('_redirects');
    const rules = r.split('\n').map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'));
    const rewrites = rules.filter((l) => /\s200\s*$/.test(l));
    const redirects301 = rules.filter((l) => /\s301\s*$/.test(l));
    // Pages 的 source 必须是路径；带 scheme 的域名级规则会被静默忽略（官方标注 ❌）。
    const domainLevel = rules.filter((l) => /^https?:\/\//.test(l));
    const legacy = redirects301.some((l) => l.includes('/index.en.html'))
      && redirects301.some((l) => l.includes('/zh/'));
    add('_redirects 规则均可生效',
      rewrites.length === 0 && redirects301.length >= 2 && domainLevel.length === 0 && legacy,
      rewrites.length
        ? `含 ${rewrites.length} 条 200 rewrite，会与 Pages 的 .html→无扩展名 308 形成无限循环`
        : domainLevel.length
          ? `含 ${domainLevel.length} 条域名级规则，Pages 不支持会静默失效；www 请用 Redirect Rules`
          : `301 跳转 ${redirects301.length} 条 / 域名级规则 0 条 / 200 rewrite 0 条（干净路径由 Pages 原生提供）`);
  }

  // 参考 zhuazhua.video/download：校验值必须与交付文档一致，且校验脚本绝不联网
  const readmeHash = (() => {
    const rp = path.join(ROOT, 'README.md');
    if (!fs.existsSync(rp)) return '';
    const m = fs.readFileSync(rp, 'utf8').match(/SHA-256\s+`([0-9a-f]{64})`/i);
    return m ? m[1] : '';
  })();
  const jsSrc = fs.existsSync(path.join(SITE, 'verify-sha256.js'))
    ? read('verify-sha256.js') : '';
  const pageHashes = ['download.html', 'en/download.html'].map((p) => {
    const fp = path.join(SITE, p);
    if (!fs.existsSync(fp)) return '';
    return (fs.readFileSync(fp, 'utf8').match(/data-hash="([0-9a-f]{64})"/) || [])[1] || '';
  });
  const jsOffline = Boolean(jsSrc)
    && !/\b(?:fetch|XMLHttpRequest|WebSocket|sendBeacon|importScripts)\s*\(/.test(jsSrc);
  add('安装包校验器与交付哈希一致且离线',
    Boolean(readmeHash && jsSrc && jsOffline && /crypto\.subtle\.digest/.test(jsSrc)
      && pageHashes.every((h) => h === readmeHash)),
    readmeHash
      ? `README=${readmeHash.slice(0, 12)}… / 页面=${pageHashes.map((h) => (h || 'MISS').slice(0, 12)).join(',')} / 脚本离线=${jsOffline}`
      : 'README 未找到当前发行包哈希');

  // 2026-11-25：下载页「立即开始 7 天试用」原先直接是 mailto 链接，本机没配默认邮件程序时
  // 点击毫无反应（线上实测复现），用户以为进不了下载页。现在必须是 button + 就地展开的登记面板，
  // 且复制逻辑走 clipboard API、失败回退 execCommand，全程不联网。
  const buildJs = fs.existsSync(path.join(SITE, 'get-build.js')) ? read('get-build.js') : '';
  const dlPages = ['download.html', 'en/download.html'].map((p) => ({
    p,
    html: fs.existsSync(path.join(SITE, p)) ? read(p) : '',
  }));
  const DL_URL = 'https://dl.payoncepdf.com/v1.0.1/PayOnce-PDF-Setup-1.0.1.exe';
  const SUMS_URL = 'https://dl.payoncepdf.com/v1.0.1/SHA256SUMS.txt';
  const entryShapeOk = dlPages.every(({ html }) =>
    /<a[^>]*class="btn primary"[^>]*href="https://////dl//.payoncepdf//.com///v1//.0//.0///PayOnce-PDF-Setup-1//.0//.0//.exe"/.test(html)
    && /<button[^>]*class="btn ghost"[^>]*data-getbuild-open/.test(html)
    && /class="getbuild" id="get-build"/.test(html)
    && /data-copy="email"/.test(html)
    && /data-copy="mail"/.test(html)
    && /src="\/get-build\.js"/.test(html)
    && /aria-live="polite"/.test(html)
    && !/<a[^>]*class="btn primary"[^>]*href="mailto:/.test(html));
  // 直链只能有一个，且必须与校验区/README 描述同一个文件
  const dlLinksUnique = dlPages.every(({ html }) => {
    const found = [...html.matchAll(/https?:\/\/[^\s"']*\.exe/g)].map((m) => m[0]);
    return found.length > 0 && found.every((u) => u === DL_URL);
  });
  const dlDisclosed = dlPages.every(({ html }) =>
    html.includes(SUMS_URL) && /not code-signed|未做代码签名/.test(html));
  const buildJsOk = Boolean(buildJs)
    && /navigator\.clipboard/.test(buildJs)
    && /execCommand\('copy'\)/.test(buildJs)
    && /aria-expanded/.test(buildJs)
    && !/\b(?:fetch|XMLHttpRequest|WebSocket|sendBeacon|importScripts)\s*\(/.test(buildJs);
  add('试用入口是真实直链，mailto 仅作兜底',
    entryShapeOk && buildJsOk && dlLinksUnique && dlDisclosed,
    entryShapeOk && buildJsOk && dlLinksUnique && dlDisclosed
      ? '中英下载页主按钮指向 dl.payoncepdf.com 的 1.0.1 安装包；另给 SHA256SUMS 与未签名披露；邮件面板仅兜底'
      : `按钮/面板=${entryShapeOk} / 脚本=${buildJsOk} / 直链唯一=${dlLinksUnique} / 披露=${dlDisclosed}`);

  return { results, blockers, warnings, stats: { pages: PAGES.length, links: linkCount } };
}

/** HTTP 层验收（本地预览或线上站）。返回 { results, blockers, warnings }。 */
export async function checkHttp(base) {
  const results = [];
  const blockers = [];
  const warnings = [];
  const add = (name, ok, detail) => {
    results.push({ name, ok, detail });
    if (!ok) blockers.push(`${name}: ${detail}`);
  };
  const isLocal = /127\.0\.0\.1|localhost/.test(base);
  const origin = base.replace(/\/$/, '');
  const paths = [
    ...PAGES.map((p) => `/${p}`),
    '/download', '/mac', '/pricing', '/help', '/privacy', '/terms',
    '/en/', '/en/mac', '/en/pricing', '/en/privacy', '/en/terms',
  ];

  const failures = [];
  for (const p of paths) {
    const isClean = CLEAN_PATH.test(p);
    try {
      // 跟随重定向：Cloudflare Pages 会把 /x.html 308 到干净路径 /x，属于预期行为；
      // 若存在循环（例如 200 rewrite 与 308 互相来回），fetch 会抛错并被记为失败。
      const r = await fetch(origin + p, {
        redirect: 'follow',
        signal: AbortSignal.timeout(12_000),
      });
      if (r.status !== 200) {
        if (isClean && isLocal) {
          warnings.push(`${p} → ${r.status}：普通静态服务器不解析 _redirects，请改用 scripts/serve-cloudflare-site.py`);
        } else {
          failures.push(`${p} → HTTP ${r.status}`);
        }
        continue;
      }
      const body = await r.text();
      const title = body.match(/<title>([^<]*)<\/title>/i);
      if (!title || !title[1].trim()) failures.push(`${p} → <title> 缺失`);
      if (!/PayOnce PDF/i.test(body)) failures.push(`${p} → 页面未标识 PayOnce PDF`);
      // Pages 对不存在的路径可能用首页兜底返回 200（本次 /mac.html 上线前实测即如此），
      // 所以 Mac 页必须校验正文标识，不能只看状态码。
      if (/^\/(?:en\/)?mac(?:\.html)?$/.test(p)
        && !/Mac 版下载|Download for Mac/i.test(body)) {
        failures.push(`${p} → 返回的不是 Mac 版下载页（疑似首页兜底）`);
      }
    } catch (e) {
      const msg = e?.message || String(e);
      // 本机存在系统代理时，Node 22 的 fetch 默认直连，可能全部报 "fetch failed"。
      // 这不是站点故障：Node 22.21+ 可用 NODE_USE_ENV_PROXY=1 让 fetch 走环境代理。
      const proxyHint = /fetch failed/i.test(msg)
        && (process.env.HTTPS_PROXY || process.env.https_proxy)
        && !process.env.NODE_USE_ENV_PROXY
        ? '（检测到系统代理，Node fetch 默认不走代理；请用 NODE_USE_ENV_PROXY=1 重跑）'
        : '';
      if (isClean && isLocal) warnings.push(`${p} → ${msg}`);
      else failures.push(`${p} → 请求失败：${msg}${proxyHint}${/redirect/i.test(msg) ? '（疑似重定向循环）' : ''}`);
    }
  }
  add('逐页 HTTP 验收', failures.length === 0,
    failures.length
      ? failures.slice(0, 5).join(' | ') + (failures.length > 5 ? ` …共 ${failures.length} 项` : '')
      : `${paths.length} 条路径均可达（允许 Pages 的 .html→干净路径 308），标题与产品标识齐全`);

  // 运维后台门禁（2026-11-29）：
  //   /ops 必须被 Basic Auth 拦住（401）——fail-closed 证明；503 表示未配 OPS_PASSWORD，也算拦截成功；
  //   /api/health 必须返回 200 JSON 且带 ok 字段（公开端点，供外部健康检查）。
  //   本地预览没有 Functions，跳过这两项（不影响静态门禁）。
  if (!isLocal) {
    try {
      const r = await fetch(origin + '/sitemap.xml', { signal: AbortSignal.timeout(12_000) });
      const body = await r.text();
      const hasMac = body.includes('<loc>https://payoncepdf.com/mac</loc>')
        && body.includes('<loc>https://payoncepdf.com/en/mac</loc>');
      add('线上 sitemap 收录 Mac 版下载页', r.status === 200 && hasMac,
        r.status === 200 ? `HTTP 200 / mac=${body.includes('/mac')} / en/mac=${body.includes('/en/mac')}` : `HTTP ${r.status}`);
    } catch (e) {
      add('线上 sitemap 收录 Mac 版下载页', false, `无法读取：${e?.message || e}`);
    }
    try {
      const r = await fetch(origin + '/ops', { redirect: 'manual', signal: AbortSignal.timeout(12_000) });
      const guarded = r.status === 401 || r.status === 503;
      add('运维看板鉴权（fail-closed）', guarded,
        guarded ? `HTTP ${r.status}（${r.status === 401 ? 'Basic Auth 生效' : '未配置 OPS_PASSWORD，看板停用'}）` : `HTTP ${r.status}——看板未受保护！`);
    } catch (e) {
      add('运维看板鉴权（fail-closed）', false, `无法读取：${e?.message || e}`);
    }
    try {
      const r = await fetch(origin + '/api/health', { signal: AbortSignal.timeout(12_000) });
      const body = await r.json().catch(() => ({}));
      add('运维健康端点', r.status === 200 && typeof body.ok === 'boolean',
        r.status === 200
          ? `ok=${body.ok} degraded=${body.degraded} 目标=${body.sites?.total ?? '?'}（正常 ${body.sites?.green ?? '?'} / 异常 ${body.sites?.red ?? '?'}）事件=${body.incidents?.length ?? '?'}`
          : `HTTP ${r.status}`);
    } catch (e) {
      add('运维健康端点', false, `无法读取：${e?.message || e}`);
    }
  }

  if (!isLocal) {
    try {
      const r = await fetch(origin + '/', { signal: AbortSignal.timeout(12_000) });
      const csp = r.headers.get('content-security-policy');
      const hsts = r.headers.get('strict-transport-security');
      add('线上安全响应头', Boolean(csp && hsts),
        `CSP=${csp ? 'HIT' : 'MISS'} HSTS=${hsts ? 'HIT' : 'MISS'}`);
    } catch (e) {
      add('线上安全响应头', false, `无法读取：${e?.message || e}`);
    }
  } else {
    warnings.push('本地预览不检查 CSP/HSTS（_headers 只在 Cloudflare Pages 生效）');
  }

  return { results, blockers, warnings };
}

async function main() {
  const arg = process.argv[2];
  if (arg === '--help' || arg === '-h') {
    console.log('用法: node scripts/verify-cloudflare-site.mjs [http(s)://站点地址]');
    console.log('不带参数只做本地文件验收；带地址会追加 HTTP 逐页验收。');
    return;
  }
  console.log('=== 本地文件验收 ===');
  const local = checkLocalFiles();
  printResults(local.results, local.blockers, local.warnings);

  let httpBlockers = [];
  if (arg && /^https?:\/\//i.test(arg)) {
    console.log(`\n=== HTTP 验收: ${arg} ===`);
    const http = await checkHttp(arg);
    printResults(http.results, http.blockers, http.warnings);
    httpBlockers = http.blockers;
  } else if (arg) {
    console.log(`\n忽略无法识别的参数 ${arg}（应为 http:// 或 https:// 地址）`);
  }

  const total = local.blockers.length + httpBlockers.length;
  if (total) {
    console.log(`\n共 ${total} 项阻断。`);
    process.exitCode = 1;
  }
}

const isMain = process.argv[1]
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) await main();
