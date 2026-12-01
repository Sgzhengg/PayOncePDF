# PayOncePDF 运维后台（/ops）实现说明

> 2026-11-29 上线；看板结构 1:1 对齐 `E:/Grabber/site/ops.html`。
> **2026-11-29 精简**：移除定时外部探测与心跳/停摆兜底（原 `scripts/probe_run.mjs`、
> `.github/workflows/ops-probe.yml`、`/api/probe/ingest`）。原因：PayOncePDF 是纯本地应用，
> 宿主是全托管 Cloudflare Pages + R2，没有会「每天变坏」的外部依赖（不同于视频下载类产品
> 依赖随时会改版的第三方网站），当前阶段定时探测价值趋近于零；真正有用的是发版登记后的
> R2 对账。不做客户端行为遥测（官网隐私政策承诺）；**设备机器码报到（2026-11-30 新增，
> 见「六、设备机器码上报链路」）是运维必需的最少信息披露，已在隐私政策页同步更新**。

## 一、访问方式

- 看板：`https://payoncepdf.com/ops`
- Basic Auth：用户名 `payoncepdf`，密码在 `E:\payoncepdf-keys\ops-password.txt`
- 公开健康端点（无需密码）：`/api/health`、`/api/status`（同一份快照；`?strict=1` 时异常返回 503）

## 二、已实现

| 模块 | 实现 | 位置 |
|---|---|---|
| 数据模型 | `releases / probe_runs / site_status / incidents / orders / licenses / events` | `site-cloudflare/migrations/001_init.sql`（已执行到 D1 `payoncepdf-ops`；`probe_runs` 现只存自检记录） |
| 看板鉴权 | Basic Auth，用户名 `payoncepdf`，密码 `OPS_PASSWORD`；未配置时 503 fail-closed | `site-cloudflare/functions/_middleware.ts` |
| 健康快照 | `GET /api/health`（`/api/status` 同内容）：数据形状对齐 Grabber——`sites / sitesDetail / incidents / metrics`；读取时自动补跑一次幂等 R2 对账 | `functions/api/health.ts`、`api/_lib/ops_core.ts` |
| R2 对账（核心价值） | 每次快照用 R2 绑定 head 最新 release 的对象，大小与台账不一致立即开 P1；发版登记后必跑 | `ops_core.ts readSideCheck()` |
| 看板 | `/ops`：**结构与样式 1:1 对齐 Grabber `site/ops.html` 及 zhuazhua.video/ops 线上版**（深色、sticky 锚点导航、说明卡、四数字统计、目标卡带「立即自检 / 标记处理 2h」、事件卡带「关闭事件」、60s 自动刷新、toast）；标题右侧显示当前版本徽标（最新登记版本）。外加发布台账（含登记新版本表单）/ 自检记录 / 订单与授权 / 审计日志四张表。因站点 CSP `script-src 'self'`，脚本外置 `ops.js`（Grabber 是内联，逻辑同构） | `site-cloudflare/ops.html` + `ops.js` |
| 订单与发码区 | 对齐 Grabber 订单区（含 zhuazhua.video/ops 线上版截图）：统计卡（订单 5 张含收入（正式收款）+ 激活码 3 张）；**建单/发码卡**——用途六选一（正式收款/测试/友情赠送/投诉补偿/渠道批发/其他），正式收款=单笔真实订单（formal=1 计收入、可填邮箱、可待支付），其他用途=批量 1-200 张已支付订单号（formal=0 不计收入、金额 0、无邮箱），生成后可复制全部 / 下载 CSV（BOM，Grabber 同格式）；订单表 8 列（订单号/邮箱/套餐·用途/金额/状态/设备/创建/操作），设备列内联显示该单授权（可单台解绑）；行操作：paid → 签发（生成交付文本）/ 重置设备（吊销该单全部授权）/ 退款，否则 → 标记已付；非正式订单可删除（连带删授权，formal=1 返回 403 守卫）。订单号格式 P+12 位大写十六进制 | `ops.js`、`functions/api/ops/data.ts`、`order-create.ts`、`order-status.ts`、`license-toggle.ts`、`migrations/002_order_formal.sql` |
| 审计日志 | 服务端筛选（类型下拉 + 文本搜索）与分页（30/100/200 条每页，上一页/下一页），列含时间/类型/对象/说明/IP。审计行来自真实运维操作（自检/关事件/登记版本/订单调整/吊销） | `ops.js`、`functions/api/ops/data.ts` |
| 一键操作 | `POST /api/ops/recheck`（立即自检）、`snooze`（静音 2h）、`resolve`（手动关事件）、`release`（登记新版本）、`order-create`（建单/批量发码）、`order-status`（status 调状态 / reset 重置设备 / delete 删非正式单）、`license-toggle`（吊销/恢复激活码）；均已实测鉴权与校验 | `functions/api/ops/*` |
| 告警推送 | `ALERT_WEBHOOK`（可选，企业微信群机器人）；事件开/关时推送 | `ops_core.ts notify()` |

Cloudflare Secrets（已写入 Pages 项目 `payoncepdf`）：`OPS_PASSWORD`、`PROBE_TOKEN`（后者已
不再被代码使用，可在 Dashboard 里删除，留着无害）。`ALERT_WEBHOOK` 未配置（可选，需要时再
`wrangler pages secret put`）。

## 三、运维操作速查

| 场景 | 操作 |
|---|---|
| 发新版 | 构建上传 R2 后，看板「发布台账 → 登记新版本」（版本号 / R2 key / 体积 / SHA-256），再点「立即自检」核对 R2 对象——这是发版流程的最后一步，防人工传错/传漏文件 |
| 看板打不开 | 401 → 密码错（`E:\payoncepdf-keys\ops-password.txt`）；503 → Pages secret `OPS_PASSWORD` 丢失，重设后需重新部署 |
| 事件静音 | 目标卡「标记处理 2h」；期间自检照常记录，只是不推送告警 |
| 手动关事件 | 事件卡「关闭事件」；自动恢复的事件 close_reason=recovered |
| 核对链路 | 看板「立即自检」：R2 head 对账，同步返回结果 |

## 四、与 Grabber 的差异（有意裁剪）

| Grabber | PayOncePDF | 原因 |
|---|---|---|
| 定时探测机（yt-dlp 全量样本 / TOP20 站点回归） | **无定时探测**；只保留发版后的 R2 对账 | Grabber 依赖随时会坏的第三方网站，探测是刚需；PayOncePDF 宿主是全托管 Cloudflare，静态站不会自己坏，当前无真实流量，定时探测性价比≈0 |
| 心跳 / HEARTBEAT_LOST / STALE_PROBE 停摆兜底 | **无**（随定时探测一起移除） | 为定时探测服务的机制，探测没了它们也没有存在意义 |
| 客户端失败匿名上报 + P1 集中失败聚合 | **无**（不做任何客户端遥测） | 官网隐私政策承诺，不破坏「无遥测」卖点 |
| 客服中心 / 离线签发 / 自助解绑 | 订单与授权区**预留空表** | 激活服务（docs/activation-service-plan.md）上线后无需再迁移，直接接入 |
| Bark + 企业微信双通道 | 仅企业微信 `ALERT_WEBHOOK`（可选） | 单人运维够用 |
| Cloudflare Access | Basic Auth（同 Grabber 现状） | 先能用；后续可随时切 Access |

将来若有真实流量、或引入会坏的外部依赖（如在线激活服务本身），再把定时探测 +
心跳兜底加回来（Grabber 的 `probe_run.mjs` 与 workflow 可直接从历史提交恢复）。

## 五、维护命令

```bash
# D1 迁移（改了 migrations/*.sql 之后；必须用 grabber token，用户级 token 无 D1 权限）
cd site-cloudflare && CLOUDFLARE_API_TOKEN=$(cat /e/grabber-keys/cloudflare-token.txt | tr -d '\r\n ') \
  npx wrangler d1 migrations apply payoncepdf-ops --remote
# 注意：002 曾被手工 execute 过、未登记 d1_migrations，wrangler 重放会报 duplicate column；
# 已于 2026-11-30 补登记，之后正常用 migrations apply。

# 部署（functions + 静态一起发）
npm run site:deploy

# 全量验收（本地门禁 + 线上 21 路径 + /ops 401 + /api/health）
node scripts/verify-cloudflare-site.mjs https://payoncepdf.com
```

## 六、设备机器码上报链路（2026-11-30 新增）

解决的问题：授权（licenses）只在激活签发后才落库，此前未激活设备在订单「设备」列
一律显示「未激活」，运维无法把投诉用户的机器与订单对应起来。

| 环节 | 实现 |
|---|---|
| 数据表 | `devices`（`migrations/003_devices.sql`）：machine（64hex 指纹，唯一）、order_id（可空）、platform / app_version、first_seen_at / last_seen_at、unbound_at（运维解绑标记） |
| 桌面端上报 | Rust 新命令 `get_machine_info`（license.rs `machine_info()`：指纹 + 已存激活码，纯本地）；前端 `src/lib/device.ts checkinDevice()` 启动时静默 POST `/api/device/checkin`，**24h 节流**，激活码形如订单号（P+12hex）才随报绑定；失败静默不影响任何功能 |
| 公开端点 | `POST /api/device/checkin`（`functions/api/device/checkin.ts`）：校验 64hex；订单存在才绑定（不存在不报错、防枚举）；只有「新设备 / 绑定变化」才写审计 `device_bind`，心跳只刷 last_seen；**平台/版本缺省时用 COALESCE 保留上次上报值** |
| 看板展示 | 订单「设备（机器码）」列 = licenses（已激活）∪ devices（已报到未激活，「待激活」徽标 + 平台/版本/最近在线）；机器码悬停显示 64 位全码；新增统计卡（已报到设备 / 近 7 天在线 / 已绑定订单）；「未关联订单的设备」折叠表（试用用户排查用） |
| 投诉反查 | 订单搜索框支持**按机器码反查订单**：orderQ 为 8-64 位纯 hex 时走 `substr(machine,1,n)=?` 前缀比较 |
| 解绑 | `POST /api/ops/device-unbind`（machine + orderId，绑定不符返回 409）：devices 置 unbound_at + 连带吊销该机授权；审计 `ops_device_unbind` |

**已知坑（D1）**：D1 对 LIKE/GLOB 模式长度有硬限制（实测 ~56 字符即报
`LIKE or GLOB pattern too complex`），因此机器码搜索**不能用 `%` 长通配模式**，
统一走 `substr` 前缀比较；orderQ 超过 40 字符时连 id/email 的 LIKE 列也跳过。

隐私口径：上报只含指纹哈希 / 平台 / 版本 / 订单号，无文件内容与使用行为；
`privacy.html`（第 2、3 节）、`help.html` FAQ、`CONTRACT.md` §3/§11.4、`README.md`
已同步把「三类请求」改为「四类请求」。

## 七、1.0.3 修复（2026-12-01）：三条链路同时打通

用户实测反馈：① v1.0.1 试用过期后卸载装 1.0.2 又可用；② 运维后台看不到本机机器码；③ 自检全绿却没覆盖这两条。逐条定位与修复：

| 现象 | 根因 | 修复 |
| --- | --- | --- |
| 卸载重装重新领 7 天 | Tauri NSIS 卸载器删除 `%APPDATA%/app.payoncepdf.desktop`，`trial.json` 与防重标记 `trial.started` 同目录一起被删（实测本机两份文件时间戳都是重装后新建） | `license.rs` 新增与 identifier 无关的持久目录（`%LOCALAPPDATA%/PayOncePDF`、mac `~/Library/Application Support/PayOncePDF`、Linux `$XDG_DATA_HOME/payoncepdf`），三处凭据取 **最早** 有效起点；升级时迁移旧记录；`checkin` 返回 `firstSeenAt` / `serverNow`，客户端写服务端锚点，本地全删也能被再次压住 |
| 后台看不到机器码 | `tauri.conf.json` 的 CSP `connect-src` 只有 `'self'` 与 `ipc:`，前端 `fetch https://payoncepdf.com/api/device/checkin` 被 WebView 静默拦截（leveldb 里连 24h 节流时间戳都没写）；D1 `devices` 只有一条 1.0.1 的已解绑历史记录 | CSP 放行 `https://payoncepdf.com` 与 `https://dl.payoncepdf.com`；后台「已报到设备」表改为默认展开、纳入已解绑记录、新增「绑定订单」；应用内「设置 → 网络活动」显示并复制机器码，提供报到开关 |
| 订单「设备」列永远为空 | 后台「签发」交付的是订单号即卡密 `P` + 12hex，客户端 `validate_key_format` 只收 `PAYONCE-XXXX-XXXX-XXXX`，客户拿订单号根本激活不了，也永远无法绑定 | 客户端同时接受两种卡密形态；`orderShapedCode()` 把订单号随 checkin 上报，`/api/device/checkin` 自动绑定；新增 `POST /api/ops/device-bind` 供运维按客户口报的机器码手动关联 |
| 自检覆盖不到 | F21 只测引擎与本地契约 | 新增 `env.trial_durable_credential` / `env.checkin_csp_origin` / `env.machine_fingerprint` 三项运行时检查，报告 `env.machine` 输出本机机器码；真机清单补「卸载重装验证试用不续期」 |

`POST /api/device/checkin` 的三条分支（首次 / 改绑 / 心跳）现在都返回 `serverNow` 与 `firstSeenAt`；客户端 `sync_trial_anchor` 把首见时间写进持久目录，未来时间 / 远古脏数据一律拒绝。线上已实测：checkin 返回首见时间 → 运维手动绑定 → `/api/ops/data` 订单设备列出现该机器码（探针数据已清理）；未鉴权的 `/api/ops/device-bind` 返回 401。

诚实边界：**这次已经发生的重装绕过无法追溯撤销**（本机 1.0.2 试用起点已重新生成，服务端此前没有该设备的首见记录）；1.0.3 起每次联网报到都会重新锚定，之后卸载重装不再续期。关闭报到开关后只剩本地持久凭据，服务端锚点不再更新。
