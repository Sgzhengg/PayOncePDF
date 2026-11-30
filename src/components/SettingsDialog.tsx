import { useState } from "react";
import type {
  AppInfo,
  LicenseState,
  UpdateCheckResult,
  UpdateProgress,
  UpdateSettings,
} from "../lib/types";
import { AboutSection } from "./AboutDialog";
import { SelfCheckSection } from "./SelfCheckDialog";
import { LicenseSection } from "./LicensePanel";
import { NetworkSection } from "./NetworkPanel";
import { Dialog } from "./Dialog";

export type SettingsTab = "about" | "selfcheck" | "license" | "network";

const TABS: { id: SettingsTab; label: string }[] = [
  { id: "about", label: "关于" },
  { id: "selfcheck", label: "运行自检" },
  { id: "license", label: "授权" },
  { id: "network", label: "网络活动" },
];

interface SettingsDialogProps {
  initialTab?: SettingsTab;
  info: AppInfo | null;
  /** 渠道版本（#167 mac 双渠道）。 */
  edition: "direct" | "store";
  logging: boolean;
  onLoggingChange: (value: boolean) => void;
  updateSettings: UpdateSettings;
  onUpdateEnabledChange: (value: boolean) => void;
  /** 在线热更：可用更新 / 检查反馈 / 安装状态（App 统一持有，与侧栏红点同源）。 */
  updateNotice: UpdateCheckResult | null;
  updateFeedback: string | null;
  installNote: string | null;
  installing: boolean;
  installProgress: UpdateProgress | null;
  onCheckUpdate: () => Promise<UpdateCheckResult>;
  onInstallUpdate: () => Promise<void>;
  license: LicenseState | null;
  onActivate: (key: string) => Promise<void>;
  onClose: () => void;
}

/**
 * 统一的「设置」对话框（2026-11-29 用户要求：侧栏底部原来散落的
 * 信息 / 关于 / 运行自检 / 授权 / 网络活动五个入口，收敛为侧栏一个「设置」按钮，
 * 这四块内容以页签形式放进本对话框；「信息」只是分组标题，随之取消）。
 *
 * 缴费弹窗（paywall）仍走独立对话框，但它跳转授权页时以 initialTab="license" 打开这里。
 */
export function SettingsDialog({
  initialTab = "about",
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
  license,
  onActivate,
  onClose,
}: SettingsDialogProps) {
  const [tab, setTab] = useState<SettingsTab>(initialTab);

  return (
    <Dialog title="设置" wide onClose={onClose}>
      <div className="settings-layout">
        <nav className="settings-tabs" role="tablist" aria-label="设置分区">
          {TABS.map((t) => (
            <button
              type="button"
              key={t.id}
              role="tab"
              aria-selected={tab === t.id}
              className={`settings-tab${tab === t.id ? " is-active" : ""}`}
              onClick={() => setTab(t.id)}
            >
              {t.label}
            </button>
          ))}
        </nav>
        <div className="settings-content" role="tabpanel" aria-label={TABS.find((t) => t.id === tab)?.label}>
          {tab === "about" ? (
            <AboutSection
              info={info}
              edition={edition}
              logging={logging}
              onLoggingChange={onLoggingChange}
              updateSettings={updateSettings}
              onUpdateEnabledChange={onUpdateEnabledChange}
              updateNotice={updateNotice}
              updateFeedback={updateFeedback}
              installNote={installNote}
              installing={installing}
              installProgress={installProgress}
              onCheckUpdate={onCheckUpdate}
              onInstallUpdate={onInstallUpdate}
            />
          ) : null}
          {tab === "selfcheck" ? <SelfCheckSection /> : null}
          {tab === "license" ? <LicenseSection state={license} onActivate={onActivate} /> : null}
          {tab === "network" ? <NetworkSection /> : null}
        </div>
      </div>
    </Dialog>
  );
}
