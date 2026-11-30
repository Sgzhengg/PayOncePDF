import { useState } from "react";
import type { ReactNode } from "react";

/**
 * #169 视觉减负：参数面板的可折叠分组。
 *
 * 少数高频参数放外面，低频高级参数收进分组里、默认折叠——
 * 面板第一屏只剩「填两个框就能执行」的最小集合。
 * 展开状态按 id 记忆在本机 localStorage：用户展开过一次，下次打开保持展开；
 * 不联网、不上传，与全应用「只存本机」口径一致。
 */
interface ParamSectionProps {
  /** 折叠状态持久化键的一部分；同一面板内必须唯一。 */
  id: string;
  title: string;
  /** 收起时也希望能预告里面有啥，放标题右侧的小字。 */
  hint?: string;
  defaultOpen?: boolean;
  children: ReactNode;
}

function readOpen(id: string, defaultOpen: boolean): boolean {
  try {
    const v = localStorage.getItem(`payoncepdf.section.${id}`);
    if (v !== null) return v === "1";
  } catch {
    // 隐私模式 / 存储不可用时退回默认值
  }
  return defaultOpen;
}

export function ParamSection({ id, title, hint, defaultOpen = false, children }: ParamSectionProps) {
  const [open, setOpen] = useState(() => readOpen(id, defaultOpen));
  const toggle = () => {
    setOpen((v) => {
      const next = !v;
      try {
        localStorage.setItem(`payoncepdf.section.${id}`, next ? "1" : "0");
      } catch {
        // 忽略存储不可用：状态只影响本次会话
      }
      return next;
    });
  };
  return (
    <section className={`param-section${open ? " is-open" : ""}`}>
      <button
        type="button"
        className="param-section-head"
        aria-expanded={open}
        onClick={toggle}
      >
        <span className="param-section-arrow" aria-hidden="true">{open ? "▾" : "▸"}</span>
        <span className="param-section-title">{title}</span>
        {hint ? <span className="param-section-hint">{hint}</span> : null}
      </button>
      {open ? <div className="param-section-body">{children}</div> : null}
    </section>
  );
}
