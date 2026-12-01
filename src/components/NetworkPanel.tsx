// PRD §6.4：网络活动说明页，教用户自行验证文件不会外发。
// 2026-11-29 起：「网络活动」不再是独立对话框，而是「设置」对话框里的一个页签。
// 2026-12-01（1.0.3）：如实披露设备报到（此前页面仍写「除首次激活外不发请求」，
// 与后台 checkin 链路矛盾），并展示 / 复制本机机器码、提供报到开关。

import { useEffect, useState } from "react";
import { getMachineInfo } from "../lib/backend";
import { deviceReportingEnabled, setDeviceReporting } from "../lib/device";

export function NetworkSection() {
  const [machine, setMachine] = useState<string | null>(null);
  const [enabled, setEnabled] = useState<boolean>(() => deviceReportingEnabled());
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let alive = true;
    getMachineInfo()
      .then((v) => {
        if (alive) setMachine(v?.fingerprint ?? null);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  const copyMachine = async () => {
    if (!machine) return;
    try {
      await navigator.clipboard.writeText(machine);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  };

  const toggleReporting = (next: boolean) => {
    setDeviceReporting(next);
    setEnabled(next);
  };

  return (
    <>
      <p className="dialog-lead">
        本应用不上传任何文件内容。文件处理全部在本机完成；网络请求最多四类，且都可自行核对。
      </p>
      <ul className="bullet-list">
        <li>首次激活：只发送密钥与机器指纹哈希，不与任何文件信息关联。</li>
        <li>检查更新：仅请求版本清单，可在「关于」里关闭。</li>
        <li>设备机器码报到：启动时按 24h 节流，只上报机器指纹哈希 / 平台 / 版本 / 订单号，用于售后定位；可在下方关闭。</li>
        <li>官网下载与购买：仅在你主动点击时打开浏览器。</li>
      </ul>

      <h3 className="dialog-section-title">本机机器码</h3>
      <p className="inline-note">
        SHA-256 指纹，不可逆、不含文件内容。报故障时把这串码发给支持，运维可在后台按前缀反查。
      </p>
      <div style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 8, flexWrap: "wrap" }}>
        <code style={{ fontSize: 12, wordBreak: "break-all", flex: "1 1 320px" }}>
          {machine ?? "读取中…"}
        </code>
        <button type="button" className="btn" onClick={copyMachine} disabled={!machine}>
          {copied ? "已复制" : "复制机器码"}
        </button>
      </div>

      <h3 className="dialog-section-title">设备报到</h3>
      <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer" }}>
        <input
          type="checkbox"
          checked={enabled}
          onChange={(e) => toggleReporting(e.target.checked)}
        />
        <span>允许启动时上报机器码（每 24 小时最多一次）</span>
      </label>
      <p className="inline-note">
        关闭后应用不再发起该请求，运维后台也就看不到本机机器码；处理退款、解绑或故障时需要你手动提供上面的机器码。开关即时生效，不影响任何本地功能。
      </p>

      <h3 className="dialog-section-title">如何自行验证</h3>
      <ol className="bullet-list ordered">
        <li>打开系统网络监控或抓包工具（如 Wireshark、Fiddler、Little Snitch）。</li>
        <li>按进程过滤 PayOnce PDF。</li>
        <li>执行一次任意处理任务，观察是否有文件数据流向外部地址。</li>
        <li>断开网络后重复操作，功能应照常可用（首次激活除外）。</li>
      </ol>
    </>
  );
}
