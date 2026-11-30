# macOS 移植与双渠道发行方案（#167，2026-12-01）

> 决策更新：此前口径是「不上 Mac App Store」（见旧版 user-manual / support-template）。
> 本文档将其升级为**双渠道并行**：Gumroad `.dmg` 直发 + MAS（Mac App Store）上架。
> 两渠道用同一份代码、同一套引擎，差异收敛在**渠道版本（edition）+ 签名/打包 + 激活方式**三点。

## 1. 双渠道总览

| | Gumroad 直发（direct） | MAS（store） |
| --- | --- | --- |
| 产物 | `PayOnce PDF.app` / `.dmg`（universal） | `PayOnce PDF.pkg`（沙盒版，提审用） |
| 签名证书 | Developer ID Application | Apple Distribution（3rd Party Mac Developer Application） |
| 公证 | notarytool + staple（必做） | 不需要公证（Apple 审核本身就是门禁） |
| 沙盒 | 无（Hardened Runtime） | **必须 App Sandbox** |
| 授权 | license key（PAYONCE-…）激活 | 商店付费购买即授权，**无 license key** |
| 自动更新 | tauri updater（自更新端点） | **禁用自更新**（商店下发更新，沙盒不允许自写） |
| 提交渠道 | Gumroad / 官网直链 | App Store Connect（Application Loader / Transporter） |
| CI secrets | `MACOS_CERT_P12` + Apple ID 公证三件套 | `MACOS_DIST_CERT_P12` + `MACOS_INSTALLER_CERT_P12`（新增） |

**edition 探测**（`license.rs::app_edition()`，优先级从高到低）：

1. **运行时收据探测**：可执行文件所在 `.app/Contents/_MASReceipt/receipt` 存在 → store。
   这是 MAS 安装的事实标志，最可靠，无需任何构建期配置。
2. **构建期注入**：`PAYONCE_EDITION=store` 环境变量（MAS 构建 CI 注入，兜底）。
3. 其余一律 `direct`（Windows 永远是 direct）。

## 2. MAS 沙盒可行性评估（本产品的具体路径）

产品的四大沙盒敏感点逐一判定：

| 依赖 | 沙盒下的结论 | 依据 |
| --- | --- | --- |
| **sidecar（tesseract/qpdf 二进制）** | ✅ 可行 | 二进制内嵌 `.app/Contents/MacOS/`，随包签名后沙盒内可执行（exec 自己 bundle 内的已签名代码不受限）。CI 已有逐文件 codesign 逻辑，MAS 分支复用 |
| **PDFium dylib** | ✅ 可行 | 同上，`Contents/Resources/libpdfium.dylib` 签名即可 |
| **tessdata 语言包** | ✅ 可行（内置包） | `resources/tessdata/*` 打进 bundle 只读，沙盒读自己容器合法。**注意**：用户自装语言包功能在 MAS 版不可用（需写盘），内置 eng+chi_sim 覆盖主场景即可 |
| **任意文件读写** | ⚠️ 需 entitlements | 用户通过**打开对话框/拖拽**给的文件天然可读；保存需要 `com.apple.security.files.user-selected.read-write` + 书签 entitlement（复访同一文件）。Tauri 文件对话框返回的路径属 user-selected 语义，直接可用 |
| **网络（激活服务端）** | — | store 版**不激活**，无网络需求；updater 已禁用。entitlement 不申请 network.client，审核口径更干净 |

**已知风险**：
- 拖拽进窗口的文件在 macOS 13+ 沙盒下 Tauri 拿到的是路径而非安全书签——首启真机验证拖拽链路，不行则引导走「打开」按钮（对话框语义 100% 可靠）。
- `*_edited` 连续编辑（对上次输出文件再写）在书签 entitlement 下可行，真机验证。

## 3. 构建与打包链路

### direct（现状，已具备）

```
cargo/tauri build → .app → 逐文件 codesign(hardened runtime)
  → 整包 codesign → hdiutil dmg → notarytool → staple
```
CI `build.yml` mac job 已完整实现（macos-14 arm64 + macos-13 x64 → universal 合成）。

### store（新增）

```
tauri build --config tauri.store.conf.json   # 无 updater、MAS entitlements
  → .app → 逐文件 codesign(Apple Distribution + MAS entitlements)
  → 整包 codesign → productbuild --component --sign(Installer 证书) → .pkg
  → 人工经 Transporter 上传 App Store Connect
```

- `tauri.store.conf.json`：merge 配置，`createUpdaterArtifacts=false` + macOS entitlements 指向 MAS plist。
- `scripts/make-mas-pkg.sh`：封装 codesign → productbuild，本地与 CI 共用。
- universal 合成沿用现有 universal job 产物。

## 4. 授权模型差异

- **direct**：不变。试用期 → E2005 门控 → license key 激活（离线验证 Ed25519 + 服务端复验）。
- **store**：`app_edition()=="store"` 时 `LicenseState` 直接返回 `status:"active", can_export:true`——
  商店收据由 Apple 托管，我们不重复实现收据校验（付费应用上架即按购买授权）。
  前端 paywall / 激活入口 / 更新检查全部跳过（`getEdition()` 门控）。

## 5. 实施清单与现状

| 项 | 状态 |
| --- | --- |
| CI mac 矩阵 + Developer ID 签名 + 公证 + dmg | ✅ 已有（build.yml） |
| sidecar/OCR 平台分支（macos） | ✅ 已有（sidecar.rs / ocr.rs） |
| edition 探测 + store 版跳过激活 | ✅ 本次落地（license.rs / commands / 前端门控） |
| 双 entitlements + store 构建配置 + make-mas-pkg.sh | ✅ 本次落地 |
| CI MAS 打包 job（secrets 驱动） | ✅ 本次落地（凭据未配置时 SKIP） |
| Apple Developer Program 账号（两套证书） | ⬜ 人工办理（$99/年） |
| mac 实机构建回归（9 项真机清单 + 拖拽沙盒验证） | ⬜ 等 mac |
| MAS 提审素材（截图/描述/隐私问卷/审核备注） | ⬜ 提审前做 |
| Pricing 决策：MAS 单价（Apple 抽 15%/30%） | ⬜ 建议 $49（高于 Gumroad $39 覆盖抽成，或 T1 区 $39 保持同价） |

## 6. MAS 提审要点（提前备好，避免拒审返工）

1. **沙盒理由**：所有处理在本地完成；文件访问全部经用户对话框/拖拽——这是审核欢迎的形态。
2. **隐私问卷**：不收集任何数据（设备报到 checkin 仅 direct 版走，store 版应编译期关闭或明确申报）。⚠️ store 版应禁用 checkin 上报（App Store 审核对无申报的网络上报敏感）。
3. **演示账号**：无需登录，审核备注说明「离线应用，无账号系统」。
4. **OCR 语言包**：说明内置中英文，无需联网下载。
5. **版本号同步**：MAS 版与 direct 版版本号保持一致（1.0.1 起）。
