// PayOncePDF 运维看板脚本（外部文件：站点 CSP script-src 'self'，禁内联脚本）。
// 数据来源：GET /api/ops/data（同源，Basic Auth 由浏览器自动携带）。
// 自动刷新 60 秒；「立即自检 / 静音 / 关闭事件 / 登记新版本」走 /api/ops/*。
(() => {
  "use strict";

  const REFRESH_MS = 60_000;
  const fmtTime = (ms) => (ms ? new Date(ms).toLocaleString("zh", { hour12: false }) : "—");
  const fmtSize = (n) => {
    if (n == null) return "—";
    if (n >= 1048576) return (n / 1048576).toFixed(2) + " MiB";
    if (n >= 1024) return (n / 1024).toFixed(1) + " KiB";
    return n + " B";
  };

  const $ = (sel) => document.querySelector(sel);
  let toastTimer = 0;
  function toast(msg, bad) {
    const el = $("#toast");
    el.textContent = msg;
    el.className = "toast show" + (bad ? " bad" : "");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.className = "toast"; }, 4000);
  }

  async function api(path, opts) {
    const res = await fetch(path, opts);
    const text = await res.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { data = { error: text.slice(0, 200) }; }
    if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));
    return data;
  }

  function esc(s) {
    return String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  }

  function pill(level) {
    const lv = String(level || "P1").toUpperCase();
    return `<span class="pill ${lv.toLowerCase()}">${esc(lv)}</span>`;
  }

  function fmtAgo(ms) {
    if (!ms) return "—";
    const diff = Date.now() - ms;
    const m = Math.floor(diff / 60000);
    if (m < 1) return "刚刚";
    if (m < 60) return `${m} 分钟前`;
    const h = Math.floor(m / 60);
    if (h < 48) return `${h} 小时前`;
    return `${Math.floor(h / 24)} 天前`;
  }

  // ── 渲染 ─────────────────────────────────────────────────────────────────
  function renderStats(s) {
    const latest = (s.releases && s.releases[0]?.version) || "—";
    const lastProbeAt = s.probe?.lastAt;
    const fresh = lastProbeAt && (Date.now() - lastProbeAt < 24 * 3600 * 1000);
    const cells = [
      { b: s.stats.green || 0, s: "绿灯目标" },
      { b: s.stats.red || 0, s: "红灯目标" },
      { b: s.stats.openIncidents || 0, s: "未处理事件" },
      { b: `v${latest}`, s: fresh ? `最新发布 · 探测 ${fmtAgo(lastProbeAt)}` : "最新发布 · 探测已过期" },
    ];
    $("#stats").innerHTML = cells.map((c) => `<div class="stat"><b>${esc(c.b)}</b><span>${esc(c.s)}</span></div>`).join("");
    $("#navInc").textContent = String(s.stats.openIncidents || 0);
    $("#navInc").style.display = s.stats.openIncidents ? "" : "none";
  }

  function renderHb(s) {
    const el = $("#hb");
    if (s.ok) {
      el.className = "hb";
      const at = s.probe?.lastAt ? `最近探测 ${fmtTime(s.probe.lastAt)}（${fmtAgo(s.probe.lastAt)}）` : "尚无探测记录";
      el.textContent = `全绿 · ${s.stats.green || 0} 个目标正常 · ${at}`;
    } else {
      el.className = "hb bad";
      const names = (s.incidents || []).map((i) => i.target).join("、") || "监控链路不可信";
      el.textContent = `存在未处理事件：${names}`;
    }
  }

  function renderTargets(targets) {
    $("#targets").innerHTML = (targets || []).map((t) => `
      <div class="card">
        <div class="row">
          <div><span class="dot ${esc(t.state)}"></span><span class="tgt">${esc(t.target)}</span></div>
          <button class="mini" data-snooze="${esc(t.target)}">标记处理 2h</button>
        </div>
        <div class="meta">
          状态 ${esc(t.state)} · 连续失败 ${t.consecutive_fail || 0}
          · 最后成功 ${t.last_ok_at ? fmtTime(t.last_ok_at) : "—"}
          · 最后失败 ${t.last_fail_at ? fmtTime(t.last_fail_at) : "—"}
          ${t.last_error_code ? ` · ${esc(t.last_error_code)}` : ""}
        </div>
      </div>`).join("") || '<div class="card msg">暂无目标</div>';
  }

  function renderIncidents(incidents) {
    $("#incidents").innerHTML = (incidents || []).map((i) => `
      <div class="card">
        <div class="row">
          <div><span class="dot red"></span><span class="tgt">#${i.id} ${esc(i.target)} ${pill(i.level)}</span></div>
          <button class="mini" data-resolve="${i.id}">标记已处理</button>
        </div>
        <div class="meta">${esc(i.kind)} · 开启于 ${fmtTime(i.opened_at)}（${fmtAgo(i.opened_at)}）${i.error_code ? " · " + esc(i.error_code) : ""}</div>
        <div class="meta">${esc(i.summary || "")}</div>
      </div>`).join("") || '<div class="card msg">当前没有未处理事件 🎉</div>'.replace(" 🎉", "");
  }

  function renderTable(sel, rows, fn) {
    const tb = $(sel + " tbody");
    tb.innerHTML = rows.length
      ? rows.map(fn).join("")
      : `<tr><td colspan="9" class="msg">暂无数据</td></tr>`;
  }

  function renderAll(d) {
    $("#updated").textContent = `更新于 ${new Date(d.generatedAt || Date.now()).toLocaleTimeString("zh", { hour12: false })}`;
    renderStats(d);
    renderHb(d);
    renderTargets(d.targets);
    renderIncidents(d.incidents);

    renderTable("#closedTbl", d.closedIncidents || [], (i) => `
      <tr><td>${i.id}</td><td>${esc(i.target)}</td><td>${esc(i.kind)}</td><td>${pill(i.level)}</td>
      <td>${fmtTime(i.opened_at)}</td><td>${fmtTime(i.closed_at)}</td><td>${esc(i.close_reason || "")}</td></tr>`);

    renderTable("#relTbl", d.releases || [], (r) => `
      <tr><td><b>v${esc(r.version)}</b></td><td>${fmtSize(r.size_bytes)}</td>
      <td class="wrap-cell"><code>${esc(String(r.sha256).slice(0, 16))}…</code></td>
      <td>${r.signed ? "已签名" : "未签名"}</td><td>${r.updater_signed ? "已附 .sig" : "无"}</td>
      <td>${fmtTime(r.released_at)}</td><td class="wrap-cell">${esc(r.notes || "")}</td></tr>`);

    renderTable("#probeRuns", d.probeRuns || [], (p) => `
      <tr><td>${fmtTime(p.started_at)}</td><td>${esc(p.target)}</td>
      <td><span class="pill ${p.ok ? "ok" : "fail"}">${p.ok ? "PASS" : "FAIL"}</span></td>
      <td>${p.http_code ?? "—"}</td>
      <td>${p.size_bytes != null ? fmtSize(p.size_bytes) : "—"}${p.expected_bytes != null ? " / " + fmtSize(p.expected_bytes) : ""}</td>
      <td>${esc(p.source || "")}</td>
      <td class="wrap-cell">${esc(p.error_code || "")}${p.detail ? " " + esc(p.detail) : ""}</td></tr>`);

    $("#cstats").innerHTML = [
      { b: d.ordersStats?.total ?? 0, s: "订单总数" },
      { b: d.ordersStats?.paid ?? 0, s: "已支付" },
      { b: d.ordersStats?.refunded ?? 0, s: "退款" },
      { b: d.licensesActive ?? 0, s: "有效授权" },
    ].map((c) => `<div class="stat"><b>${esc(c.b)}</b><span>${esc(c.s)}</span></div>`).join("");

    renderTable("#ordersTbl", d.orders || [], (o) => `
      <tr><td>${esc(o.id)}</td><td>${esc(o.provider)}</td><td>${esc(o.email || "—")}</td>
      <td><span class="pill ${esc(o.status)}">${esc(o.status)}</span></td>
      <td>${o.amount_cents != null ? "$" + (o.amount_cents / 100).toFixed(2) : "—"}</td>
      <td>${o.seats ?? "—"}</td><td>${fmtTime(o.created_at)}</td><td>${fmtTime(o.paid_at)}</td></tr>`);

    renderTable("#licensesTbl", d.licenses || [], (l) => `
      <tr><td>${esc(l.id)}</td><td>${esc(l.order_id)}</td><td>${esc(l.machine_hint)}</td>
      <td>${esc(l.edition)}</td><td>${fmtTime(l.created_at)}</td>
      <td>${l.revoked_at ? '<span class="pill fail">已撤销</span>' : '<span class="pill ok">有效</span>'}</td></tr>`);

    renderTable("#eventsTbl", d.events || [], (e) => `
      <tr><td>${fmtTime(e.at)}</td><td>${esc(e.kind)}</td><td>${esc(e.ref || "—")}</td><td class="wrap-cell">${esc(e.detail || "")}</td></tr>`);
  }

  // ── 数据加载 ─────────────────────────────────────────────────────────────
  let loading = false;
  async function load() {
    if (loading) return;
    loading = true;
    try {
      const d = await api("/api/ops/data");
      renderAll(d);
    } catch (e) {
      $("#hb").className = "hb bad";
      $("#hb").textContent = `加载失败：${e.message}`;
    } finally {
      loading = false;
    }
  }

  // ── 操作 ─────────────────────────────────────────────────────────────────
  function bindActions() {
    document.body.addEventListener("click", async (ev) => {
      const t = ev.target.closest("button");
      if (!t) return;
      try {
        if (t.id === "btnRecheck") {
          t.disabled = true;
          const r = await api("/api/ops/recheck", { method: "POST" });
          toast(`自检完成：R2 对账 ${r.r2Checks.filter((c) => c.ok).length}/${r.r2Checks.length} 通过${r.opened.length ? `，新开事件 ${r.opened.length} 条` : ""}`, r.opened.length > 0);
          await load();
        } else if (t.dataset.snooze) {
          await api("/api/ops/snooze", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ target: t.dataset.snooze }),
          });
          toast(`已静音 ${t.dataset.snooze} 2 小时`);
          await load();
        } else if (t.dataset.resolve) {
          await api("/api/ops/resolve", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ id: Number(t.dataset.resolve) }),
          });
          toast(`事件 #${t.dataset.resolve} 已关闭`);
          await load();
        } else if (t.id === "btnRelease") {
          t.disabled = true;
          try {
            await api("/api/ops/release", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                version: $("#relVersion").value.trim(),
                r2_key: $("#relKey").value.trim(),
                size_bytes: Number($("#relSize").value.trim()),
                sha256: $("#relSha").value.trim(),
                updater_signed: $("#relUpdater").value === "1",
                notes: $("#relNotes").value.trim(),
              }),
            });
            toast(`已登记 v${$("#relVersion").value.trim()}`);
            ["#relVersion", "#relKey", "#relSize", "#relSha", "#relNotes"].forEach((s) => { $(s).value = ""; });
            await load();
          } finally {
            t.disabled = false;
          }
        }
      } catch (e) {
        toast(`操作失败：${e.message}`, true);
      }
    });
  }

  // 导航高亮（滚动监听，节流）；只处理 #锚点 内部链接，外链（官网 ↗）跳过。
  function bindNav() {
    const links = [...document.querySelectorAll("#opsnav a")]
      .filter((a) => (a.getAttribute("href") || "").startsWith("#"));
    const secs = links.map((a) => document.querySelector(a.getAttribute("href"))).filter(Boolean);
    let ticking = false;
    window.addEventListener("scroll", () => {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(() => {
        ticking = false;
        let cur = secs[0];
        for (const s of secs) {
          if (s.getBoundingClientRect().top <= 80) cur = s;
        }
        links.forEach((a) => a.classList.toggle("on", a.getAttribute("href") === "#" + cur.id));
      });
    }, { passive: true });
  }

  bindActions();
  bindNav();
  load();
  setInterval(load, REFRESH_MS);
})();
