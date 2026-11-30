#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# make-mas-pkg.sh — 把 Tauri 产出的 .app 打成 Mac App Store 提审用 .pkg
#
# 用法：make-mas-pkg.sh <app路径> <输出pkg路径>
# 环境变量：
#   MACOS_APP_SIGN_IDENTITY   Application 签名身份
#                             （"Apple Distribution: ..." / "3rd Party Mac Developer Application: ..."）
#   MACOS_PKG_SIGN_IDENTITY   Installer 签名身份
#                             （"3rd Party Mac Developer Installer: ..." / "Apple Distribution" 亦可）
#   MACOS_MAS_ENTITLEMENTS    MAS entitlements plist（默认随仓库）
#
# 与 direct 渠道的区别（docs/mac-port-plan.md §3）：
#   - 用 Apple Distribution（不是 Developer ID）签名
#   - 带沙盒 entitlements（Entitlements-MAS.plist）
#   - productbuild 打 .pkg（不是 hdiutil 打 .dmg）
#   - 不公证（MAS 提审不走 notarytool）
#   - sidecar 与 dylib 必须先用同一身份逐文件签名，否则整包签名校验失败
# ---------------------------------------------------------------------------
set -euo pipefail

APP="$1"
OUT="$2"
ENT="${MACOS_MAS_ENTITLEMENTS:-$(dirname "$0")/../src-tauri/entitlements/Entitlements-MAS.plist}"

[ -d "$APP" ] || { echo "错误：未找到 $APP" >&2; exit 1; }
[ -f "$ENT" ] || { echo "错误：未找到 entitlements $ENT" >&2; exit 1; }

APP_ID="${MACOS_APP_SIGN_IDENTITY:?必须设置 MACOS_APP_SIGN_IDENTITY（Apple Distribution / 3rd Party Mac Developer Application）}"
PKG_ID="${MACOS_PKG_SIGN_IDENTITY:-$APP_ID}"

echo "==> 逐文件签名 sidecar 与 dylib（沙盒包内嵌代码必须先签）"
for f in "$APP/Contents/MacOS"/qpdf-* "$APP/Contents/MacOS"/tesseract-*; do
  [ -f "$f" ] && codesign --force --options runtime --timestamp --sign "$APP_ID" --entitlements "$ENT" "$f"
done
DYLIB="$APP/Contents/Resources/libpdfium.dylib"
[ -f "$DYLIB" ] && codesign --force --options runtime --timestamp --sign "$APP_ID" --entitlements "$ENT" "$DYLIB"

echo "==> 整包签名（沙盒 entitlements）"
codesign --deep --force --options runtime --timestamp --sign "$APP_ID" --entitlements "$ENT" "$APP"
codesign --verify --deep --strict --verbose=2 "$APP"

echo "==> productbuild 打 pkg"
rm -f "$OUT"
productbuild --component "$APP" /Applications --sign "$PKG_ID" "$OUT"

echo "==> 完成：$OUT"
echo "    下一步：经 Transporter / Application Loader 上传 App Store Connect"
