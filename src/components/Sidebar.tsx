import { ALL_TOOLS } from "../lib/params";
import type { ToolId } from "../lib/types";

// 2026-11-29 起侧栏底部只留一个「设置」入口：关于 / 运行自检 / 授权 / 网络活动
// 全部移进 SettingsDialog 的页签；paywall 仍由缴费弹窗单独触发，不经侧栏。
export type DialogView = "settings" | "paywall";

interface SidebarProps {
  active: ToolId;
  onSelect: (tool: ToolId) => void;
  onOpen: (view: DialogView) => void;
  /** 收起左侧工具栏，把空间让给文档画布（顶栏「工具」开关可再展开）。 */
  onCollapse?: () => void;
}

export function Sidebar({ active, onSelect, onOpen, onCollapse }: SidebarProps) {
  return (
    <nav className="sidebar" aria-label="功能导航">
      <div className="brand">
        <div className="brand-row">
          <span className="brand-name">PayOnce PDF</span>
          {onCollapse ? (
            <button
              type="button"
              className="panel-collapse"
              aria-label="收起左侧工具栏"
              title="收起工具栏，给文档腾地方（顶栏「工具」可再展开）"
              onClick={onCollapse}
            >‹</button>
          ) : null}
        </div>
        <span className="brand-sub">一次付费 PDF</span>
      </div>

      <ul className="tool-list">
        {ALL_TOOLS.map((tool) => (
          <li key={tool.id}>
            <button
              type="button"
              className={`tool-btn ${active === tool.id ? "is-active" : ""}`}
              aria-current={active === tool.id ? "page" : undefined}
              title={tool.hint}
              onClick={() => onSelect(tool.id)}
            >
              <span className="tool-btn-label">{tool.label}</span>
              <span className="tool-btn-hint">{tool.hint}</span>
            </button>
          </li>
        ))}
      </ul>

      <div className="sidebar-footer">
        <button
          type="button"
          className="footer-btn footer-btn-settings"
          aria-haspopup="dialog"
          title="关于、运行自检、授权与网络活动都在这里"
          onClick={() => onOpen("settings")}
        >
          设置
        </button>
      </div>
    </nav>
  );
}
