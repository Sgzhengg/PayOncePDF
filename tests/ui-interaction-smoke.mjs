// UI 交互冒烟：通过 Chrome DevTools Protocol 在浏览器预览模式下验证
// 「拖放 -> 文件列表 -> 开始处理 -> 进度事件 -> 完成提示 -> 面板切换 -> Esc 取消」链路。
//
// 用法：
//   1) npm run dev                       （预览服务 http://localhost:1420）
//   2) 启动带调试端口的浏览器（Windows 示例，user-data-dir 用独立临时目录）：
//      msedge.exe --headless=new --disable-gpu --remote-debugging-port=9222 \
//        --user-data-dir=<临时目录> http://localhost:1420
//   3) node tests/ui-interaction-smoke.mjs
//
// 每次运行请用全新浏览器实例（或先刷新页面），否则上一次的文件列表与 mock 任务会串扰。
// 仅覆盖浏览器预览模式（mock）；真实 Tauri 窗口的原生对话框与引擎调用需真机验收。
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const CDP_PORT = process.env.CDP_PORT ?? '9222';
async function getPage() {
  for (let i = 0; i < 20; i += 1) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
      const page = list.find((t) => t.type === 'page' && t.url.includes('1420'));
      if (page) return page;
    } catch { /* 端口尚未就绪 */ }
    await sleep(300);
  }
  throw new Error('CDP 页面未就绪');
}

const page = await getPage();
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  ws.onopen = resolve;
  ws.onerror = reject;
});
let seq = 0;
const pending = new Map();
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    pending.get(msg.id)(msg);
    pending.delete(msg.id);
  }
};
function send(method, params = {}) {
  return new Promise((resolve) => {
    const id = ++seq;
    pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });
}
// 无头浏览器在后台标签会冻结 setTimeout（mock 进度靠它推进）。
// 强制把页面置前并模拟聚焦，保证定时器正常触发。
await send('Page.bringToFront');
await send('Emulation.setFocusEmulationEnabled', { enabled: true });

async function evaluate(expression) {
  const r = await send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.text);
  return r.result?.result?.value;
}

// 强制刷新，避免复用同一浏览器实例时上一次的文件列表 / 面板状态串扰。
// 2026-11-21：布局偏好存在 localStorage，上一轮点过「文件」展开后，下一轮 reload
// 仍是展开态，会让「有文件后自动收起」和后续「点开关展开看列表」两条假失败。
// 因此先清布局偏好（主题保留），再刷新，保证每轮都从默认态开始。
try {
  await evaluate("localStorage.removeItem('payoncepdf-layout'); true");
} catch {
  // 页面正在导航时 evaluate 可能失败，reload 后再试一次即可
}
await send('Page.reload', { ignoreCache: true });
await sleep(700);
let ready = false;
for (let i = 0; i < 40; i += 1) {
  ready = await evaluate(
    "Boolean(document.querySelector('.dropzone')) && (document.querySelector('.dropzone-count')?.textContent || '').includes('0 个文件')",
  );
  if (ready) break;
  await sleep(300);
}
if (!ready) throw new Error('页面在 12 秒内未就绪，后续断言不可信');
// DOM 就绪不等于 useEffect 的 Promise 订阅完成；再等一拍，否则首批进度事件会丢。
await sleep(500);

const results = [];
const check = (name, ok, detail) => {
  results.push(`${ok ? 'PASS' : 'FAIL'}  ${name} -- ${detail}`);
};

// 1. 首屏标语与预览横幅
const tagline = await evaluate("document.querySelector('.hero-line')?.textContent?.trim()");
check('首屏标语', tagline === 'Your files never leave this computer.', tagline);
const banner = await evaluate("document.querySelector('.preview-banner')?.textContent?.trim()");
check('预览模式横幅常驻', Boolean(banner && banner.includes('预览模式')), banner?.slice(0, 60));

// 2. 十六个功能入口（F10–F16 范围变更后 + F20 文档比对）
const tools = await evaluate("Array.from(document.querySelectorAll('.tool-btn-label')).map(e => e.textContent.trim())");
check('十六个功能入口', tools.length === 16, tools.join(' / '));
const expectedNew = ['改文字', '批注', '页面', '水印', '导出', '文档对象', '文本转 PDF', '打印与扩展', '文档比对'];
check('新增对标入口齐备', expectedNew.every((t) => tools.includes(t)), expectedNew.map((t) => `${t}:${tools.includes(t)}`).join(' '));
const sidebarScroll = await evaluate("(() => { const e = document.querySelector('.tool-list'); return getComputedStyle(e).overflowY; })()");
check('侧栏可独立滚动（16 项不挤压工作区）', sidebarScroll === 'auto' || sidebarScroll === 'scroll', `overflow-y=${sidebarScroll}`);

// 2b. F18 框选条在浏览器预览模式必须「明确禁用」，不伪造文字坐标或交互
const selNote = await evaluate("document.querySelector('.viewer-selection-bar')?.textContent?.trim()");
check(
  'F18 预览模式框选条明确说明不调用本地引擎',
  Boolean(selNote && selNote.includes('预览模式不调用本地引擎')),
  selNote?.slice(0, 90),
);
const fakeHits = await evaluate("document.querySelectorAll('.viewer-hit, #viewer-sel-text, .viewer-marquee').length");
check('F18 预览模式不伪造框选高亮与输入', fakeHits === 0, `伪造元素=${fakeHits}`);
const selFoot = await evaluate("document.querySelector('.viewer-foot')?.textContent?.trim()");
check('F18 页脚标注框选不可用', Boolean(selFoot && selFoot.includes('框选不可用')), selFoot?.slice(0, 90));

// 3. 模拟拖放两个文件
await evaluate(`(() => {
  const dz = document.querySelector('.dropzone');
  const dt = new DataTransfer();
  dt.items.add(new File([new Uint8Array([37,80,68,70])], 'a.pdf', { type: 'application/pdf' }));
  dt.items.add(new File([new Uint8Array([37,80,68,70])], 'b.pdf', { type: 'application/pdf' }));
  dz.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
  return true;
})()`);
await sleep(400);
// 2026-11-21 布局改版：有文件后底部「文件与导入」自动收起，把高度让给文档画布。
// 所以先确认它确实收起了，再点顶栏「文件」展开，之后才断言列表内容。
const dockAutoHidden = await evaluate("!document.querySelector('.dock')");
check('有文件后文件区自动收起', dockAutoHidden === true, `dock 存在=${!dockAutoHidden}`);
await evaluate("document.querySelector('[data-layout-toggle=\"dock\"]').click(); true");
await sleep(320);
const countText = await evaluate("document.querySelector('.dropzone-count')?.textContent?.trim()");
const rows = await evaluate("document.querySelectorAll('.filelist tbody tr, .filelist li').length");
check('拖放加入文件列表', countText?.includes('2') && rows >= 2, `${countText}; 列表行=${rows}`);

// 4. 开始处理 -> mock 进度 -> 完成
// 先切回 merge：后续面板断言会切换工具，取消测试也依赖一个可运行的长任务。
await evaluate(`(() => {
  Array.from(document.querySelectorAll('.tool-btn')).find(b => b.textContent.includes('合并'))?.click();
  return true;
})()`);
await sleep(200);
const runBtnEnabled = await evaluate("!document.querySelector('button[aria-label=\"开始处理并导出\"]').disabled");
check('有输入后导出按钮可用', runBtnEnabled === true, `disabled=${!runBtnEnabled}`);
await evaluate("document.querySelector('button[aria-label=\"开始处理并导出\"]').click(); true");
// 轮询而非固定 sleep：HMR / CPU 抢占会让 mock 计时器偶发推迟，固定等待会产生假阴性
// （2026-11-20 首次 F18 冒烟即因 0/0 误报一次）。
let midProgress = '';
let cancelEnabled = false;
// 无头浏览器可能把页面当后台标签，setTimeout 被节流到 1s/次；
// 轮询窗口放宽到 12s，避免 mock 12 步进度被误判为假失败。
for (let i = 0; i < 60; i += 1) {
  await sleep(200);
  midProgress = await evaluate("document.querySelector('.progress-count')?.textContent?.trim()");
  cancelEnabled = await evaluate("!Array.from(document.querySelectorAll('.action-row button')).find(b => b.textContent.includes('取消')).disabled");
  if (/[1-9]\s*\/\s*12/.test(midProgress || '') && cancelEnabled === true) break;
}
check('进度事件推进 / 取消按钮可用', /[1-9]\s*\/\s*12/.test(midProgress || '') && cancelEnabled === true, `进度=${midProgress}; 取消可用=${cancelEnabled}`);
let statusText = '';
for (let i = 0; i < 60; i += 1) {
  await sleep(200);
  statusText = await evaluate("document.querySelector('.status-text')?.textContent?.trim()") ?? '';
  if (statusText.includes('预览模式')) break;
}
const doneNote = await evaluate("document.querySelector('.actionbar .inline-note')?.textContent?.trim()");
const fakeOutputs = await evaluate("document.querySelectorAll('.output-list li').length");
check('任务完成且未伪造输出', Boolean(statusText?.includes('预览模式')) && fakeOutputs === 0, `状态=${statusText}; 提示=${doneNote ?? '无'}; 输出条数=${fakeOutputs}`);

// 5. 切换到拆分面板
await evaluate(`(() => {
  const btn = Array.from(document.querySelectorAll('.tool-btn')).find(b => b.textContent.includes('拆分'));
  btn.click(); return true;
})()`);
await sleep(300);
const paramTitle = await evaluate("document.querySelector('.params-header h2')?.textContent?.trim()");
const splitBody = await evaluate("document.querySelector('.params-body')?.textContent?.trim().slice(0, 80)");
check('参数面板随功能切换', paramTitle === '拆分', `标题=${paramTitle}; 内容=${splitBody}`);

// 5b. 新增 F10 改文字面板：查找/替换/边界说明齐全
await evaluate(`(() => {
  const btn = Array.from(document.querySelectorAll('.tool-btn')).find(b => b.textContent.includes('改文字'));
  btn.click(); return true;
})()`);
await sleep(300);
const editTitle = await evaluate("document.querySelector('.params-header h2')?.textContent?.trim()");
const editBody = await evaluate("document.querySelector('.params-body')?.textContent?.trim()");
check(
  'F10 就地改字面板与诚实边界',
  editTitle === '改文字' && Boolean(editBody?.includes('查找')) && Boolean(editBody?.includes('替换为')) && Boolean(editBody?.includes('不重排')),
  `标题=${editTitle}; 含查找/替换/不重排=${editBody?.includes('查找')}/${editBody?.includes('替换为')}/${editBody?.includes('不重排')}`,
);
// 5c. F14 导出面板明示「只导出文字层」
await evaluate(`(() => {
  const btn = Array.from(document.querySelectorAll('.tool-btn')).find(b => b.textContent.includes('导出'));
  btn.click(); return true;
})()`);
await sleep(300);
const exportBody = await evaluate("document.querySelector('.params-body')?.textContent?.trim()");
check('F14 导出版式降级已明示', Boolean(exportBody?.includes('不还原版式')), `含不还原版式=${exportBody?.includes('不还原版式')}`);

// 5d. F15 文档对象（表单 / 脱敏 / 书签）
await evaluate(`(() => {
  const btn = Array.from(document.querySelectorAll('.tool-btn')).find(b => b.textContent.includes('文档对象'));
  btn.click(); return true;
})()`);
await sleep(300);
const objectsBody = await evaluate("document.querySelector('.params-body')?.textContent?.trim()");
check(
  'F15 文档对象面板含脱敏与书签边界',
  Boolean(objectsBody?.includes('真删除文字对象')) && Boolean(objectsBody?.includes('书签管理')),
  `含真删除=${objectsBody?.includes('真删除文字对象')}; 含书签管理=${objectsBody?.includes('书签管理')}`,
);

// 5d-2. F20 文档比对面板：只读说明、开始比对按钮、诚实边界
await evaluate(`(() => {
  const btn = Array.from(document.querySelectorAll('.tool-btn')).find(b => b.textContent.includes('文档比对'));
  btn.click(); return true;
})()`);
await sleep(300);
const cmpTitle = await evaluate("document.querySelector('.params-header h2')?.textContent?.trim()");
const cmpBody = await evaluate("document.querySelector('.params-body')?.textContent?.trim()");
check(
  'F20 文档比对面板与诚实边界',
  cmpTitle === '文档比对' && Boolean(cmpBody?.includes('开始比对')) && Boolean(cmpBody?.includes('只读'))
    && Boolean(cmpBody?.includes('不识别图片')) && Boolean(cmpBody?.includes('扫描件请先走 OCR')),
  `标题=${cmpTitle}; 含开始比对/只读/图片边界/OCR=${cmpBody?.includes('开始比对')}/${cmpBody?.includes('只读')}/${cmpBody?.includes('不识别图片')}/${cmpBody?.includes('扫描件请先走 OCR')}`,
);
// 预览模式点比对不得伪造结果：应如实提示「不调用本地引擎」
await evaluate(`(() => {
  const btn = Array.from(document.querySelectorAll('.params-body button')).find(b => b.textContent.includes('开始比对'));
  btn.click(); return true;
})()`);
await sleep(200);
const cmpMsg = await evaluate("document.querySelector('.params-body')?.textContent?.trim()");
const cmpFakeResult = await evaluate("document.querySelectorAll('.compare-result').length");
check('F20 预览模式比对不伪造结果', cmpFakeResult === 0 && (Boolean(cmpMsg?.includes('请选择旧文件与新文件')) || Boolean(cmpMsg?.includes('预览模式不调用本地引擎'))), `伪造结果块=${cmpFakeResult}; 提示=${cmpMsg?.slice(-60)}`);

// 5e. F16 文本转 PDF 明示「只做纯文本排版」
await evaluate(`(() => {
  const btn = Array.from(document.querySelectorAll('.tool-btn')).find(b => b.textContent.includes('文本转 PDF'));
  btn.click(); return true;
})()`);
await sleep(300);
const createBody = await evaluate("document.querySelector('.params-body')?.textContent?.trim()");
check('F16 文本转 PDF 版式降级已明示', Boolean(createBody?.includes('只做纯文本排版')), `含纯文本排版=${createBody?.includes('只做纯文本排版')}`);

// 5f. F16 打印与扩展：语言包是唯一联网点
await evaluate(`(() => {
  const btn = Array.from(document.querySelectorAll('.tool-btn')).find(b => b.textContent.includes('打印与扩展'));
  btn.click(); return true;
})()`);
await sleep(300);
const shareBody = await evaluate("document.querySelector('.params-body')?.textContent?.trim()");
check(
  'F16 语言包联网边界已明示',
  Boolean(shareBody?.includes('唯一')) && Boolean(shareBody?.includes('不含任何文件')),
  `含唯一=${shareBody?.includes('唯一')}; 含不含任何文件=${shareBody?.includes('不含任何文件')}`,
);
check(
  'F16 语言包清单为 42 种（与 sidecar.rs 一致）',
  Boolean(shareBody?.includes('42 种')),
  `含 42 种=${shareBody?.includes('42 种')}`,
);

// 5g. F13 中文水印：水印支持中文，页眉页脚仍限拉丁字符
await evaluate(`(() => {
  const btn = Array.from(document.querySelectorAll('.tool-btn')).find(b => b.textContent.includes('水印'));
  btn.click(); return true;
})()`);
await sleep(300);
const decorateBody = await evaluate("document.querySelector('.params-body')?.textContent?.trim()");
check(
  'F13 中文水印与页眉页脚边界已区分',
  Boolean(decorateBody?.includes('水印文字支持中文')) && Boolean(decorateBody?.includes('页眉 / 页脚仍用 Helvetica/WinAnsi')),
  `含中文水印=${decorateBody?.includes('水印文字支持中文')}; 含页眉页脚边界=${decorateBody?.includes('页眉 / 页脚仍用 Helvetica/WinAnsi')}`,
);

// 6. 「设置」对话框可打开，页签可切换（2026-11-29：侧栏底部收敛为单个设置入口）
await evaluate(`(() => {
  const btn = Array.from(document.querySelectorAll('.footer-btn')).find(b => b.textContent.includes('设置'));
  btn.click(); return true;
})()`);
await sleep(300);
const dialogTitle = await evaluate("document.querySelector('.dialog h2, [role=dialog] h2')?.textContent?.trim()");
check('底部设置入口可打开对话框', dialogTitle === '设置', `对话框标题=${dialogTitle ?? '未找到'}`);
await evaluate(`(() => {
  const tab = Array.from(document.querySelectorAll('.settings-tab')).find(b => b.textContent.includes('授权'));
  tab.click(); return true;
})()`);
await sleep(200);
const licenseVisible = await evaluate("Boolean(document.querySelector('.settings-content .license-form'))");
const tabSelected = await evaluate("document.querySelector('.settings-tab[aria-selected=true]')?.textContent?.trim()");
check('设置内「授权」页签可切换', licenseVisible && tabSelected === '授权', `选中页签=${tabSelected ?? '未找到'}; 授权表单可见=${licenseVisible}`);

// 7. Esc 关闭对话框；再次运行后用 Esc 取消任务
await evaluate("window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); true");
await sleep(250);
const dialogClosed = await evaluate("!document.querySelector('[role=dialog]')");
check('Esc 关闭对话框', dialogClosed === true, `对话框已关闭=${dialogClosed}`);
await evaluate(`(() => {
  Array.from(document.querySelectorAll('.tool-btn')).find(b => b.textContent.includes('合并'))?.click();
  return true;
})()`);
await sleep(200);
await evaluate("document.querySelector('button[aria-label=\"开始处理并导出\"]').click(); true");
// 等 mock 进度至少推进一步再取消（后台标签 setTimeout 可能被节流）。
for (let i = 0; i < 30; i += 1) {
  await sleep(150);
  const p = await evaluate("document.querySelector('.progress-count')?.textContent?.trim()");
  if (/[1-9]\s*\/\s*12/.test(p || '')) break;
}
await evaluate("window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); true");
let cancelledText = '';
for (let i = 0; i < 30; i += 1) {
  await sleep(150);
  cancelledText = await evaluate("document.querySelector('.status-text')?.textContent?.trim()") ?? '';
  if (cancelledText.includes('已取消')) break;
}
check('Esc 取消运行中任务', Boolean(cancelledText.includes('已取消')), `状态=${cancelledText}`);

// 8. 在线热更：本机记录了已知新版本时，侧栏「设置」亮红点、「关于」页签出现版本提示框。
// 放到最后做，因为要 reload 页面（会清掉 mock 文件列表）；预览模式没有真实更新服务器，
// 用 localStorage 种一条「已知新版本」驱动与桌面版完全相同的 UI 链路。
await evaluate("localStorage.setItem('payoncepdf.updateKnownVersion', '1.1.0'); true");
await send('Page.reload', { ignoreCache: true });
let reloaded = false;
for (let i = 0; i < 40; i += 1) {
  reloaded = await evaluate("Boolean(document.querySelector('.dropzone'))");
  if (reloaded) break;
  await sleep(300);
}
await sleep(600);
const dotVisible = await evaluate("Boolean(document.querySelector('.footer-btn-settings .update-dot'))");
check('有新版本时「设置」按钮亮红点', dotVisible === true, `红点=${dotVisible}`);
await evaluate(`(() => {
  const btn = Array.from(document.querySelectorAll('.footer-btn')).find(b => b.textContent.includes('设置'));
  btn.click(); return true;
})()`);
await sleep(400);
const bannerText = await evaluate("document.querySelector('.update-banner')?.textContent ?? ''");
const bannerButton = await evaluate("Boolean([...document.querySelectorAll('.update-banner .btn')].find(b => b.textContent.includes('立即更新')))");
const bannerVersion = await evaluate("document.querySelector('.update-banner b')?.textContent?.trim()");
check(
  '设置内出现版本提示框（含新版本号与「立即更新」）',
  bannerVersion === '发现新版本 v1.1.0' && bannerButton,
  `提示框=${bannerVersion ?? '未出现'}; 立即更新按钮=${bannerButton}; 全文=${bannerText.slice(0, 60)}`,
);
await evaluate("localStorage.removeItem('payoncepdf.updateKnownVersion'); true");

console.log(results.join('\n'));
const failed = results.filter((r) => r.startsWith('FAIL')).length;
console.log(`\nUI 交互冒烟: ${results.length - failed} PASS / ${failed} FAIL`);
ws.close();
process.exit(failed === 0 ? 0 : 1);
