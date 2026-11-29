-- PayOncePDF 运维后台数据库结构（Cloudflare D1 / SQLite）
-- 参考：E:/grabber/site/schema.sql 与 Grabber migrations/001_init.sql 的组织方式，
-- 按 PayOncePDF 实际业务裁剪（设计依据 docs/activation-service-plan.md）：
--   - 无手机端 / 无 8 位激活码 → 不需要 mobile_codes
--   - 每把 key 最多 3 台设备（seats 默认 3）
--   - 监控对象是「静态站 + R2 下载链路」，不是各站点解析成功率
--   - **不做客户端遥测**：官网隐私政策承诺除激活/可选更新/装语言包外不联网，
--     因此没有 client_events 表；监控数据只来自外部探测机与读取侧巡检。

-- 发布台账：每次发版登记一行，看板对账 R2 实际对象（大小 / 校验和）。
CREATE TABLE IF NOT EXISTS releases (
  version      TEXT PRIMARY KEY,            -- 1.0.1
  r2_key       TEXT NOT NULL,               -- v1.0.1/PayOnce-PDF-Setup-1.0.1.exe
  size_bytes   INTEGER NOT NULL,
  sha256       TEXT NOT NULL,
  signed       INTEGER NOT NULL DEFAULT 0,  -- 是否 Authenticode 签名（当前 0）
  updater_signed INTEGER NOT NULL DEFAULT 0, -- 是否附 minisign 更新签名
  notes        TEXT,
  released_at  INTEGER NOT NULL
);

-- 探测记录：外部探测机（GitHub Actions scripts/probe_run.mjs）或读取侧自检的流水。
CREATE TABLE IF NOT EXISTS probe_runs (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  target       TEXT NOT NULL,               -- site:home / dl:v1.0.1 / sums:v1.0.1 ...
  ok           INTEGER NOT NULL,            -- 1 / 0
  http_code    INTEGER,
  size_bytes   INTEGER,                     -- HEAD 实测 Content-Length
  expected_bytes INTEGER,                   -- releases.size_bytes（对账基准）
  error_code   TEXT,                        -- TIMEOUT / HTTP_5XX / SIZE_MISMATCH / NOT_FOUND ...
  detail       TEXT,
  source       TEXT NOT NULL DEFAULT 'probe', -- probe / read-side
  started_at   INTEGER NOT NULL,
  finished_at  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_probe_target ON probe_runs(target, started_at DESC);

-- 每个探测目标的聚合状态（红绿灯）；连续失败翻转 red，恢复翻转 green。
CREATE TABLE IF NOT EXISTS site_status (
  target            TEXT PRIMARY KEY,
  state             TEXT NOT NULL DEFAULT 'unknown', -- green / yellow / red / unknown
  consecutive_fail  INTEGER NOT NULL DEFAULT 0,
  last_ok_at        INTEGER,
  last_fail_at      INTEGER,
  last_error_code   TEXT,
  snooze_until      INTEGER,              -- 「标记处理 2h」期间不推送告警
  updated_at        INTEGER NOT NULL
);

-- 事件：连续失败自动开 P1，恢复自动关；人工只处理未关闭的。
CREATE TABLE IF NOT EXISTS incidents (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  target        TEXT NOT NULL,
  kind          TEXT NOT NULL,              -- DOWNLOAD_LINK / SITE_PAGE / SUMS_MISMATCH / STALE_PROBE
  level         TEXT NOT NULL DEFAULT 'P1', -- P0 / P1 / P2
  error_code    TEXT,
  summary       TEXT,
  opened_at     INTEGER NOT NULL,
  closed_at     INTEGER,
  close_reason  TEXT                        -- recovered / manual / snooze_expired
);
CREATE INDEX IF NOT EXISTS idx_incidents_open ON incidents(closed_at, opened_at DESC);

-- 订单（激活服务上线前的预留表，结构与 docs/activation-service-plan.md 一致）
CREATE TABLE IF NOT EXISTS orders (
  id            TEXT PRIMARY KEY,           -- 用户可见订单号
  provider      TEXT NOT NULL,              -- gumroad / manual
  provider_ref  TEXT,                       -- Gumroad sale_id（幂等键）
  email         TEXT,
  plan          TEXT NOT NULL DEFAULT 'personal',
  amount_cents  INTEGER,
  currency      TEXT DEFAULT 'USD',
  status        TEXT NOT NULL DEFAULT 'pending', -- pending / paid / refunded / cancelled
  seats         INTEGER NOT NULL DEFAULT 3, -- 每把 key 最多 3 台设备
  created_at    INTEGER NOT NULL,
  paid_at       INTEGER,
  note          TEXT
);
CREATE INDEX IF NOT EXISTS idx_orders_email  ON orders(email);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);

-- 授权（激活服务签发的 activation.json 全文；machine = 设备指纹 SHA-256）
CREATE TABLE IF NOT EXISTS licenses (
  id            TEXT PRIMARY KEY,
  order_id      TEXT NOT NULL,
  machine       TEXT NOT NULL,
  payload       TEXT NOT NULL,
  edition       TEXT NOT NULL DEFAULT 'Standard',
  created_at    INTEGER NOT NULL,
  revoked_at    INTEGER,
  FOREIGN KEY (order_id) REFERENCES orders(id)
);
CREATE INDEX IF NOT EXISTS idx_licenses_machine ON licenses(machine);
CREATE INDEX IF NOT EXISTS idx_licenses_order   ON licenses(order_id);

-- 审计流水：激活事件（未来）+ 后台操作（现在）
CREATE TABLE IF NOT EXISTS events (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  kind          TEXT NOT NULL,              -- ops_snooze / ops_resolve / ops_recheck / ops_release / activate_*（未来）
  ref           TEXT,                       -- 关联对象：incident id / order id / version
  detail        TEXT,
  ip            TEXT,
  ua            TEXT,
  at            INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_at ON events(at DESC);
