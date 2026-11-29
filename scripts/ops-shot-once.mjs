// 一次性：无头浏览器带 Basic Auth 打开 https://payoncepdf.com/ops 并截图。
import fs from 'node:fs';

const PORT = '9224';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const auth = 'Basic ' + Buffer.from(
  'payoncepdf:' + fs.readFileSync('E:/payoncepdf-keys/ops-password.txt', 'utf8').trim(),
).toString('base64');

for (let i = 0; i < 30; i += 1) {
  try {
    const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    const p = list.find((t) => t.type === 'page' && t.url.includes('payoncepdf'));
    if (p) {
      const ws = new WebSocket(p.webSocketDebuggerUrl);
      await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
      let id = 0; const pending = new Map();
      ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
      const send = (method, params = {}) => { id += 1; ws.send(JSON.stringify({ id, method, params })); return new Promise((r) => pending.set(id, r)); };
      await send('Network.enable');
      await send('Network.setExtraHTTPHeaders', { headers: { Authorization: auth } });
      await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1200, deviceScaleFactor: 1, mobile: false });
      await send('Page.enable');
      await send('Page.reload', { ignoreCache: true });
      await sleep(4500);
      // 展开订单区与孤儿设备区，滚动到订单表
      await send('Runtime.evaluate', { expression: `(() => {
        document.getElementById('ops-orders').open = true;
        document.getElementById('ops-orphans').open = true;
        document.getElementById('ops-orders').scrollIntoView();
        return document.querySelectorAll('#orders tbody tr').length + ' rows';
      })()`, returnByValue: true });
      await sleep(900);
      const shot = await send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync('tests/out/ops-orders-v7.png', Buffer.from(shot.result.data, 'base64'));
      // console 错误检查
      await send('Runtime.evaluate', { expression: 'window.__errs || "no-console-errs"', returnByValue: true });
      console.log('saved tests/out/ops-orders-v7.png');
      ws.close();
      process.exit(0);
    }
  } catch { /* 未就绪 */ }
  await sleep(300);
}
throw new Error('CDP 页面未就绪');
