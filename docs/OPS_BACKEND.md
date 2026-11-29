# PayOncePDF 运维后台（/ops）实现说明

> 2026-11-29 上线。参考 `E:/grabber/docs/OPS_BACKEND.md` 与 `zhuazhua.video/ops` 的成熟做法，
> 按 PayOncePDF 实际业务裁剪：监控对象是「静态站 + R2 下载链路」，不做客户端遥测
> （官网隐私政策承诺除激活/可选更新/装语言包外不联网，本后台的数据只来自外部探测机与读取侧巡检）。

## 一、访问方式

- 看板：`https://payoncepdf.com/ops`
- Basic Auth：用户名 `payoncepdf`，密码在 `E:\payoncepdf-keys\ops-password.txt`
- 公开健康端点（无需密码）：`/api/health`、`/api/status`（同一份快照；`?strict=1` 时异常返回 503）

## 二、已实现

| 模块 | 实现 | 位置 |
|---|---|---|
| 数据模型 | `releases / probe_runs / site_status / incidents / orders / licenses / events` | `site-cloudflare/migrations/001_init.sql`（已执行到 D1 `payoncepdf-ops`） |
| 看板鉴权 | Basic Auth，用户名 `payoncepdf`，密码 `OPS_PASSWORD`；未配置时 503 fail-closed | `site-cloudflare/functions/_middleware.ts` |
| 健康快照 | `GET /api/health`（`/api/status` 同内容）：数据形状对齐 Grabber——`sites / sitesDetail / incidents / heartbeat / metrics`；读取时自动补跑一次幂等巡检 | `functions/api/health.ts`、`api/_lib/ops_core.ts` |
| R2 对账 | 每次快照用 R2 绑定 head 最新 release 的对象，大小与台账不一致立即开 P1 | `ops_core.ts readSideCheck()` |
| 停摆兜底 | 心跳：只认外部探测机（source='probe'），12h 无心跳 → 看板顶部红色「数据可能已过期」横幅且 degraded（读取侧巡检随访问触发，不算心跳）；任一目标 >24h 无探测记录 → 开 `STALE_PROBE` P1 | 同上 |
| 探测上报 | `POST /api/probe/ingest`，Bearer `PROBE_TOKEN`；连续 2 次失败开 P1，恢复自动关 | `functions/api/probe/ingest.ts` |
| 看板 | `/ops`：**结构与样式 1:1 对齐 Grabber `site/ops.html`**（深色、sticky 锚点导航、说明卡、心跳横幅、四数字统计、目标卡带「立即自检 / 标记处理 2h」、事件卡带「关闭事件」、60s 自动刷新、toast）；外加发布台账（含登记新版本表单）/ 探测记录 / 订单与授权（预留）/ 审计日志四张表。因站点 CSP `script-src 'self'`，脚本外置 `ops.js`（Grabber 是内联，逻辑同构） | `site-cloudflare/ops.html` + `ops.js` |
| 一键操作 | `POST /api/ops/recheck`（立即自检）、`snooze`（静音 2h）、`resolve`（手动关事件）、`release`（登记新版本） | `functions/api/ops/*` |
| 定时探测 | GitHub Actions 每 6h：8 个页面 GET + 直链 HEAD 体积对账 + SUMS 哈希核对 | `scripts/probe_run.mjs` + `.github/workflows/ops-probe.yml` |
| 告警推送 | `ALERT_WEBHOOK`（可选，企业微信群机器人）；事件开/关时推送 | `ops_core.ts notify()` |

Cloudflare Secrets（已写入 Pages 项目 `payoncepdf`，写入后已重新部署生效）：
`OPS_PASSWORD`、`PROBE_TOKEN`。`ALERT_WEBHOOK` 未配置（可选，需要时再 `wrangler pages secret put`）。

## 三、GitHub Actions Secrets（**待用户执行**）

仓库 `Sgzhengg/PayOncePDF` 的两个 secrets 尚未配置（本机 github-token 无 Secrets 写权限）。
在 GitHub → Settings → Secrets and variables → Actions 里新建，或本机装有 gh CLI 时执行：

```bash
gh secret set PROBE_INGEST_URL --body "https://payoncepdf.com/api/probe/ingest" --repo Sgzhengg/PayOncePDF
gh secret set PROBE_TOKEN --body "<E:\payoncepdf-keys\probe-token.txt 内容>" --repo Sgzhengg/PayOncePDF
```

未配置前 `ops-probe` workflow 每次运行会**显式失败**（exit 1 + ::error::，不做假绿）；
读取侧巡检（每次访问看板 / /api/health 都会跑）不受影响，仍能完成 R2 对账与停摆判定。

## 四、运维操作速查

| 场景 | 操作 |
|---|---|
| 发新版 | 构建上传 R2 后，看板「发布台账 → 登记新版本」（版本号 / R2 key / 体积 / SHA-256），再点「立即自检」核对 R2 对象；`scripts/probe-targets.json` 的 downloads 段同步更新 |
| 看板打不开 | 401 → 密码错（`E:\payoncepdf-keys\ops-password.txt`）；503 → Pages secret `OPS_PASSWORD` 丢失，重设后需重新部署 |
| 事件静音 | 目标卡「标记处理 2h」；期间探测照常记录，只是不推送告警 |
| 手动关事件 | 事件卡「标记已处理」；自动恢复的事件 close_reason=recovered |
| 核对链路 | 看板「立即自检」：R2 head 对账 + stale 判定，同步返回结果 |

## 五、与 Grabber 的差异（有意裁剪）

| Grabber | PayOncePDF | 原因 |
|---|---|---|
| 客户端失败匿名上报 + P1 集中失败聚合 | **无**（不做任何客户端遥测） | 官网隐私政策承诺，不破坏「无遥测」卖点 |
| 探测机 yt-dlp 全量样本 / 回归门禁 | 页面 200 + 直链体积对账 + SUMS 哈希 | 静态站 + 单一下载链路，没有第三方站点解析问题 |
| 客服中心 / 离线签发 / 自助解绑 | 订单与授权区**预留空表** | 激活服务（docs/activation-service-plan.md）上线后无需再迁移，直接接入 |
| Bark + 企业微信双通道 | 仅企业微信 `ALERT_WEBHOOK`（可选） | 单人运维够用 |
| Cloudflare Access | Basic Auth（同 Grabber 现状） | 先能用；后续可随时切 Access |

## 六、维护命令

```bash
# D1 迁移（改了 migrations/*.sql 之后）
cd site-cloudflare && npx wrangler d1 execute payoncepdf-ops --remote --file migrations/001_init.sql

# 部署（functions + 静态一起发）
npm run site:deploy

# 全量验收（本地门禁 + 线上 21 路径 + /ops 401 + /api/health）
node scripts/verify-cloudflare-site.mjs https://payoncepdf.com

# 手动跑一次外部探测
PROBE_INGEST_URL=https://payoncepdf.com/api/probe/ingest PROBE_TOKEN=$(cat /e/payoncepdf-keys/probe-token.txt) node scripts/probe_run.mjs
```
