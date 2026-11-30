import { useEffect, useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent } from "react";
import { openOutputFolder } from "../lib/backend";
import type { FileItem } from "../lib/params";
import type { ToolId } from "../lib/types";

interface FileListProps {
  files: FileItem[];
  tool: ToolId;
  onRemove: (id: string) => void;
  onMove: (id: string, direction: -1 | 1) => void;
  onClear: () => void;
}

const STATUS_LABEL: Record<FileItem["status"], string> = {
  ready: "待处理",
  done: "完成",
  error: "失败",
  skipped: "已跳过",
};

function formatSize(bytes: number): string {
  if (bytes <= 0) return "-";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** #169 右键菜单：文件行的快捷操作。位置受窗口边界约束，点空白处 / Esc 关闭。 */
interface MenuState {
  file: FileItem;
  index: number;
  x: number;
  y: number;
}

export function FileList({ files, tool, onRemove, onMove, onClear }: FileListProps) {
  const [menu, setMenu] = useState<MenuState | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  // 关闭时机：任意点击 / 滚动 / Esc。capture 阶段监听，避免被行内点击先消费掉。
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); setMenu(null); }
    };
    document.addEventListener("pointerdown", close, true);
    document.addEventListener("wheel", close, true);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", close, true);
      document.removeEventListener("wheel", close, true);
      document.removeEventListener("keydown", onKey);
    };
  }, [menu]);

  const onRowContextMenu = (e: ReactMouseEvent<HTMLTableRowElement>, file: FileItem, index: number) => {
    e.preventDefault();
    // 菜单贴着光标，但整体不出窗口（菜单约 190×150px，留 16px 余量）。
    const x = Math.min(e.clientX, window.innerWidth - 206);
    const y = Math.min(e.clientY, window.innerHeight - 166);
    setMenu({ file, index, x, y });
  };

  const openFolder = async () => {
    if (!menu) return;
    const note = await openOutputFolder(menu.file.path);
    if (note) console.info(note); // 预览模式拿不到真实路径，静默即可（菜单本身就不可用）
    setMenu(null);
  };

  return (
    <section className="filelist" aria-label="文件列表">
      <div className="filelist-header">
        <span>文件列表（{files.length}）</span>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          onClick={onClear}
          disabled={files.length === 0}
          aria-label="清空文件列表"
        >
          清空
        </button>
      </div>

      {tool === "batch" ? (
        <p className="inline-note filelist-batch-note">
          批量处理按右侧面板选择的目录运行，此列表仅作参考、不参与批处理。
        </p>
      ) : null}

      {files.length === 0 ? (
        <p className="filelist-empty">尚未添加文件。用上方拖放区或「添加文件」加入待处理文件。</p>
      ) : (
        <table className="file-table">
          <thead>
            <tr>
              <th scope="col">序号</th>
              <th scope="col">文件名</th>
              <th scope="col">大小</th>
              <th scope="col">状态</th>
              <th scope="col">操作</th>
            </tr>
          </thead>
          <tbody>
            {files.map((file, index) => (
              <tr
                key={file.id}
                title="右键可打开所在文件夹、移序或删除"
                onContextMenu={(e) => onRowContextMenu(e, file, index)}
              >
                <td className="cell-index">{index + 1}</td>
                <td className="cell-name" title={file.path}>
                  <span>{file.name}</span>
                  {file.note ? <span className="cell-note">{file.note}</span> : null}
                </td>
                <td className="cell-size">{formatSize(file.size)}</td>
                <td className={`cell-status status-${file.status}`}>{STATUS_LABEL[file.status]}</td>
                <td className="cell-actions">
                  <button
                    type="button"
                    className="btn btn-icon"
                    aria-label={`上移 ${file.name}`}
                    disabled={index === 0}
                    onClick={() => onMove(file.id, -1)}
                  >
                    上移
                  </button>
                  <button
                    type="button"
                    className="btn btn-icon"
                    aria-label={`下移 ${file.name}`}
                    disabled={index === files.length - 1}
                    onClick={() => onMove(file.id, 1)}
                  >
                    下移
                  </button>
                  <button
                    type="button"
                    className="btn btn-icon btn-danger"
                    aria-label={`删除 ${file.name}`}
                    onClick={() => onRemove(file.id)}
                  >
                    删除
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {menu ? (
        <div
          ref={menuRef}
          className="ctx-menu"
          role="menu"
          aria-label={`文件操作：${menu.file.name}`}
          style={{ left: menu.x, top: menu.y }}
          // 自身的 pointerdown 不触发全局 close（在 capture 阶段也会先到 document，
          // 这里 stopPropagation 兜底，保证菜单内点击不闪退）。
          onPointerDown={(e) => e.stopPropagation()}
        >
          <button type="button" role="menuitem" onClick={() => { void openFolder(); }}>
            打开所在文件夹
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={menu.index === 0}
            onClick={() => { onMove(menu.file.id, -1); setMenu(null); }}
          >上移</button>
          <button
            type="button"
            role="menuitem"
            disabled={menu.index === files.length - 1}
            onClick={() => { onMove(menu.file.id, 1); setMenu(null); }}
          >下移</button>
          <button
            type="button"
            role="menuitem"
            className="ctx-menu-danger"
            onClick={() => { onRemove(menu.file.id); setMenu(null); }}
          >从列表移除</button>
        </div>
      ) : null}
    </section>
  );
}
