/**
 * 最近文件（UI/UX 专项 #169）：本地记录最近打开的 PDF/图片路径，
 * 空态时一键重新打开，省去每次翻目录。
 *
 * 纯逻辑与存储分离：list 操作全部可单测；存储经 injectable adapter，
 * Tauri 下用 localStorage（同 updateKnownUpdate 的做法）。
 * 隐私口径：只存本地路径与文件名，不出本机，不联网；与「文件永不上传」一致。
 */

export interface RecentFile {
  path: string;
  name: string;
  at: number;
}

export const RECENT_MAX = 8;
export const RECENT_STORAGE_KEY = "payoncepdf.recentFiles";

/** 追加/提前一条记录（去重、最旧淘汰）。非真实路径（空串）不记。 */
export function pushRecent(list: RecentFile[], path: string, now = Date.now()): RecentFile[] {
  if (!path || !path.trim()) return list;
  const name = path.split(/[\\/]/).pop() || path;
  const rest = list.filter((f) => f.path !== path);
  return [{ path, name, at: now }, ...rest].slice(0, RECENT_MAX);
}

/** 只认「像真实路径」的输入：预览模式拿到的纯文件名（无分隔符且无盘符）不记录。 */
export function isRealPath(path: string): boolean {
  if (!path || !path.includes("\\") && !path.includes("/")) return false;
  return true;
}

export function loadRecent(store: {
  getItem(key: string): string | null;
}): RecentFile[] {
  const raw = store.getItem(RECENT_STORAGE_KEY);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((x): x is RecentFile =>
        Boolean(x) && typeof (x as RecentFile).path === "string" && typeof (x as RecentFile).at === "number")
      .filter((x) => isRealPath(x.path))
      .slice(0, RECENT_MAX);
  } catch {
    return [];
  }
}

export function saveRecent(store: { setItem(key: string, value: string): void }, list: RecentFile[]): void {
  try {
    store.setItem(RECENT_STORAGE_KEY, JSON.stringify(list.slice(0, RECENT_MAX)));
  } catch { /* 存储满 / 禁用时不阻断主流程 */ }
}
