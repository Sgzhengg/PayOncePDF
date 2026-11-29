/**
 * 设备机器码报到（F8 商业化配套，运维「订单 ↔ 设备」映射的数据来源）。
 *
 * 背景：授权（license）只在激活签发后才落服务端，未激活设备在运维订单表
 * 看不到机器码，投诉无法定位。本模块在应用启动时静默上报一次：
 *   - 24h 节流（与更新检查同节奏，不增加联网频率感知）；
 *   - 只上报 机器指纹 / 平台 / 版本 / 订单号，绝无文件内容与使用行为；
 *   - 用户已保存的激活码形如订单号（P+12hex）时随上报绑定订单；
 *   - 失败静默吞掉：报到失败不影响任何功能，下次启动再试。
 */

// 与 PAYMENT_URL 同源：官网即 API 宿主（Cloudflare Pages）。
const CHECKIN_URL = "https://payoncepdf.com/api/device/checkin";

const LAST_CHECKIN_KEY = "payoncepdf.deviceLastCheckinAt";
// 24h 节流：与 silentCheckUpdate 的 SILENT_CHECK_INTERVAL_MS 保持一致。
const CHECKIN_INTERVAL_MS = 24 * 60 * 60 * 1000;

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

function readLastCheckin(): number | undefined {
  try {
    const raw = localStorage.getItem(LAST_CHECKIN_KEY);
    if (raw) return Number(raw) || undefined;
  } catch {
    // 隐私模式 / 禁用存储：退回「未报到过」，最多多发一次，无害
  }
  return undefined;
}

function rememberCheckin(now: number): void {
  try {
    localStorage.setItem(LAST_CHECKIN_KEY, String(now));
  } catch {
    // 忽略存储不可用
  }
}

/**
 * 启动静默报到。永远不抛错：任何失败都视为「本轮跳过」。
 * @param platform  应用平台（getAppInfo().platform，如 windows / macos）
 * @param appVersion 应用版本（getAppInfo().version）
 */
export async function checkinDevice(
  platform: string,
  appVersion: string,
): Promise<{ reported: boolean; bound?: boolean }> {
  const { IS_TAURI, getMachineInfo } = await import("./backend");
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
    rememberCheckin(Date.now()); // 无论服务端结果如何，本轮都算已报到（24h 后再试）
    if (!res.ok) return { reported: true };
    const data = (await res.json().catch(() => ({}))) as { bound?: boolean };
    return { reported: true, bound: data.bound };
  } catch {
    // 网络失败：不写节流时间戳，下次启动尽快重试
    return { reported: false };
  }
}
