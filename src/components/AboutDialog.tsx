import { useState } from "react";
import type { AppInfo, UpdateCheckResult, UpdateProgress, UpdateSettings } from "../lib/types";
import { CheckboxField } from "./Field";

interface AboutSectionProps {
  info: AppInfo | null;
  /** 渠道版本（#167 mac 双渠道）：store = Mac App Store（更新由商店下发）。 */
  edition: "direct" | "store";
  logging: boolean;
  onLoggingChange: (value: boolean) => void;
  updateSettings: UpdateSettings;
  onUpdateEnabledChange: (value: boolean) => void;
  /** 当前已确认的可用更新（启动静默检查或手动检查的合并结果）；非空时显示版本提示框。 */
  updateNotice: UpdateCheckResult | null;
  /** 最近一次「检查更新」的反馈文案（已是最新 / 出错 / 预览模式不可用）。 */
  updateFeedback: string | null;
  installNote: string | null;
  installing: boolean;
  installProgress: UpdateProgress | null;
  onCheckUpdate: () => Promise<UpdateCheckResult>;
  onInstallUpdate: () => Promise<void>;
}

function mb(bytes: number | null): string {
  if (bytes == null || !Number.isFinite(bytes)) return "?";
  return (bytes / 1048576).toFixed(1);
}

/**
 * 「设置 → 关于」页签内容。原来是与本文件同名的独立对话框，
 * 2026-11-29 应用户要求把侧栏底部的信息入口收敛进「设置」，这里只保留内容，
 * 外壳（标题 / 关闭按钮）由 SettingsDialog 统一提供。
 *
 * 2026-11-29 在线热更：更新检查 / 安装状态由 App 统一持有（红点、静默检查共用）；
 * 有可用更新时在「检查更新」旁显示版本提示框，点「立即更新」进入自动下载安装。
 */
export function AboutSection({
  info,
  edition,
  logging,
  onLoggingChange,
  updateSettings,
  onUpdateEnabledChange,
  updateNotice,
  updateFeedback,
  installNote,
  installing,
  installProgress,
  onCheckUpdate,
  onInstallUpdate,
}: AboutSectionProps) {
  const [checking, setChecking] = useState(false);

  const handleCheck = async () => {
    setChecking(true);
    try {
      await onCheckUpdate();
    } finally {
      setChecking(false);
    }
  };

  return (
    <>
      <p className="dialog-lead">PayOnce PDF：一次买断，打开即用，文件只在这台电脑上处理。</p>

      <dl className="info-list">
        <div>
          <dt>版本</dt>
          <dd>{info?.version ?? "读取中…"}</dd>
        </div>
        <div>
          <dt>平台</dt>
          <dd>{info ? `${info.platform} / ${info.arch}` : "读取中…"}</dd>
        </div>
        <div>
          <dt>离线可用</dt>
          <dd>{info?.offlineCapable ? "是" : "读取中…"}</dd>
        </div>
        <div>
          <dt>数据收集</dt>
          <dd>无</dd>
        </div>
        <div>
          <dt>渠道</dt>
          <dd>{edition === "store" ? "Mac App Store（更新由商店下发）" : "官网 / 直销版"}</dd>
        </div>
      </dl>

      <h3 className="dialog-section-title">组件自检</h3>
      {info && info.sidecars.length > 0 ? (
        <table className="info-table">
          <thead>
            <tr>
              <th scope="col">组件</th>
              <th scope="col">架构</th>
              <th scope="col">状态</th>
            </tr>
          </thead>
          <tbody>
            {info.sidecars.map((s) => (
              <tr key={s.name}>
                <td>{s.name}</td>
                <td>{s.arch}</td>
                <td>{s.ready ? "就绪" : "缺失"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="inline-note">自检信息读取中…</p>
      )}

      <h3 className="dialog-section-title">更新（F9）</h3>
      <div className="dialog-settings">
        <CheckboxField
          label="允许检查更新（默认开启；关闭后不会发起任何更新请求）"
          checked={updateSettings.enabled}
          onChange={onUpdateEnabledChange}
        />
        <div className="dialog-actions">
          <button type="button" className="btn" onClick={handleCheck} disabled={checking}>
            {checking ? "处理中…" : "检查更新"}
          </button>
          {updateNotice?.available ? (
            <div className="update-banner" role="status">
              <span className="update-banner-text">
                <b>发现新版本 v{updateNotice.version}</b>
                {updateNotice.notes ? (
                  <span className="update-banner-notes">{updateNotice.notes}</span>
                ) : null}
                {installing && installProgress ? (
                  <span className="update-progress">
                    {installProgress.done
                      ? "下载完成，正在安装…"
                      : installProgress.total
                        ? `正在下载 ${mb(installProgress.received)} / ${mb(installProgress.total)} MB`
                        : `已下载 ${mb(installProgress.received)} MB`}
                  </span>
                ) : null}
              </span>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void onInstallUpdate()}
                disabled={installing}
              >
                {installing ? "正在更新…" : "立即更新"}
              </button>
            </div>
          ) : null}
        </div>
        {updateFeedback ? (
          <p className="inline-note" role="status">{updateFeedback}</p>
        ) : null}
        {installNote ? (
          <p className="inline-note" role="status">{installNote}</p>
        ) : null}
        <p className="inline-note">
          更新包需通过 Tauri Updater 的签名校验；失败时保留旧版本，可回滚。除手动点击和最多每 24
          小时一次的启动静默检查外不会联网。
        </p>
      </div>

      <div className="dialog-settings">
        <CheckboxField
          label="启用本地日志（默认关闭，仅记录操作类型与错误码）"
          checked={logging}
          onChange={onLoggingChange}
        />
      </div>
    </>
  );
}
