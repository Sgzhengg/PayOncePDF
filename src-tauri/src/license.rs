//! F8：授权 / 试用 / 离线激活缓存（PRD §7 F8、§10、§11；CONTRACT §1/§2）。
//!
//! 设计要点：
//! - 7 天全功能试用，首次启动在 `app_data_dir/trial.json` 写入 `startedAt` + sha256 摘要
//!   （绑定机器指纹，防止随手改日期/从别的机器拷贝文件）。
//! - 买断密钥 `PAYONCE-XXXX-XXXX-XXXX`，首次联网向激活接口 POST `{key, fingerprint}`，
//!   响应 `{payload: base64(JSON), signature: base64(ed25519)}`，用 `keys/public.key`
//!   的 Ed25519 公钥验签后缓存到 `app_data_dir/activation.json`，之后完全离线可用。
//! - `fingerprint` 仅由 OS/架构/主机名等环境变量经 SHA256 得到，**不可逆、不含任何文件内容**。
//! - `ensure_export_allowed()` 必须在每个导出命令开头调用；过期返回 E2005，
//!   且**绝不删除或改写用户文件**（本模块只读写自己的 trial/activation JSON）。
//! - 除"首次激活"外无任何网络请求；无遥测。

use crate::commands::{LicenseState, MachineInfo};
use crate::error::{AppError, AppResult};
use base64::Engine;
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::{AppHandle, Manager};

const TRIAL_DAYS_MS: i64 = 7 * 24 * 60 * 60 * 1000;
const DAY_MS: i64 = 24 * 60 * 60 * 1000;
const TRIAL_SALT: &[u8] = b"PayOnce PDF/trial/v1";
const TRIAL_FILE: &str = "trial.json";
/// 独立的「本机已启用过试用」标记。删掉 / 写坏 trial.json 也不能重新领 7 天。
const TRIAL_MARKER_FILE: &str = "trial.started";
const TRIAL_MARKER_CONTENT: &[u8] = b"PayOnce PDF trial enabled on this machine\n";
/// 服务端首次见到该设备的时间（checkin 返回），作为不可被卸载清除的试用起点下限。
const TRIAL_ANCHOR_FILE: &str = "trial.anchor.json";
/// 持久目录名：**故意不含 Tauri identifier**，NSIS/macOS 卸载器只清理自己的
/// `%APPDATA%/<identifier>` / `%LOCALAPPDATA%/<identifier>`，不会碰这里。
const DURABLE_DIR_NAME: &str = "PayOncePDF";
/// 服务端锚点合理性下限（2020-01-01 UTC）：早于产品存在的脏数据不采信。
const ANCHOR_MIN_MS: i64 = 1_577_836_800_000;
const ACTIVATION_FILE: &str = "activation.json";
/// 编译期内嵌的 Ed25519 公钥（base64 编码的原始 32 字节）。
/// 随二进制分发，删掉外部公钥文件也不会让授权退回「信任本地标记」的兜底路径。
const EMBEDDED_PUBLIC_KEY_B64: &str = include_str!("../keys/public.key");
const ACTIVATE_URL_ENV: &str = "PAYONCEPDF_ACTIVATE_URL";
const DEFAULT_ACTIVATE_URL: &str = "https://payoncepdf.com/api/activate";
const ACTIVATE_TIMEOUT: Duration = Duration::from_secs(12);

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct TrialFile {
    started_at: i64,
    digest: String,
}

/// 离线激活缓存。**不含任何自证字段**：是否有效一律由 Ed25519 签名判定。
/// 旧版缓存里的 `verified` 会被 serde 当作未知字段忽略。
#[derive(Serialize, Deserialize)]
struct ActivationFile {
    key: String,
    payload: String,
    signature: String,
    fingerprint: String,
    activated_at: i64,
}

/// 服务器响应：payload 是 base64(JSON)，signature 是 base64(ed25519 签名，签名对象为 payload 的原始字节)。
#[derive(Deserialize)]
struct ActivateResponse {
    payload: String,
    signature: String,
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn app_data_dir(app: &AppHandle) -> AppResult<PathBuf> {
    app.path()
        .app_data_dir()
        .map_err(|e| AppError::internal(format!("无法定位 app_data_dir：{}", e)))
}

/// 机器指纹：SHA256(OS | ARCH | 若干机器环境变量)。不可逆，且不含文件内容/文件名。
fn fingerprint() -> String {
    let mut material = String::new();
    material.push_str(std::env::consts::OS);
    material.push('|');
    material.push_str(std::env::consts::ARCH);
    for key in [
        "USERNAME",
        "USER",
        "COMPUTERNAME",
        "HOSTNAME",
        "PROCESSOR_IDENTIFIER",
        "PROCESSOR_ARCHITECTURE",
        "NUMBER_OF_PROCESSORS",
    ] {
        if let Ok(v) = std::env::var(key) {
            material.push('|');
            material.push_str(key);
            material.push('=');
            material.push_str(&v);
        }
    }
    let mut h = Sha256::new();
    h.update(material.as_bytes());
    hex::encode(h.finalize())
}

fn trial_digest(started_at: i64, fp: &str) -> String {
    let mut h = Sha256::new();
    h.update(TRIAL_SALT);
    h.update(started_at.to_string().as_bytes());
    h.update(b"|");
    h.update(fp.as_bytes());
    hex::encode(h.finalize())
}

fn key_hint(key: &str) -> String {
    let tail: String = key.chars().rev().take(4).collect::<String>().chars().rev().collect();
    format!("****{}", tail)
}

/// trial.json 的判定结果。抽成纯函数便于单测锁住「删文件不能续期」这条边界。
#[derive(Debug, PartialEq)]
enum TrialDecision {
    /// 真正首次启动（无记录、无启用标记）：允许创建 7 天试用。
    Fresh,
    Valid(TrialFile),
    /// 记录存在但摘要不匹配：保留内容，按过期处理，不改写文件。
    Tampered(TrialFile),
    /// 已启用过试用，但记录缺失 / 读取失败 / JSON 损坏：一律过期，绝不重建。
    Expired,
}

fn decide_trial(raw: Option<&str>, marker_existed: bool, fp: &str) -> TrialDecision {
    match raw {
        Some(text) => match serde_json::from_str::<TrialFile>(text) {
            Ok(t) if t.digest == trial_digest(t.started_at, fp) => TrialDecision::Valid(t),
            Ok(t) => TrialDecision::Tampered(t),
            Err(_) => TrialDecision::Expired,
        },
        None if marker_existed => TrialDecision::Expired,
        None => TrialDecision::Fresh,
    }
}

/// 三个位置的试用凭据合并结果。
#[derive(Debug, PartialEq)]
enum TrialResolution {
    Fresh,
    /// 全部有效记录里 **started_at 最早** 的那份（重装后新写的一份不能续期）。
    Valid(TrialFile),
    /// 有启用标记 / 篡改痕迹，但没有任何有效记录：按过期处理。
    Invalid(&'static str),
}

/// 卸载重装防续期的核心不变量（纯函数，单测直接锁）：
/// 主目录（app_data_dir，卸载器会删）、持久目录、服务端锚点三处任一有效即以
/// **最早** 时间为准；任何一处显示「已启用过 / 被篡改」且没有有效记录则不许重建。
fn resolve_trial(
    primary: TrialDecision,
    durable: TrialDecision,
    anchor: TrialDecision,
) -> TrialResolution {
    let mut earliest: Option<TrialFile> = None;
    let mut invalid: Option<&'static str> = None;
    for d in [primary, durable, anchor] {
        match d {
            TrialDecision::Valid(t) => {
                let earlier = earliest
                    .as_ref()
                    .map(|e| t.started_at < e.started_at)
                    .unwrap_or(true);
                if earlier {
                    earliest = Some(t);
                }
            }
            TrialDecision::Tampered(_) => {
                invalid = invalid.or(Some("试用记录摘要不匹配（疑似被篡改）"));
            }
            TrialDecision::Expired => {
                invalid = invalid.or(Some("本机已有试用启用标记但记录缺失"));
            }
            TrialDecision::Fresh => {}
        }
    }
    match earliest {
        Some(t) => TrialResolution::Valid(t),
        None => match invalid {
            Some(reason) => TrialResolution::Invalid(reason),
            None => TrialResolution::Fresh,
        },
    }
}

/// 与 Tauri identifier 无关的持久目录。卸载 / 覆盖安装 / 版本升级都不会清理它。
/// Windows：`%LOCALAPPDATA%\PayOncePDF`；macOS：`~/Library/Application Support/PayOncePDF`；
/// Linux：`$XDG_DATA_HOME/payoncepdf`（或 `~/.local/share/payoncepdf`）。
fn durable_dir() -> Option<PathBuf> {
    if cfg!(target_os = "windows") {
        let base = std::env::var_os("LOCALAPPDATA").map(PathBuf::from).or_else(|| {
            std::env::var_os("USERPROFILE")
                .map(|h| PathBuf::from(h).join("AppData").join("Local"))
        })?;
        Some(base.join(DURABLE_DIR_NAME))
    } else if cfg!(target_os = "macos") {
        let home = std::env::var_os("HOME").map(PathBuf::from)?;
        Some(home.join("Library").join("Application Support").join(DURABLE_DIR_NAME))
    } else {
        let base = std::env::var_os("XDG_DATA_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                std::env::var_os("HOME")
                    .map(PathBuf::from)
                    .unwrap_or_else(std::env::temp_dir)
                    .join(".local")
                    .join("share")
            });
        Some(base.join("payoncepdf"))
    }
}

fn write_trial_file(path: &Path, trial: &TrialFile) {
    let Some(parent) = path.parent() else { return; };
    if std::fs::create_dir_all(parent).is_err() {
        return;
    }
    let Ok(json) = serde_json::to_string_pretty(trial) else { return; };
    let tmp = path.with_extension("json.tmp");
    if std::fs::write(&tmp, json).is_ok() {
        let _ = std::fs::rename(&tmp, path);
    }
}

fn write_marker(dir: &Path) {
    if std::fs::create_dir_all(dir).is_err() {
        return;
    }
    let m = dir.join(TRIAL_MARKER_FILE);
    if !m.is_file() {
        let _ = std::fs::write(m, TRIAL_MARKER_CONTENT);
    }
}

fn read_source(dir: &Path, file: &str, fp: &str) -> TrialDecision {
    let raw = std::fs::read_to_string(dir.join(file)).ok();
    decide_trial(raw.as_deref(), dir.join(TRIAL_MARKER_FILE).is_file(), fp)
}

/// 读取试用状态；跨三处凭据取最早时间。**绝不删除或改写用户文件**：
/// 已有 trial.json 一律不覆盖，只在目录缺失时幂等补写标记与副本。
fn load_or_create_trial(app: &AppHandle) -> AppResult<(TrialFile, bool)> {
    let dir = app_data_dir(app)?;
    std::fs::create_dir_all(&dir).map_err(AppError::from)?;
    let durable = durable_dir();
    let fp = fingerprint();

    let primary = read_source(&dir, TRIAL_FILE, &fp);
    let durable_decision = durable
        .as_deref()
        .map(|d| read_source(d, TRIAL_FILE, &fp))
        .unwrap_or(TrialDecision::Fresh);
    let anchor = durable
        .as_deref()
        .map(|d| read_source(d, TRIAL_ANCHOR_FILE, &fp))
        .unwrap_or(TrialDecision::Fresh);

    match resolve_trial(primary, durable_decision, anchor) {
        TrialResolution::Fresh => {
            let started_at = now_ms();
            let trial = TrialFile {
                started_at,
                digest: trial_digest(started_at, &fp),
            };
            write_trial_file(&dir.join(TRIAL_FILE), &trial);
            write_marker(&dir);
            if let Some(d) = &durable {
                write_trial_file(&d.join(TRIAL_FILE), &trial);
                write_marker(d);
            }
            Ok((trial, true))
        }
        TrialResolution::Valid(t) => {
            // 老用户升级（1.0.2 及以前只有主目录记录）时把凭据复制到持久目录；
            // 若主目录刚被卸载重建、持久目录仍留着旧记录，这里不覆盖任何已有文件，
            // 判定始终使用上面取到的最早时间。
            write_marker(&dir);
            if let Some(d) = &durable {
                if !d.join(TRIAL_FILE).is_file() && !d.join(TRIAL_MARKER_FILE).is_file() {
                    write_trial_file(&d.join(TRIAL_FILE), &t);
                }
                write_marker(d);
            }
            Ok((t, true))
        }
        TrialResolution::Invalid(reason) => {
            crate::logging::record_hint("trial", "E2005", reason);
            write_marker(&dir);
            if let Some(d) = &durable {
                write_marker(d);
            }
            Ok((
                TrialFile {
                    started_at: 0,
                    digest: String::new(),
                },
                false,
            ))
        }
    }
}

/// 服务端锚点时间是否可信：不早于 2020、不晚于本机时间 +1 天（容忍时钟漂移）。
fn anchor_is_plausible(ms: i64, now: i64) -> bool {
    ms >= ANCHOR_MIN_MS && ms <= now.saturating_add(DAY_MS)
}

/// 设备报到返回 `firstSeenAt` 时调用：把服务端首次见到该设备的时间写入持久目录。
/// 本地目录被删 / 系统时间被改也无法重置，因为下次联网会再次压住起点。
/// 返回是否写入成功；数值不合法一律拒绝，绝不把未来时间当成试用起点。
pub fn sync_trial_anchor(server_first_seen_ms: i64) -> bool {
    if !anchor_is_plausible(server_first_seen_ms, now_ms()) {
        return false;
    }
    let Some(dir) = durable_dir() else { return false; };
    let fp = fingerprint();
    let path = dir.join(TRIAL_ANCHOR_FILE);
    let trial = TrialFile {
        started_at: server_first_seen_ms,
        digest: trial_digest(server_first_seen_ms, &fp),
    };
    let existing = decide_trial(
        std::fs::read_to_string(&path).ok().as_deref(),
        false,
        &fp,
    );
    let should_write = match existing {
        TrialDecision::Valid(t) => server_first_seen_ms < t.started_at,
        _ => true,
    };
    if should_write {
        write_trial_file(&path, &trial);
    }
    write_marker(&dir);
    true
}

fn load_activation(app: &AppHandle) -> Option<ActivationFile> {
    let path = app_data_dir(app).ok()?.join(ACTIVATION_FILE);
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str::<ActivationFile>(&text).ok()
}

/// F21 自检用：模拟「卸载器删掉 app_data_dir」后，持久目录是否仍能证明
/// 本机已启用过试用。不写任何文件，只读持久目录。
pub fn durable_trial_diagnostic() -> (bool, String) {
    let Some(dir) = durable_dir() else {
        return (false, "无法定位持久凭据目录".to_string());
    };
    let fp = fingerprint();
    let stored = read_source(&dir, TRIAL_FILE, &fp);
    let anchor = read_source(&dir, TRIAL_ANCHOR_FILE, &fp);
    match resolve_trial(TrialDecision::Fresh, stored, anchor) {
        TrialResolution::Valid(t) => (
            true,
            format!("持久凭据有效 · 起点={} · 卸载重装仍按此时间判定", t.started_at),
        ),
        TrialResolution::Invalid(reason) => (
            true,
            format!("持久启用标记有效 · 卸载重装按过期处理（{}）", reason),
        ),
        TrialResolution::Fresh => (
            false,
            format!("持久目录 {} 没有试用凭据（首次启动会写入）", dir.display()),
        ),
    }
}

/// 本机机器指纹（自检报告里输出，便于用户与运维后台核对同一台设备）。
pub fn machine_fingerprint() -> String {
    fingerprint()
}

/// 设备机器信息（机器码上报用，CONTRACT §3 `get_machine_info`）：
/// SHA-256 机器指纹 + 本机已保存的激活码（未激活为 None）。
/// 只读本地文件，不发网络请求；上报由前端在启动时按 24h 节流静默完成。
pub fn machine_info(app: &AppHandle) -> MachineInfo {
    MachineInfo {
        fingerprint: fingerprint(),
        code: load_activation(app).map(|a| a.key),
    }
}

/// 公钥候选路径。公钥是随包资源 `keys/public.key`（base64 的原始 32 字节）。
/// 优先 resource_dir 下若干常见布局；开发态回退到 `CARGO_MANIFEST_DIR/keys/public.key`。
fn candidate_key_paths(app: &AppHandle) -> Vec<PathBuf> {
    let mut v = Vec::new();
    if let Ok(rd) = app.path().resource_dir() {
        v.push(rd.join("keys").join("public.key"));
        v.push(rd.join("public.key"));
        v.push(rd.join("resources").join("keys").join("public.key"));
    }
    if let Ok(md) = std::env::var("CARGO_MANIFEST_DIR") {
        v.push(PathBuf::from(md).join("keys").join("public.key"));
    }
    v
}

fn decode_public_key(text: &str) -> AppResult<[u8; 32]> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(text.trim())
        .map_err(|e| AppError::internal(format!("Ed25519 公钥不是合法 base64：{}", e)))?;
    bytes
        .as_slice()
        .try_into()
        .map_err(|_| AppError::internal("Ed25519 公钥必须是原始 32 字节"))
}

/// 外部文件优先（便于运维轮换）；缺失 / 损坏时回退到编译期内嵌公钥。
/// 因此发行包永远有可用信任根：删掉 keys/public.key 不会改变验签行为。
fn read_public_key(app: &AppHandle) -> AppResult<[u8; 32]> {
    for p in candidate_key_paths(app) {
        if !p.is_file() {
            continue;
        }
        if let Ok(text) = std::fs::read_to_string(&p) {
            if let Ok(key) = decode_public_key(&text) {
                return Ok(key);
            }
        }
    }
    decode_public_key(EMBEDDED_PUBLIC_KEY_B64)
}

/// 供 F21 自检 / CI 断言复用：返回 (是否可用, 来源说明)。
pub fn public_key_diagnostic(app: &AppHandle) -> (bool, String) {
    for p in candidate_key_paths(app) {
        if p.is_file() {
            if let Ok(text) = std::fs::read_to_string(&p) {
                if decode_public_key(&text).is_ok() {
                    return (true, format!("external: {}", p.display()));
                }
            }
        }
    }
    match decode_public_key(EMBEDDED_PUBLIC_KEY_B64) {
        Ok(_) => (true, "embedded in binary".to_string()),
        Err(e) => (false, format!("内嵌公钥无效：{}", e)),
    }
}

/// 用公钥验签一组 (payload 原始字节, signature)。
fn verify_signature(app: &AppHandle, payload: &[u8], signature_b64: &str) -> AppResult<()> {
    let pk = read_public_key(app)?;
    let verifying_key = VerifyingKey::from_bytes(&pk)
        .map_err(|e| AppError::internal(format!("公钥无效：{}", e)))?;
    let sig_bytes = base64::engine::general_purpose::STANDARD
        .decode(signature_b64.trim())
        .map_err(|e| AppError::internal(format!("激活签名不是合法 base64：{}", e)))?;
    let signature = Signature::try_from(sig_bytes.as_slice())
        .map_err(|e| AppError::internal(format!("激活签名长度/格式错误：{}", e)))?;
    verifying_key
        .verify(payload, &signature)
        .map_err(|_| AppError::internal("激活令牌验签失败"))?;
    Ok(())
}

/// 激活令牌的必填契约：payload 必须绑定具体 license key、本机指纹与签发时间。
/// 缺任一字段或不一致 → 拒绝（不再接受「字段存在才校验」的宽松行为）。
fn payload_matches(payload: &[u8], key: &str, fp: &str) -> bool {
    let v: serde_json::Value = match serde_json::from_slice(payload) {
        Ok(v) => v,
        Err(_) => return false,
    };
    let k = match v.get("key").and_then(|x| x.as_str()) {
        Some(k) => k,
        None => return false,
    };
    let pf = match v.get("fingerprint").and_then(|x| x.as_str()) {
        Some(p) => p,
        None => return false,
    };
    let issued = match v.get("issuedAt").and_then(|x| x.as_str()) {
        Some(i) => i,
        None => return false,
    };
    // issuedAt 只校验存在与非空，不按本机时钟判定（避免时钟漂移误锁已付费用户）。
    if k != key || pf != fp || issued.is_empty() {
        return false;
    }
    // expiresAt 为 null 表示买断永久；若给出时间且已过期则拒绝。
    if let Some(exp) = v.get("expiresAt") {
        if !exp.is_null() {
            let s = match exp.as_str() {
                Some(s) => s,
                None => return false,
            };
            match chrono::DateTime::parse_from_rfc3339(s) {
                Ok(dt) if dt.timestamp_millis() < now_ms() => return false,
                Ok(_) => {}
                Err(_) => return false,
            }
        }
    }
    true
}

/// 校验缓存的激活是否仍然有效（离线可判定，不发网络请求）。
fn activation_is_valid(app: &AppHandle, act: &ActivationFile) -> bool {
    // 1) 必须绑定当前机器。
    if act.fingerprint != fingerprint() {
        return false;
    }
    // 2) 解码 payload 原始字节（签名对象）。
    let payload_bytes = match base64::engine::general_purpose::STANDARD.decode(&act.payload) {
        Ok(b) => b,
        Err(_) => return false,
    };
    // 3) payload 必须完整绑定 key / 指纹 / 签发时间。
    if !payload_matches(&payload_bytes, &act.key, &act.fingerprint) {
        return false;
    }
    // 4) 只认签名。公钥不可用一律拒绝，绝不使用缓存里的「已验签」自证字段。
    verify_signature(app, &payload_bytes, &act.signature).is_ok()
}

/// 渠道版本（#167 mac 双渠道，见 docs/mac-port-plan.md）：
/// - `"direct"`：Gumroad / 官网直发（.dmg），license key 激活，试用门控照旧；
/// - `"store"`：Mac App Store，商店付费购买即授权，无 license key、无试用门控。
///
/// 探测优先级：
/// 1. `.app/Contents/_MASReceipt/receipt` 存在 → store（MAS 安装的事实标志，最可靠）；
/// 2. 构建期 `PAYONCE_EDITION=store` 注入（MAS CI 构建，兜底）；
/// 3. 其余一律 direct（Windows 永远是 direct）。
pub fn app_edition() -> &'static str {
    if is_store_edition() {
        "store"
    } else {
        "direct"
    }
}

/// store 版判定。收据探测需要可执行文件在 `.app` 内（`Contents/MacOS/<bin>`
/// 上溯两级到 `Contents/` 再拼 `_MASReceipt/receipt`）；开发态 `target/debug/…`
/// 不在 .app 里，自然回退到环境变量或 direct。
pub fn is_store_edition() -> bool {
    if mas_receipt_present() {
        return true;
    }
    option_env!("PAYONCE_EDITION").map(|v| v == "store").unwrap_or(false)
}

/// `_MASReceipt/receipt` 存在性检查（按可执行文件路径上溯）。
/// 拆成纯路径函数便于单测：传入假定的 exe 路径，返回是否判定为 store。
pub(crate) fn store_receipt_for_exe(exe: &std::path::Path) -> bool {
    let Some(contents) = exe.parent().and_then(|p| p.parent()) else {
        return false;
    };
    contents.join("_MASReceipt").join("receipt").is_file()
}

fn mas_receipt_present() -> bool {
    if !cfg!(target_os = "macos") {
        return false;
    }
    std::env::current_exe()
        .map(|p| store_receipt_for_exe(&p))
        .unwrap_or(false)
}

/// 计算并返回当前授权状态。纯本地、不发网络请求，断网时仍可用。
///
/// store 版：商店购买即授权，直接 `active` + 可导出，不经 license key / 试用。
pub fn get_license_state(app: &AppHandle) -> AppResult<LicenseState> {
    if is_store_edition() {
        return Ok(LicenseState {
            status: "active".to_string(),
            trial_days_left: 0,
            activated_at: None,
            can_export: true,
            key_hint: None,
        });
    }
    let (trial, trial_ok) = load_or_create_trial(app)?;

    if let Some(act) = load_activation(app) {
        if activation_is_valid(app, &act) {
            return Ok(LicenseState {
                status: "active".to_string(),
                trial_days_left: trial_days_left(trial.started_at, trial_ok),
                activated_at: Some(act.activated_at),
                can_export: true,
                key_hint: Some(key_hint(&act.key)),
            });
        }
    }

    let days_left = trial_days_left(trial.started_at, trial_ok);
    let can_export = trial_ok && (now_ms() - trial.started_at) < TRIAL_DAYS_MS;
    let status = if can_export { "trial" } else { "expired" };
    Ok(LicenseState {
        status: status.to_string(),
        trial_days_left: days_left,
        activated_at: None,
        can_export,
        key_hint: None,
    })
}

fn trial_days_left(started_at: i64, trial_ok: bool) -> i64 {
    if !trial_ok {
        return 0;
    }
    let remaining = TRIAL_DAYS_MS.saturating_sub(now_ms() - started_at);
    if remaining <= 0 {
        0
    } else {
        (remaining + DAY_MS - 1) / DAY_MS
    }
}

/// 每个导出命令开头调用。试用到期 → E2005；**绝不删除或改写用户文件**。
pub fn ensure_export_allowed(app: &AppHandle) -> AppResult<()> {
    let state = get_license_state(app)?;
    if !state.can_export {
        crate::logging::record("export", "E2005");
        return Err(AppError::trial_expired(
            "试用已结束；文件仍在，激活后可导出",
        ));
    }
    crate::logging::record("export", "OK");
    Ok(())
}

/// 运维后台「签发 / 发码」交付的是订单号即卡密 `P` + 12 位大写 hex
/// （见 `ops.js` `showCodes`）。1.0.2 及以前客户端只收 `PAYONCE-XXXX-XXXX-XXXX`，
/// 客户拿订单号根本激活不了，也永远无法把设备绑定到订单 —— 这里统一两种形态。
fn is_order_shaped_key(key: &str) -> bool {
    if key.len() != 13 || !key.is_ascii() {
        return false;
    }
    let b = key.as_bytes();
    b[0] == b'P' && b[1..].iter().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
        && b[1..].iter().all(|c| !c.is_ascii_alphabetic() || (b'A'..=b'F').contains(c))
}

/// `PAYONCE-XXXX-XXXX-XXXX` 格式（X 为大写字母或数字）：
/// 前缀 8 字符 + 3 组 4 字符 + 2 个分隔符 = 22 字符。
fn is_payonce_key(key: &str) -> bool {
    if !key.is_ascii() || key.len() != 22 {
        return false;
    }
    let b = key.as_bytes();
    if &key[..8] != "PAYONCE-" || b[12] != b'-' || b[17] != b'-' {
        return false;
    }
    [&key[8..12], &key[13..17], &key[18..22]]
        .iter()
        .all(|g| g.bytes().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit()))
}

/// 只接受规范化的大写形态；`activate_license` 入口已统一 trim + uppercase，
/// 因此用户手输小写订单号 / 密钥同样能激活，但这里的格式契约不放宽。
fn validate_key_format(key: &str) -> bool {
    is_payonce_key(key) || is_order_shaped_key(key)
}

#[cfg(test)]
mod key_format_tests {
    use super::validate_key_format;

    #[test]
    fn new_prefix_is_accepted() {
        assert!(validate_key_format("PAYONCE-ABCD-EFGH-IJKL"));
        assert!(validate_key_format("PAYONCE-1234-5678-90AB"));
    }

    /// 迁移用例：改名前的旧前缀密钥必须被拒绝，且**不提供兼容**（产品尚未发布）。
    /// 旧前缀拆段构造，避免旧品牌标识重新进入源码；完整旧格式见 docs/RENAME-MIGRATION.md。
    #[test]
    fn legacy_prefix_is_rejected() {
        let legacy_key = ["ON", "CE-ABCD-EFGH-IJKL"].concat();
        assert!(!validate_key_format(&legacy_key));
    }

    /// 1.0.3：运维后台签发的「订单号即卡密」必须能在应用内激活并绑定设备。
    #[test]
    fn order_number_card_is_accepted() {
        assert!(validate_key_format("P0757BB39254F"));
        assert!(validate_key_format("P087EC3704579"));
        assert!(!validate_key_format("p087ec3704579")); // 未规范化形态由入口 uppercase 处理
        assert!(!validate_key_format("P0757BB39254Z")); // 非 hex 字母
        assert!(!validate_key_format("P0757BB39254")); // 少一位
    }

    #[test]
    fn malformed_keys_are_rejected() {
        assert!(!validate_key_format("PAYONCE-abcd-EFGH-IJKL"));
        assert!(!validate_key_format("PAYONCE-ABCD-EFGH"));
        assert!(!validate_key_format("PAYONCE/ABCD/EFGH/IJKL"));
        assert!(!validate_key_format("PAYONCE-中文-中文-中文"));
    }
}

/// 首次联网激活。POST 只发送 `{key, fingerprint}`，**绝不上传文件内容**。
pub fn activate_license(app: &AppHandle, key: &str) -> AppResult<LicenseState> {
    let key = key.trim().to_uppercase();
    if !validate_key_format(&key) {
        return Err(AppError::internal(
            "密钥格式不正确，应为 PAYONCE-XXXX-XXXX-XXXX",
        ));
    }

    // 公钥必须可用（随包资源或编译期内嵌），否则立即拒绝，不发无意义的网络请求。
    read_public_key(app)?;

    let fp = fingerprint();
    let url = std::env::var(ACTIVATE_URL_ENV)
        .unwrap_or_else(|_| DEFAULT_ACTIVATE_URL.to_string());

    let response = ureq::post(&url)
        .timeout(ACTIVATE_TIMEOUT)
        .set("Content-Type", "application/json")
        .send_json(serde_json::json!({ "key": key, "fingerprint": fp }))
        .map_err(|e| {
            crate::logging::record("activate", "E2004");
            AppError::internal(format!(
                "激活需要联网，请检查网络或 PAYONCEPDF_ACTIVATE_URL 后重试（{}）",
                e
            ))
        })?;

    let parsed: ActivateResponse = response.into_json().map_err(|e| {
        AppError::internal(format!("激活响应解析失败：{}", e))
    })?;

    // signature 签名对象是 payload 的 base64 解码后的原始字节。
    let payload_bytes = base64::engine::general_purpose::STANDARD
        .decode(parsed.payload.trim())
        .map_err(|e| AppError::internal(format!("激活 payload 不是合法 base64：{}", e)))?;
    verify_signature(app, &payload_bytes, &parsed.signature)?;
    // 验签通过后仍要强校验字段契约：防止服务端漏字段的令牌被缓存成「看起来已激活」。
    if !payload_matches(&payload_bytes, &key, &fp) {
        return Err(AppError::internal(
            "激活令牌字段不完整或与当前密钥 / 设备不匹配，请联系支持",
        ));
    }

    let act = ActivationFile {
        key: key.clone(),
        payload: parsed.payload,
        signature: parsed.signature,
        fingerprint: fp,
        activated_at: now_ms(),
    };
    let dir = app_data_dir(app)?;
    std::fs::create_dir_all(&dir).map_err(AppError::from)?;
    let json = serde_json::to_string_pretty(&act).map_err(AppError::from)?;
    // 缓存先写临时文件再原子替换，避免写一半损坏。
    let tmp = dir.join("activation.json.tmp");
    std::fs::write(&tmp, json).map_err(AppError::from)?;
    crate::state::atomic_commit(&tmp, &dir.join(ACTIVATION_FILE))?;

    crate::logging::record("activate", "OK");
    get_license_state(app)
}

#[cfg(test)]
mod trial_decision_tests {
    use super::{
        anchor_is_plausible, decide_trial, resolve_trial, trial_digest, TrialDecision,
        TrialFile, TrialResolution,
    };

    const FP: &str = "unit-test-fingerprint";
    const START: i64 = 1_700_000_000_000;

    fn valid_json() -> String {
        serde_json::to_string(&TrialFile {
            started_at: START,
            digest: trial_digest(START, FP),
        })
        .unwrap()
    }

    #[test]
    fn first_launch_without_marker_is_fresh() {
        assert_eq!(decide_trial(None, false, FP), TrialDecision::Fresh);
    }

    /// P1-2 回归锁：删掉 trial.json 不能重新领 7 天。
    #[test]
    fn deleted_trial_with_marker_is_expired_not_reset() {
        assert_eq!(decide_trial(None, true, FP), TrialDecision::Expired);
    }

    #[test]
    fn corrupted_json_is_expired_not_reset() {
        assert_eq!(
            decide_trial(Some("{not json"), true, FP),
            TrialDecision::Expired
        );
        assert_eq!(decide_trial(Some(""), false, FP), TrialDecision::Expired);
    }

    #[test]
    fn valid_trial_is_accepted() {
        match decide_trial(Some(&valid_json()), true, FP) {
            TrialDecision::Valid(t) => assert_eq!(t.started_at, START),
            other => panic!("expected Valid, got {:?}", other),
        }
    }

    /// 1.0.3 P0 回归锁：卸载器删掉 app_data_dir 里的 trial.json + marker 后，
    /// 持久目录仍留着旧记录 → 必须判「旧时间」，绝不能重新领 7 天。
    #[test]
    fn reinstall_after_uninstall_uses_durable_record() {
        let old = TrialFile {
            started_at: START,
            digest: trial_digest(START, FP),
        };
        let fresh_primary = decide_trial(None, false, FP);
        assert_eq!(fresh_primary, TrialDecision::Fresh);
        assert_eq!(
            resolve_trial(
                fresh_primary,
                TrialDecision::Valid(old.clone()),
                TrialDecision::Fresh,
            ),
            TrialResolution::Valid(old)
        );
    }

    /// 三处记录并存时取最早，重装后新写的那份不能延长试用。
    #[test]
    fn earliest_valid_record_wins() {
        let old = TrialFile {
            started_at: START,
            digest: trial_digest(START, FP),
        };
        let recent = TrialFile {
            started_at: START + 10 * 86_400_000,
            digest: trial_digest(START + 10 * 86_400_000, FP),
        };
        assert_eq!(
            resolve_trial(
                TrialDecision::Valid(recent.clone()),
                TrialDecision::Valid(old.clone()),
                TrialDecision::Valid(recent),
            ),
            TrialResolution::Valid(old)
        );
    }

    /// 服务端首见时间早于本地记录时，锚点压住起点。
    #[test]
    fn server_anchor_caps_trial_start() {
        let anchor = TrialFile {
            started_at: START - 3 * 86_400_000,
            digest: trial_digest(START - 3 * 86_400_000, FP),
        };
        let local = TrialFile {
            started_at: START,
            digest: trial_digest(START, FP),
        };
        assert_eq!(
            resolve_trial(
                TrialDecision::Valid(local),
                TrialDecision::Fresh,
                TrialDecision::Valid(anchor.clone()),
            ),
            TrialResolution::Valid(anchor)
        );
    }

    /// 只剩启用标记 / 篡改痕迹时不许重建试用。
    #[test]
    fn markers_or_tamper_without_valid_record_are_invalid() {
        assert_eq!(
            resolve_trial(
                TrialDecision::Expired,
                TrialDecision::Fresh,
                TrialDecision::Fresh,
            ),
            TrialResolution::Invalid("本机已有试用启用标记但记录缺失")
        );
        let mut t: TrialFile = serde_json::from_str(&valid_json()).unwrap();
        t.digest = "deadbeef".to_string();
        assert_eq!(
            resolve_trial(
                TrialDecision::Fresh,
                TrialDecision::Fresh,
                TrialDecision::Tampered(t),
            ),
            TrialResolution::Invalid("试用记录摘要不匹配（疑似被篡改）")
        );
    }

    /// 真正全新机器：三处都空才发试用。
    #[test]
    fn all_sources_empty_is_fresh() {
        assert_eq!(
            resolve_trial(
                TrialDecision::Fresh,
                TrialDecision::Fresh,
                TrialDecision::Fresh,
            ),
            TrialResolution::Fresh
        );
    }

    /// 未来时间 / 远古脏数据不能成为试用起点（否则会把试用永久延长）。
    #[test]
    fn anchor_plausibility_rejects_future_and_ancient() {
        let now = 1_796_000_000_000;
        assert!(anchor_is_plausible(now - 86_400_000, now));
        assert!(!anchor_is_plausible(now + 3 * 86_400_000, now));
        assert!(!anchor_is_plausible(1_500_000_000_000, now));
    }

    #[test]
    fn tampered_digest_and_other_machine_are_not_fresh() {
        let mut t: TrialFile = serde_json::from_str(&valid_json()).unwrap();
        t.digest = "deadbeef".to_string();
        let json = serde_json::to_string(&t).unwrap();
        assert!(matches!(
            decide_trial(Some(&json), true, FP),
            TrialDecision::Tampered(_)
        ));
        assert!(matches!(
            decide_trial(Some(&valid_json()), true, "other-machine"),
            TrialDecision::Tampered(_)
        ));
    }
}

#[cfg(test)]
mod payload_contract_tests {
    use super::payload_matches;

    const KEY: &str = "PAYONCE-ABCD-EFGH-IJKL";
    const FP: &str = "fp-123";

    fn full() -> serde_json::Value {
        serde_json::json!({
            "key": KEY,
            "fingerprint": FP,
            "issuedAt": "2026-11-24T00:00:00Z",
            "expiresAt": null,
            "nonce": "abc123"
        })
    }
    fn bytes(v: &serde_json::Value) -> Vec<u8> {
        serde_json::to_vec(v).unwrap()
    }

    #[test]
    fn accepts_full_payload() {
        assert!(payload_matches(&bytes(&full()), KEY, FP));
    }

    /// P1-3 回归锁：旧 mock 那种只有 keyHash 的 payload 必须被拒。
    #[test]
    fn rejects_legacy_payload_without_key() {
        let mut v = full();
        v.as_object_mut().unwrap().remove("key");
        assert!(!payload_matches(&bytes(&v), KEY, FP));
    }

    #[test]
    fn rejects_missing_fingerprint_or_issued_at() {
        let mut v = full();
        v.as_object_mut().unwrap().remove("fingerprint");
        assert!(!payload_matches(&bytes(&v), KEY, FP));
        let mut v = full();
        v.as_object_mut().unwrap().remove("issuedAt");
        assert!(!payload_matches(&bytes(&v), KEY, FP));
    }

    #[test]
    fn rejects_mismatched_key_and_fingerprint() {
        assert!(!payload_matches(&bytes(&full()), "PAYONCE-XXXX-XXXX-XXXX", FP));
        assert!(!payload_matches(&bytes(&full()), KEY, "other-fp"));
    }

    #[test]
    fn rejects_expired_and_malformed_payload() {
        let mut v = full();
        v["expiresAt"] = serde_json::json!("2020-01-01T00:00:00Z");
        assert!(!payload_matches(&bytes(&v), KEY, FP));
        assert!(!payload_matches(b"not json", KEY, FP));
    }
}

#[cfg(test)]
mod edition_tests {
    use super::*;

    #[test]
    fn store_receipt_upwalk_two_levels() {
        // exe = .../App.app/Contents/MacOS/bin → Contents/_MASReceipt/receipt
        let dir = std::env::temp_dir().join("payoncepdf-edition-test");
        let app = dir.join("PayOnce PDF.app").join("Contents");
        std::fs::create_dir_all(app.join("_MASReceipt")).unwrap();
        std::fs::create_dir_all(app.join("MacOS")).unwrap();
        std::fs::write(app.join("_MASReceipt").join("receipt"), b"fake").unwrap();
        assert!(store_receipt_for_exe(&app.join("MacOS").join("PayOnce PDF")));

        // 无收据 → 不是 store
        let app2 = dir.join("Plain.app").join("Contents");
        std::fs::create_dir_all(app2.join("MacOS")).unwrap();
        assert!(!store_receipt_for_exe(&app2.join("MacOS").join("bin")));

        // exe 上溯不足两级（如裸二进制）→ 不是 store
        assert!(!store_receipt_for_exe(std::path::Path::new("/usr/bin/x")));

        std::fs::remove_dir_all(&dir).ok();
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn windows_is_always_direct() {
        // Windows 上无论收据/环境变量如何（CI 不会注入 store），都只能是 direct。
        assert_eq!(app_edition(), "direct");
        assert!(!is_store_edition());
    }
}
