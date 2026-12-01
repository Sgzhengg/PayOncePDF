// PayOncePDF 运维看板脚本 —— 1:1 移植 Grabber site/ops.html 的 <script> 逻辑，
// 适配差异：① 站点 CSP script-src 'self' → 本文件外置、无内联 onclick（改 addEventListener/赋值）；
//          ② 监控端点为 /api/health（Grabber 同名同形状）与 /api/ops/*；
//          ③ 追加发布台账 / 探测记录 / 订单与授权 / 审计日志四张表。
(() => {
  "use strict";

  function toast(msg) {
    var t = document.getElementById('toast');
    t.textContent = msg;
    t.classList.add('show');
    setTimeout(function(){ t.classList.remove('show'); }, 2200);
  }
  function ago(iso) {
    var t = typeof iso === 'number' ? iso : (iso ? Date.parse(iso) : 0);
    if (!t) return '—';
    var s = Math.max(0, Math.floor((Date.now() - t) / 1000));
    if (s < 60) return s + ' 秒前';
    if (s < 3600) return Math.floor(s / 60) + ' 分钟前';
    return Math.floor(s / 3600) + ' 小时前';
  }
  function fmtDate(ts) {
    if (!ts) return '—';
    var d = typeof ts === 'number' ? new Date(ts) : new Date(Date.parse(ts));
    if (isNaN(d.getTime())) return '—';
    return d.toLocaleString('zh-CN', { hour12: false });
  }
  function fmtBytes(n) {
    if (n == null) return '—';
    if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(2) + ' MiB';
    if (n >= 1024) return (n / 1024).toFixed(1) + ' KiB';
    return n + ' B';
  }
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function esc(v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  // ---------- 目标卡（Grabber siteCard 同构） ----------
  function siteCard(s, actionable) {
    var card = el('div', 'card');
    var row = el('div', 'row');
    var left = el('div');
    var stale = s.updatedAt && Date.parse(s.updatedAt) && (Date.now() - Date.parse(s.updatedAt) > 12 * 3600 * 1000);
    var state = stale ? 'unknown' : (s.state || 'unknown');
    var name = el('div', 'site');
    name.appendChild(el('span', 'dot ' + state));
    name.appendChild(document.createTextNode(s.site));
    left.appendChild(name);
    var meta = el('div', 'meta');
    var err = s.state !== 'green' && s.lastErrorCode ? s.lastErrorCode + ' · ' : '';
    var text = '连续失败 ' + (s.consecutiveFail || 0) + ' 轮 · ' + err + '最后检查 ' + ago(s.updatedAt);
    if (s.lastOkAt) text += ' · 上次正常 ' + ago(s.lastOkAt);
    if (s.lastFailAt) text += ' · 上次失败 ' + ago(s.lastFailAt);
    if (stale) text += ' · 数据可能过期';
    meta.textContent = text;
    left.appendChild(meta);
    row.appendChild(left);
    if (s.snoozeUntil && Date.parse(s.snoozeUntil) > Date.now()) {
      row.appendChild(el('span', 'meta', '已标记处理'));
    }
    card.appendChild(row);
    if (actionable) {
      var actions = el('div', 'actions');
      var b1 = el('button', 'primary', '立即自检');
      b1.onclick = function(){ act('/api/ops/recheck', s.site, '自检完成'); };
      var b2 = el('button', '', '标记处理 2h');
      b2.onclick = function(){ act('/api/ops/snooze', s.site, '已静音 2 小时'); };
      actions.appendChild(b1);
      actions.appendChild(b2);
      card.appendChild(actions);
    }
    return card;
  }
  function act(url, target, okMsg) {
    fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ target: target })
    }).then(function(r){
      return r.json().catch(function(){ return {}; }).then(function(d){ return { ok: r.ok, status: r.status, data: d }; });
    }).then(function(res){
      if (!res.ok) { toast('失败：HTTP ' + res.status); return; }
      toast(okMsg);
      load();
    }).catch(function(){ toast('网络错误'); });
  }

  // ---------- 快照渲染（Grabber render 同构，心跳/停摆兜底已精简） ----------
  function render(data) {
    document.getElementById('updated').textContent = '更新于 ' + ago(data.generatedAt);
    document.getElementById('n-total').textContent = data.sites.total;
    document.getElementById('n-ok').textContent = data.sites.green;
    document.getElementById('n-watch').textContent = (data.sites.yellow || 0) + (data.sites.unknown || 0);
    document.getElementById('n-bad').textContent = data.sites.red;
    document.getElementById('scope-count').textContent = data.sites.total;

    var inc = document.getElementById('incidents');
    inc.innerHTML = '';
    var openIncidents = data.incidents || [];
    if (!openIncidents.length) {
      var ok = el('div', 'card');
      var line = '当前没有需要处理的异常。';
      if (data.metrics && data.metrics.mttrHours != null) {
        line += ' 近 7 天平均恢复时长 ' + data.metrics.mttrHours + ' 小时。';
      }
      ok.appendChild(el('div', 'meta', line));
      inc.appendChild(ok);
    } else {
      openIncidents.forEach(function(i){
        var s = (data.sitesDetail || []).filter(function(x){ return x.site === i.site; })[0] ||
                { site: i.site, state: 'red', consecutiveFail: 0, updatedAt: i.since };
        var card = siteCard(s, true);
        var parts = [i.level];
        if (i.kind) parts.push(i.kind);
        if (i.errorCode) parts.push(i.errorCode);
        parts.push('至今 ' + ago(i.since));
        card.insertBefore(el('div', 'meta', parts.join(' · ')), card.firstChild);
        if (i.summary) card.appendChild(el('div', 'meta', i.summary));
        var actions = el('div', 'actions');
        var close = el('button', '', '关闭事件');
        close.onclick = function(){
          if (!confirm('确认关闭事件 #' + i.id + '（' + i.site + '）？人工处理完成后使用。')) return;
          fetch('/api/ops/resolve', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: i.id, reason: 'manual' })
          }).then(function(r){ return r.json(); }).then(function(d){
            toast(d.ok ? '事件 #' + i.id + ' 已关闭' : '失败：' + (d.error || '未知错误'));
            load();
          }).catch(function(){ toast('网络错误'); });
        };
        actions.appendChild(close);
        card.appendChild(actions);
        inc.appendChild(card);
      });
    }

    var navInc = document.getElementById('navInc');
    if (navInc) {
      if (openIncidents.length) {
        navInc.textContent = openIncidents.length;
        navInc.style.display = 'inline-block';
      } else {
        navInc.style.display = 'none';
      }
    }

    var all = document.getElementById('all');
    all.innerHTML = '';
    (data.sitesDetail || []).forEach(function(s){ all.appendChild(siteCard(s, false)); });
    var n = (data.sitesDetail || []).length;
    var g = data.sites.green || 0;
    var w = (data.sites.yellow || 0) + (data.sites.unknown || 0);
    var r = data.sites.red || 0;
    document.getElementById('all-count').textContent = n;
    document.querySelector('#ops-status > summary').textContent =
      '全部目标（' + n + '）· 正常 ' + g + ' / 观察 ' + w + ' / 异常 ' + r;
  }
  function load() {
    fetch('/api/health?b=' + Date.now(), { headers: { 'accept': 'application/json' } })
      .then(function(r){ return r.json(); })
      .then(render)
      .catch(function(){ document.getElementById('updated').textContent = '加载失败'; });
  }
  load();
  setInterval(load, 60000);

  // ---------- 立即自检 ----------
  var recheckBtn = document.getElementById('recheckBtn');
  recheckBtn.onclick = function(){
    recheckBtn.disabled = true;
    document.getElementById('recheckMsg').textContent = '正在自检…';
    fetch('/api/ops/recheck', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
      .then(function(r){ return r.json().catch(function(){ return {}; }).then(function(d){ return { ok: r.ok, status: r.status, d: d }; }); })
      .then(function(res){
        if (!res.ok) {
          document.getElementById('recheckMsg').textContent = '权限校验未通过（HTTP ' + res.status + '）：请刷新页面，在浏览器弹窗中输入 payoncepdf 和运维密码后重试。';
          toast('失败：HTTP ' + res.status);
          return;
        }
        var d = res.d || {};
        var checks = (d.r2Checks || []).length;
        var passed = (d.r2Checks || []).filter(function(c){ return c.ok; }).length;
        var line = 'R2 对账 ' + passed + '/' + checks + ' 通过';
        if ((d.opened || []).length) line += '；新开事件 ' + d.opened.length + ' 条';
        document.getElementById('recheckMsg').textContent = line;
        toast(line);
        load();
      })
      .catch(function(){
        document.getElementById('recheckMsg').textContent = '网络错误，自检未完成';
        toast('网络错误');
      })
      .then(function(){ recheckBtn.disabled = false; });
  };

  // ---------- 发布台账 ----------
  function renderReleases(rels) {
    var tb = document.querySelector('#releases tbody');
    tb.innerHTML = (rels || []).map(function(r){
      return '<tr><td class="mono">' + esc(r.version) + '</td><td>' + fmtBytes(r.size_bytes) + '</td>' +
        '<td class="mono" title="' + esc(r.sha256) + '">' + esc((r.sha256 || '').slice(0, 12)) + '…</td>' +
        '<td>' + (r.signed ? '已签' : '<span class="pill refunded">未签（如实披露）</span>') + '</td>' +
        '<td>' + (r.updater_signed ? '已签' : '—') + '</td>' +
        '<td>' + fmtDate(r.released_at) + '</td><td>' + esc(r.notes || '—') + '</td></tr>';
    }).join('') || '<tr><td colspan="7" class="msg">暂无登记</td></tr>';
  }
  document.getElementById('relBtn').onclick = function(){
    var v = document.getElementById('relVersion').value.trim();
    var key = document.getElementById('relKey').value.trim();
    var size = parseInt(document.getElementById('relSize').value, 10);
    var sha = document.getElementById('relSha').value.trim();
    var msg = document.getElementById('relMsg');
    if (!/^v?\d+\.\d+\.\d+$/.test(v)) { msg.textContent = '版本号格式应为 1.0.2'; return; }
    if (!key || !/^[0-9a-f]{64}$/i.test(sha)) { msg.textContent = 'R2 key 与 64 位 SHA-256 必填'; return; }
    if (!Number.isFinite(size) || size <= 0) { msg.textContent = '体积（字节）无效'; return; }
    msg.textContent = '登记中…';
    fetch('/api/ops/release', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        version: v.replace(/^v/, ''), r2_key: key, size_bytes: size, sha256: sha.toLowerCase(),
        signed: false, updater_signed: document.getElementById('relUpdater').value === '1',
        notes: document.getElementById('relNotes').value.trim() || null,
      })
    }).then(function(r){ return r.json().catch(function(){ return {}; }).then(function(d){ return { ok: r.ok, status: r.status, d: d }; }); })
      .then(function(res){
        if (!res.ok) { msg.textContent = '失败：' + ((res.d && res.d.error) || ('HTTP ' + res.status)); return; }
        msg.textContent = '已登记 ' + v;
        toast('已登记 ' + v + '，立即自检将核对 R2 对象');
        load();
      })
      .catch(function(){ msg.textContent = '网络错误'; });
  };

  // ---------- 探测记录 / 订单与授权 / 审计日志（/api/ops/data，Basic Auth） ----------
  var api2 = function(p, opt){ return fetch(p, Object.assign({ headers: { 'content-type': 'application/json' } }, opt)); };
  function adminOk(status){
    if (status === 200) return true;
    document.getElementById('ops-orders').open = true;
    toast('权限校验未通过（HTTP ' + status + '）：请刷新页面重新登录');
    return false;
  }

  function renderProbes(runs) {
    var tb = document.querySelector('#probes tbody');
    tb.innerHTML = (runs || []).map(function(p){
      var okCell = p.ok
        ? '<span class="pill paid">PASS</span>'
        : '<span class="pill refunded">FAIL</span>';
      var size = (p.size_bytes != null || p.expected_bytes != null)
        ? fmtBytes(p.size_bytes) + ' / ' + fmtBytes(p.expected_bytes)
        : '—';
      return '<tr><td>' + fmtDate(p.started_at) + '</td><td class="mono">' + esc(p.target) + '</td><td>' + okCell + '</td>' +
        '<td>' + (p.http_code ?? '—') + '</td><td>' + size + '</td><td>' + esc(p.source) + '</td>' +
        '<td>' + esc(p.error_code || '') + (p.error_code && p.detail ? ' · ' : '') + esc(p.detail || '') + '</td></tr>';
    }).join('') || '<tr><td colspan="7" class="msg">暂无自检记录</td></tr>';
  }

  function statCard(label, value, color) {
    return '<div class="stat"><b' + (color ? ' style="color:' + color + '"' : '') + '>' + esc(value) + '</b><span>' + esc(label) + '</span></div>';
  }
  function money(cents, currency) {
    if (cents == null) return '—';
    return (currency === 'CNY' ? '¥' : '$') + (cents / 100).toFixed(2);
  }
  // 订单管理动作（对齐 Grabber setStatus / resetDevices / deleteOrder）
  function orderAct(body, okMsg) {
    fetch('/api/ops/order-status', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }).then(function(r){
      return r.json().catch(function(){ return {}; }).then(function(d){ return { ok: r.ok, status: r.status, d: d }; });
    }).then(function(res){
      if (!res.ok) { toast('失败：' + ((res.d && res.d.error) || ('HTTP ' + res.status))); return; }
      toast(okMsg);
      loadOpsData();
    }).catch(function(){ toast('网络错误'); });
  }
  function renderOrders(orders, stats, total, lstats) {
    document.getElementById('ostats').innerHTML =
      statCard('订单总数', stats.total ?? 0) +
      statCard('已支付', stats.paid ?? 0, 'var(--ok)') +
      statCard('已退款', stats.refunded ?? 0, 'var(--bad)') +
      statCard('今日新增', stats.today ?? 0) +
      statCard('收入（正式收款）', money(stats.revenueCents, 'USD'));
    document.getElementById('lstats').innerHTML =
      statCard('激活码总数', lstats.total ?? 0) +
      statCard('有效', lstats.active ?? 0, 'var(--ok)') +
      statCard('已吊销', lstats.revoked ?? 0, 'var(--bad)');
    document.getElementById('orderCount').textContent = total != null ? '共 ' + total + ' 张订单' : '';

    var tb = document.querySelector('#orders tbody');
    tb.innerHTML = (orders || []).map(function(o){
      var planCell = esc(o.plan || '—') + '<br><span class="msg">' + esc(o.note || '—') + (o.formal === 0 ? '（非正式）' : '') + '</span>';
      // 设备列：机器码明细（Grabber devCell 同构，扩展「已报到未激活」设备）。
      // 每行：状态徽标 + 机器码（悬停看 64 位全码）+ checkin 设备附平台/版本/最近在线。
      var devCell = (o.devices || []).length
        ? o.devices.map(function(d){
            var m = '<span class="mono" title="' + esc(d.machine) + '">' + esc(d.machine_hint) + '</span>';
            if (d.kind === 'license' && d.revoked_at) {
              return '<div class="devrow msg" style="text-decoration:line-through">' + m + '（已解绑）</div>';
            }
            var pill = d.kind === 'license'
              ? '<span class="pill paid">已激活</span>'
              : '<span class="pill pending">待激活</span>';
            var meta = d.kind === 'checkin'
              ? ' <span class="msg">' + esc(d.platform || '?') + (d.app_version ? ' · v' + esc(d.app_version) : '') + ' · 在线 ' + ago(d.last_seen_at) + '</span>'
              : '';
            var unbind = '<button class="mini" data-unbind="' + esc(d.kind === 'license' ? d.id : d.machine) + '" data-kind="' + d.kind + '" data-order="' + esc(o.id) + '">解绑</button>';
            return '<div class="devrow">' + pill + ' ' + m + meta + ' ' + unbind + '</div>';
          }).join('')
        : '<span class="msg">暂无绑定设备 · 已报到但未关联的设备见下方「已报到设备」表</span>';
      // 操作列（Grabber 同构）：paid → 签发/重置设备/退款；否则 → 标记已付；非正式 → 删除
      var actions = o.status === 'paid'
        ? '<button class="mini" data-act="issue" data-id="' + esc(o.id) + '">签发</button> ' +
          '<button class="mini" data-act="reset" data-id="' + esc(o.id) + '">重置设备</button> ' +
          '<button class="mini" data-act="refund" data-id="' + esc(o.id) + '">退款</button>'
        : '<button class="mini" data-act="paid" data-id="' + esc(o.id) + '">标记已付</button>';
      if (o.formal === 0) {
        actions += ' <button class="mini danger" data-act="delete" data-id="' + esc(o.id) + '">删除</button>';
      }
      return '<tr><td class="mono">' + esc(o.id) + '</td><td>' + esc(o.email || '—') + '</td><td>' + planCell + '</td>' +
        '<td>' + (o.amount_cents != null ? money(o.amount_cents, o.currency || 'USD') : '—') + '</td>' +
        '<td><span class="pill ' + esc(o.status) + '">' + esc(o.status) + '</span></td>' +
        '<td>' + devCell + '</td><td>' + fmtDate(o.created_at) + '</td><td>' + actions + '</td></tr>';
    }).join('') || '<tr><td colspan="8" class="msg">暂无订单——建一张测试单试试上方「建单 / 发码」</td></tr>';

    // 设备解绑（单台）：license → 吊销授权记录；checkin → 清除报到绑定（连带吊销授权）
    tb.querySelectorAll('button[data-unbind]').forEach(function(b){
      b.onclick = function(){
        if (!confirm('确认解绑该设备？解绑后需在该机器重新激活。')) return;
        var kind = b.getAttribute('data-kind');
        var req = kind === 'license'
          ? fetch('/api/ops/license-toggle', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ id: b.getAttribute('data-unbind'), revoke: true }),
            })
          : fetch('/api/ops/device-unbind', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ machine: b.getAttribute('data-unbind'), orderId: b.getAttribute('data-order') }),
            });
        req.then(function(r){ return r.json(); }).then(function(d){
          toast(d.ok ? '设备已解绑' : '失败：' + (d.error || '未知错误'));
          loadOpsData();
        }).catch(function(){ toast('网络错误'); });
      };
    });
    // 行操作
    tb.querySelectorAll('button[data-act]').forEach(function(b){
      var id = b.getAttribute('data-id');
      b.onclick = function(){
        var act = b.getAttribute('data-act');
        if (act === 'refund') {
          if (!confirm('确认退款并撤销订单 ' + id + ' 名下的全部授权？请先在 Gumroad 后台完成实际退款。')) return;
          orderAct({ id: id, action: 'status', status: 'refunded' }, '订单 ' + id + ' 已标记退款');
        } else if (act === 'paid') {
          if (!confirm('确认将订单 ' + id + ' 标记为已支付？')) return;
          orderAct({ id: id, action: 'status', status: 'paid' }, '订单 ' + id + ' 已标记已付');
        } else if (act === 'reset') {
          if (!confirm('确认重置订单 ' + id + ' 的全部设备？已激活的授权将被吊销，用户需重新激活（订单状态不变）。')) return;
          orderAct({ id: id, action: 'reset' }, '已重置订单 ' + id + ' 全部设备授权');
        } else if (act === 'delete') {
          if (!confirm('确认删除订单 ' + id + '？\n将连带删除该订单名下的全部授权记录（正式收款订单不允许删除，只能退款）。')) return;
          orderAct({ id: id, action: 'delete' }, '已删除 ' + id);
        } else if (act === 'issue') {
          // 签发/发码：把订单号整理成交付文本（订单即卡密，客户凭「订单号 + 机器码」在应用内激活）
          showCodes([id], '签发交付');
          toast('已生成交付文本：把订单号发给客户，凭「订单号 + 机器码」在应用内激活');
        }
      };
    });
  }

  // 设备报到统计 + 已报到设备表（未关联订单 / 已解绑都列出，支持手动绑定）
  function renderOrphans(rows, dstats) {
    document.getElementById('dstats').innerHTML =
      statCard('已报到设备', dstats.total ?? 0) +
      statCard('近 7 天在线', dstats.online7d ?? 0, 'var(--ok)') +
      statCard('已绑定订单', dstats.bound ?? 0);
    document.getElementById('orphanCount').textContent = (rows || []).length;
    var tb = document.querySelector('#orphans tbody');
    tb.innerHTML = (rows || []).map(function(d){
      return '<tr><td class="mono" title="' + esc(d.machine) + '">' + esc(d.machine_hint) + '</td>' +
        '<td>' + esc(d.platform || '—') + '</td><td>' + esc(d.app_version || '—') + '</td>' +
        '<td>' + fmtDate(d.first_seen_at) + '</td><td>' + fmtDate(d.last_seen_at) + '</td>' +
        '<td>' + (d.unbound_at ? '<span class="pill refunded">已解绑</span> ' : '') +
        '<button class="mini" data-bind-machine="' + esc(d.machine) + '">绑定订单</button></td></tr>';
    }).join('') || '<tr><td colspan="6" class="msg">暂无 —— 客户端 1.0.3 起会正常报到；本机机器码也可在「设置 → 网络活动」查看</td></tr>';

    // 客户口头报来机器码时，运维可手动把已报到设备关联到订单。
    tb.querySelectorAll('button[data-bind-machine]').forEach(function(b){
      b.onclick = function(){
        var orderId = (prompt('把该设备绑定到哪张订单？输入订单号（P + 12 位十六进制）', '') || '').trim().toUpperCase();
        if (!orderId) return;
        fetch('/api/ops/device-bind', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ machine: b.getAttribute('data-bind-machine'), orderId: orderId }),
        }).then(function(r){ return r.json(); }).then(function(d){
          toast(d.ok ? '设备已绑定到订单' : '失败：' + (d.error || '未知错误'));
          if (d.ok) loadOpsData();
        }).catch(function(){ toast('网络错误'); });
      };
    });
  }

  var EV_KINDS = {
    ops_recheck: '立即自检',
    ops_snooze: '标记处理',
    ops_resolve: '关闭事件',
    ops_release: '登记新版本',
    ops_order_create: '建单/发码',
    ops_order_status: '订单状态调整',
    ops_order_reset: '重置设备',
    ops_order_delete: '删除订单',
    ops_license_toggle: '激活码吊销/恢复',
    ops_device_unbind: '设备解绑',
    ops_device_bind: '设备手动绑定',
    device_bind: '设备报到/绑定',
    incident_open: '事件开启',
    incident_close: '事件关闭',
  };
  function evLabel(k){ return EV_KINDS[k] || k; }
  // 审计日志：服务端筛选 + 分页（/api/ops/data?evKind&evQ&evLimit&evOffset）
  var evPage = { limit: 30, offset: 0, total: 0 };
  function renderEvents(d) {
    var rows = d.events || [];
    evPage = d.eventsPage || evPage;
    var tb = document.querySelector('#events tbody');
    tb.innerHTML = rows.map(function(e){
      return '<tr><td>' + fmtDate(e.at) + '</td><td>' + esc(evLabel(e.kind)) + '</td><td class="mono">' + esc(e.ref || '—') + '</td><td>' + esc(e.detail || '—') + '</td><td class="mono">' + esc(e.ip || '—') + '</td></tr>';
    }).join('') || '<tr><td colspan="5" class="msg">暂无记录</td></tr>';
    var from = evPage.total ? evPage.offset + 1 : 0;
    var to = Math.min(evPage.offset + evPage.limit, evPage.total);
    document.getElementById('evPageInfo').textContent = '共 ' + evPage.total + ' 条' + (evPage.total ? ' · 第 ' + from + '–' + to + ' 条' : '');
    document.getElementById('evPrev').disabled = evPage.offset <= 0;
    document.getElementById('evNext').disabled = evPage.offset + evPage.limit >= evPage.total;
    // 类型下拉（首次构建）
    var sel = document.getElementById('evKind');
    if (sel.options.length <= 1) {
      var seen = {};
      (d.events || []).forEach(function(e){ seen[e.kind] = (seen[e.kind] || 0) + 1; });
      Object.keys(seen).forEach(function(k){
        var o = document.createElement('option');
        o.value = k; o.textContent = evLabel(k) + ' (' + seen[k] + ')';
        sel.appendChild(o);
      });
    }
  }
  function loadOpsData() {
    var p = new URLSearchParams();
    p.set('b', String(Date.now()));
    p.set('evLimit', String(evPage.limit));
    p.set('evOffset', String(evPage.offset));
    var kind = document.getElementById('evKind').value;
    var q = document.getElementById('evQ').value.trim();
    if (kind) p.set('evKind', kind);
    if (q) p.set('evQ', q);
    var oq = document.getElementById('orderQ').value.trim();
    var os = document.getElementById('orderStatus').value;
    if (oq) p.set('orderQ', oq);
    if (os) p.set('orderStatus', os);
    api2('/api/ops/data?' + p.toString())
      .then(function(r){
        if (!adminOk(r.status)) throw 0;
        return r.json();
      })
      .then(function(d){
        // 顶部版本徽标：最新登记版本
        var badge = document.getElementById('verBadge');
        var latest = (d.releases || [])[0];
        if (latest && latest.version) {
          badge.textContent = '当前版本 v' + latest.version;
          badge.style.display = 'inline-block';
        }
        renderReleases(d.releases);
        renderProbes(d.probeRuns);
        renderOrders(d.orders, d.ordersStats || {}, d.ordersTotal, d.licenseStats || {});
        renderOrphans(d.orphanDevices || [], d.deviceStats || {});
        renderEvents(d);
      })
      .catch(function(){ /* 静默：监控区不受影响 */ });
  }
  document.getElementById('evKind').addEventListener('change', function(){ evPage.offset = 0; loadOpsData(); });
  var evt = null;
  document.getElementById('evQ').addEventListener('input', function(){
    clearTimeout(evt); evt = setTimeout(function(){ evPage.offset = 0; loadOpsData(); }, 300);
  });
  document.getElementById('evLimit').addEventListener('change', function(){
    evPage.limit = parseInt(document.getElementById('evLimit').value, 10) || 30;
    evPage.offset = 0;
    loadOpsData();
  });
  document.getElementById('evPrev').addEventListener('click', function(){
    evPage.offset = Math.max(0, evPage.offset - evPage.limit);
    loadOpsData();
  });
  document.getElementById('evNext').addEventListener('click', function(){
    evPage.offset = evPage.offset + evPage.limit;
    loadOpsData();
  });

  // ---------- 建单 / 发码（Grabber createOrders / showCodes / copyCodes / downloadCsv 同构） ----------
  var batchIds = [];
  var lastPurpose = null;
  function showCodes(ids, purpose) {
    batchIds = ids;
    lastPurpose = purpose;
    var ta = document.getElementById('bOut');
    ta.classList.remove('hide');
    ta.value = ids.join('\n');
    document.getElementById('bActs').classList.remove('hide');
  }
  function onPurposeChange() {
    var formal = document.getElementById('oPurpose').value === '正式收款';
    document.getElementById('bCount').value = formal ? 1 : 10;
    document.getElementById('bCount').disabled = formal;
    document.getElementById('mEmail').disabled = !formal;
    if (!formal) document.getElementById('mEmail').value = '';
    document.getElementById('mPaid').disabled = !formal;
    document.getElementById('mPaid').checked = formal ? document.getElementById('mPaid').checked : true;
  }
  document.getElementById('oPurpose').addEventListener('change', onPurposeChange);
  onPurposeChange();
  document.getElementById('createBtn').addEventListener('click', function(){
    var purpose = document.getElementById('oPurpose').value;
    var email = document.getElementById('mEmail').value.trim();
    var paid = document.getElementById('mPaid').checked;
    var msg = document.getElementById('mMsg');
    if (purpose === '正式收款') {
      if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { msg.textContent = '邮箱格式不正确'; return; }
      msg.textContent = '建单中…';
      fetch('/api/ops/order-create', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ purpose: purpose, email: email, plan: 'personal', paid: paid }),
      }).then(function(r){
        return r.json().catch(function(){ return {}; }).then(function(d){ return { ok: r.ok, d: d }; });
      }).then(function(res){
        if (!res.ok || !res.d.ok) { msg.textContent = '失败：' + ((res.d && res.d.error) || 'HTTP 错误'); return; }
        showCodes(res.d.ids, purpose);
        msg.textContent = '已建单：' + res.d.ids.join(', ');
        loadOpsData();
      }).catch(function(){ msg.textContent = '网络错误'; });
    } else {
      var count = parseInt(document.getElementById('bCount').value || '1', 10);
      if (count < 1 || count > 200) { msg.textContent = '数量需在 1-200 之间'; return; }
      msg.textContent = '生成中…';
      fetch('/api/ops/order-create', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ purpose: purpose, plan: 'personal', count: count }),
      }).then(function(r){
        return r.json().catch(function(){ return {}; }).then(function(d){ return { ok: r.ok, d: d }; });
      }).then(function(res){
        if (!res.ok || !res.d.ok) { msg.textContent = '失败：' + ((res.d && res.d.error) || 'HTTP 错误'); return; }
        showCodes(res.d.ids, purpose);
        msg.textContent = '已生成 ' + res.d.ids.length + ' 张订单号（' + purpose + '）';
        loadOpsData();
      }).catch(function(){ msg.textContent = '网络错误'; });
    }
  });
  document.getElementById('copyCodesBtn').addEventListener('click', function(){
    var txt = document.getElementById('bOut').value;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(txt).then(function(){ toast('已复制 ' + batchIds.length + ' 个订单号'); });
    } else {
      var ta = document.getElementById('bOut'); ta.select(); document.execCommand('copy'); toast('已复制');
    }
  });
  document.getElementById('downloadCsvBtn').addEventListener('click', function(){
    var plan = document.getElementById('mPlan').value;
    var note = lastPurpose || '订单';
    var when = new Date().toLocaleString('zh-CN', { hour12: false });
    var rows = [['订单号', '套餐', '用途', '状态', '创建时间'].join(',')]
      .concat(batchIds.map(function(id){ return [id, plan, note, '已支付(未交付)', when].join(','); }));
    var blob = new Blob(['\ufeff' + rows.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'codes-' + note + '-' + Date.now() + '.csv';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function(){ URL.revokeObjectURL(a.href); }, 1000);
  });

  document.getElementById('orderStatus').addEventListener('change', loadOpsData);
  var oqt = null;
  document.getElementById('orderQ').addEventListener('input', function(){
    clearTimeout(oqt); oqt = setTimeout(loadOpsData, 300);
  });
  loadOpsData();
  setInterval(loadOpsData, 60000);

  // ---------- 导航（Grabber initOpsNav 同构；只锚点链接） ----------
  (function initOpsNav(){
    var nav = document.getElementById('opsnav');
    if (!nav) return;
    var links = Array.prototype.slice.call(nav.querySelectorAll('a[href^="#"]'));
    links.forEach(function(a){
      a.addEventListener('click', function(ev){
        var id = a.getAttribute('href').slice(1);
        var t = document.getElementById(id);
        if (!t) return;
        ev.preventDefault();
        var dt = t.tagName === 'DETAILS' ? t : (t.closest ? t.closest('details') : null);
        if (dt && !dt.open) dt.open = true;
        links.forEach(function(x){ x.classList.remove('on'); });
        a.classList.add('on');
        setTimeout(function(){
          t.scrollIntoView({ behavior: 'smooth', block: 'start' });
          if (history.replaceState) history.replaceState(null, '', '#' + id);
        }, 40);
      });
    });
    var ids = links.map(function(a){ return a.getAttribute('href').slice(1); });
    var ticking = false;
    window.addEventListener('scroll', function(){
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(function(){
        ticking = false;
        var cur = ids[0];
        ids.forEach(function(id){
          var e = document.getElementById(id);
          if (e && e.getBoundingClientRect().top <= 120) cur = id;
        });
        links.forEach(function(x){ x.classList.toggle('on', x.getAttribute('href') === '#' + cur); });
      });
    });
    if (location.hash) {
      var t0 = document.getElementById(location.hash.slice(1));
      var d0 = t0 && (t0.tagName === 'DETAILS' ? t0 : (t0.closest ? t0.closest('details') : null));
      if (d0) d0.open = true;
    }
  })();
})();
