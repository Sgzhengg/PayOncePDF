/**
 * 设备机器码报到（F8 商业化配套，运维「订单 ↔ 设备」映射的数据来源）。
 *
 * 背景：授权（license）只在激活签发后才落服务端，未激活设备在运维订单表
 * 看不到机器码，投诉无法定位。本模块在应用启动时静默上报一次：
 *   - 24h 节流（与更新检查同节奏，不增加联网频率感知）；
 *   - 只上报 机器指纹 / 平台 / 版本 / 订单号，绝无文件内容与使用行为；
 *   - 用户已保存的激活码形如订单号（P+12hex）时随上报绑定订单；
 *   - 失败静默吞掉：报到失败不影响任何功能，下次启动再试。
 *
 * 1.0.3 修复：
 *   ① WebView 的 CSP connect-src 原先不含官网 origin，fetch 被静默拦截，
 *      后台因此永远看不到机器码（`tauri.conf.json` 已放行 payoncepdf.com）；
 *   ② 服务端返回 `firstSeenAt` 后交给 Rust 写持久试用锚点，卸载重装 /
 *      改系统时间都无法重置 7 天试用；
 *   ③ 用户可在「设置 → 网络活动」关闭报到，关闭后不再发起该请求。
 */

// 与 PAYMENT_URL 同源：官网即 API 宿主（Cloudflare Pages）。
const CHECKIN_URL = "https://payoncepdf.com/api/device/checkin";

const LAST_CHECKIN_KEY = "payoncepdf.deviceLastCheckinAt";
const REPORTING_ENABLED_KEY = "payoncepdf.deviceReportingEnabled";
// 24h 节流：与 silentCheckUpdate 的 SILENT_CHECK_INTERVAL_MS 保持一致。
const CHECKIN_INTERVAL_MS = 24 * 60 * 60 * 1000;
// 与 Rust `license.rs::ANCHOR_MIN_MS` 一致：2020-01-01 UTC。
export const ANCHOR_MIN_MS = 1_577_836_800_000;

/** 订单号形态的激活码（P + 12 位 hex，运维后台签发交付的「订单即卡密」）。 */
export function orderShapedCode(code: string | undefined | null): string | null {
  const v = (code ?? "").trim().toUpperCase();
  return /^P[0-9A-F]{12}$/.test(v) ? v : null;
}

/** 是否已到下次报到时间（节流判定，纯函数便于单测）。 */
export function shouldCheckinNow(
  lastCheckinAt: number | undefined,
  now: number,
  intervalMs: number = CHECKIN_INTERVAL_MS,
): boolean {
  return !(lastCheckinAt && now - lastCheckinAt < intervalMs);
}

/** 服务端首见时间是否值得写入持久锚点（拒绝未来时间 / 远古脏数据）。 */
export function shouldSyncAnchor(firstSeenAt: unknown, now: number): boolean {
  return (
    typeof firstSeenAt === "number" &&
    Number.isFinite(firstSeenAt) &&
    firstSeenAt >= ANCHOR_MIN_MS &&
    firstSeenAt <= now + 24 * 60 * 60 * 1000
  );
}

function readStorage(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // 隐私模式 / 禁用存储：忽略
  }
}

function readLastCheckin(): number | undefined {
  const raw = readStorage(LAST_CHECKIN_KEY);
  if (raw) return Number(raw) || undefined;
  return undefined;
}

/** 设备报到开关（默认开启）。关闭后运维后台看不到本机机器码，需自行提供。 */
export function deviceReportingEnabled(): boolean {
  return readStorage(REPORTING_ENABLED_KEY) !== "0";
}

export function setDeviceReporting(enabled: boolean): void {
  writeStorage(REPORTING_ENABLED_KEY, enabled ? "1" : "0");
}

export interface CheckinResult {
  reported: boolean;
  bound?: boolean;
  /** 本机机器码，供设置面板与自检报告之外的 UI 展示。 */
  machine?: string;
  /** 是否成功把服务端首见时间写入持久试用锚点。 */
  syncedAnchor?: boolean;
  disabled?: boolean;
}

/**
 * 启动静默报到。永远不抛错：任何失败都视为「本轮跳过」。
 * @param platform  应用平台（getAppInfo().platform，如 windows / macos）
 * @param appVersion 应用版本（getAppInfo().version）
 */
export async function checkinDevice(
  platform: string,
  appVersion: string,
): Promise<CheckinResult> {
  if (!deviceReportingEnabled()) return { reported: false, disabled: true };
  const { IS_TAURI, getMachineInfo, syncTrialAnchor } = await import("./backend");
  if (!IS_TAURI) return { reported: false }; // 浏览器预览不联网
  if (!shouldCheckinNow(readLastCheckin(), Date.now())) return { reported: false };

  let machine: string | null = null;
  let code: string | null = null;
  try {
    const info = await getMachineInfo();
    machine = info?.fingerprint ?? null;
    code = info?.code ?? null;
  } catch {
    return { reported: false };
  }
  if (!machine || !/^[0-9a-f]{64}$/.test(machine)) return { reported: false };

  const orderId = orderShapedCode(code);
  try {
    const res = await fetch(CHECKIN_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        machine,
        orderId: orderId ?? undefined,
        platform: platform || undefined,
        appVersion: appVersion || undefined,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    // 无论服务端结果如何，本轮都算已报到（24h 后再试），避免失败风暴。
    writeStorage(LAST_CHECKIN_KEY, String(Date.now()));
    if (!res.ok) return { reported: true, machine };
    const data = (await res.json().catch(() => ({}))) as {
      bound?: boolean;
      firstSeenAt?: number;
      serverNow?: number;
    };
    let syncedAnchor = false;
    if (shouldSyncAnchor(data.firstSeenAt, Date.now())) {
      try {
        syncedAnchor = await syncTrialAnchor(data.firstSeenAt as number);
      } catch {
        // 锚点写入失败不影响报到本身；下次启动会再试。
      }
    }
    return { reported: true, bound: data.bound, machine, syncedAnchor };
  } catch {
    // 网络失败 / CSP 拦截：不写节流时间戳，下次启动尽快重试。
    return { reported: false, machine };
  }
}
