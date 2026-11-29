-- 设备机器码报到表（迁移 003）。
-- 背景：授权（licenses）只在激活签发后才落库，未激活设备在订单「设备」列一直是空的，
-- 运维无法把投诉用户的机器与订单对应起来。本表由桌面端启动时静默上报（/api/device/checkin）：
--   - 任何安装过的设备都会上报机器码（24h 节流），未购买也会记录；
--   - 用户在应用内填过订单号（P+12hex）则自动与订单绑定；
--   - 运维解绑置 unbound_at，设备重新填单后自动重新绑定。
-- 隐私边界：只上报 SHA-256 机器指纹 / 平台 / 版本 / 订单号，绝无文件内容与使用行为。
CREATE TABLE IF NOT EXISTS devices (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  machine       TEXT NOT NULL,               -- 64 位机器指纹 SHA-256（license.rs fingerprint）
  order_id      TEXT,                        -- 用户填过订单号且订单存在则绑定；否则 NULL
  platform      TEXT,                        -- windows / macos / linux
  app_version   TEXT,                        -- 上报时的应用版本
  first_seen_at INTEGER NOT NULL,
  last_seen_at  INTEGER NOT NULL,
  unbound_at    INTEGER,                     -- 运维解绑时间；NULL = 绑定有效
  FOREIGN KEY (order_id) REFERENCES orders(id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_devices_machine ON devices(machine);
CREATE INDEX IF NOT EXISTS idx_devices_order  ON devices(order_id, last_seen_at DESC);
