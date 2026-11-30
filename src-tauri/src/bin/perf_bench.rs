//! #163 性能实测基准（可复现）。
//!
//! 用与正式产品完全相同的引擎函数（非测试替身），在生成的标准夹具上
//! 实测各主用途耗时，输出 JSON 行 + 人类可读表格。
//!
//! 运行（release 才是真实数字，debug 慢 5-10 倍）：
//! ```text
//! cd src-tauri && cargo run --release --bin perf_bench
//! ```
//! 前置：pdfium.dll 在 `resources/` 或 `.sidecar-cache/pdfium/bin/`（真机包自带）。
//!
//! 口径：
//! - 夹具：lopdf 生成的 100 页文本 PDF（每页两行 Helvetica 24pt 文字），
//!   「打开/渲染/改字/导出/压缩」共用一份，杜绝夹具差异干扰；
//! - 每个场景：1 次预热 + 5 次计时，取中位数与全部值（受磁盘缓存影响大的
//!   场景如实多跑几次，不做人为剔除）；
//! - 全程本机内存/临时目录，不联网；输出文件写到系统临时目录，跑完即删。

use payoncepdf_lib::engine::extras::{export_text, replace_text, replace_text_at_rect};
use payoncepdf_lib::engine::pdf::{compress, images_to_pdf};
use payoncepdf_lib::engine::render::PdfDoc;
use payoncepdf_lib::engine::JobCtx;
use pdfium_render::prelude::*;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::time::{Duration, Instant};

struct Bench {
    name: &'static str,
    unit: &'static str,
    runs: Vec<f64>,
}

impl Bench {
    fn new(name: &'static str, unit: &'static str) -> Self {
        Self { name, unit, runs: Vec::new() }
    }
    fn record(&mut self, d: Duration) {
        self.runs.push(d.as_secs_f64() * 1000.0);
    }
}

fn median(v: &[f64]) -> f64 {
    let mut s = v.to_vec();
    s.sort_by(|a, b| a.partial_cmp(b).unwrap());
    s[s.len() / 2]
}

/// 与测试同口径：先找 resources/，再找 sidecar-cache。
fn bind_pdfium() -> Pdfium {
    let candidates = [
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources/pdfium.dll"),
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../.sidecar-cache/pdfium/bin/pdfium.dll"),
    ];
    let lib = candidates
        .iter()
        .find(|p| p.exists())
        .expect("找不到 pdfium.dll：请先运行 node scripts/provision-sidecars.mjs");
    let bindings = Pdfium::bind_to_library(lib)
        .expect("PDFium 动态库加载失败（依赖 DLL 需与 pdfium.dll 同目录）");
    Pdfium::new(bindings)
}

/// lopdf 生成 N 页文本夹具：每页 24pt Helvetica 两行文字（内容固定，便于复测）。
fn text_pdf_bytes(pages: u32) -> Vec<u8> {
    use lopdf::{dictionary, Dictionary, Object, Stream};
    let mut doc = lopdf::Document::with_version("1.5");
    let pages_id = doc.new_object_id();
    let font_id = doc.add_object(dictionary! {
        "Type" => "Font",
        "Subtype" => "Type1",
        "BaseFont" => "Helvetica",
        "Encoding" => "WinAnsiEncoding",
    });
    let mut kids = Vec::new();
    for i in 1..=pages {
        let content = format!(
            "BT /F1 24 Tf 72 700 Td (PayOnce PDF bench page {} of {}) Tj ET\n\
             BT /F1 18 Tf 72 660 Td (Local PDF toolbox, no subscription, no upload.) Tj ET\n",
            i, pages
        );
        let content_id = doc.add_object(Object::Stream(Stream::new(
            Dictionary::new(),
            content.into_bytes(),
        )));
        let mut res = Dictionary::new();
        res.set("Font", Object::Dictionary(dictionary! {"F1" => Object::Reference(font_id)}));
        let pid = doc.add_object(dictionary! {
            "Type" => "Page",
            "Parent" => Object::Reference(pages_id),
            "Contents" => Object::Reference(content_id),
            "Resources" => Object::Dictionary(res),
            "MediaBox" => Object::Array(vec![
                Object::Integer(0), Object::Integer(0),
                Object::Integer(612), Object::Integer(792),
            ]),
        });
        kids.push(Object::Reference(pid));
    }
    doc.objects.insert(
        pages_id,
        Object::Dictionary(dictionary! {
            "Type" => "Pages",
            "Count" => pages as i64,
            "Kids" => kids,
        }),
    );
    let catalog_id = doc.add_object(dictionary! {
        "Type" => "Catalog",
        "Pages" => Object::Reference(pages_id),
    });
    doc.trailer.set("Root", Object::Reference(catalog_id));
    let mut buf = Vec::new();
    doc.save_to(&mut std::io::Cursor::new(&mut buf)).unwrap();
    buf
}

/// 读单页字符框（与引擎测试同口径），给 F19 场景算一个精确矩形。
fn char_boxes(pdfium: &Pdfium, path: &Path) -> (Vec<char>, Vec<(f32, f32, f32, f32)>) {
    let doc = pdfium.load_pdf_from_file(path, None).unwrap();
    let page = doc.pages().get(0).unwrap();
    let t = page.text().unwrap();
    let mut chars = Vec::new();
    let mut boxes = Vec::new();
    for c in t.chars().iter() {
        let ch = c.unicode_char().unwrap_or('\u{FFFD}');
        if ch == '\r' || ch == '\n' { continue; }
        let b = c.tight_bounds().or_else(|_| c.loose_bounds()).unwrap_or_else(|_| PdfRect::zero());
        chars.push(ch);
        boxes.push((b.left().value, b.bottom().value, b.right().value, b.top().value));
    }
    (chars, boxes)
}

fn rect_for(hay: &[char], boxes: &[(f32, f32, f32, f32)], needle: &str) -> (f32, f32, f32, f32) {
    let nc: Vec<char> = needle.chars().collect();
    let (s, _) = hay.windows(nc.len()).enumerate()
        .find(|(_, w)| *w == &nc[..])
        .unwrap_or_else(|| panic!("夹具里找不到 {}", needle));
    let mut r = boxes[s];
    for i in s + 1..s + nc.len() {
        let b = boxes[i];
        r.0 = r.0.min(b.0); r.1 = r.1.min(b.1); r.2 = r.2.max(b.2); r.3 = r.3.max(b.3);
    }
    (r.0 - 1.0, r.1 - 1.0, r.2 + 1.0, r.3 + 1.0)
}

fn main() {
    let started = Instant::now();
    let dir = std::env::temp_dir().join(format!("payoncepdf_perf_{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let cancel = AtomicBool::new(false);
    let ctx = JobCtx { app: None, job_id: "perf", cancel: &cancel, emit: false };

    // ---- 夹具 ----
    let pdf100 = dir.join("text100.pdf");
    let pdf1 = dir.join("text1.pdf");
    std::fs::write(&pdf100, text_pdf_bytes(100)).unwrap();
    std::fs::write(&pdf1, text_pdf_bytes(1)).unwrap();

    let pdfium = bind_pdfium();
    let mut benches: Vec<Bench> = Vec::new();
    // 宏而不是闭包：闭包会把 benches 借走，场景循环里的 last_mut 就冲突了。
    macro_rules! start_bench {
        ($name:expr, $unit:expr) => {
            benches.push(Bench::new($name, $unit))
        };
    }
    macro_rules! record_bench {
        ($d:expr) => {
            benches.last_mut().unwrap().record($d)
        };
    }

    // ---- S1 打开 100 页（读页数即首屏必需路径）----
    start_bench!("open_100p", "ms");
    for i in 0..6 {
        let t = Instant::now();
        let n = payoncepdf_lib::engine::pdf::page_count(&pdf100, None).unwrap();
        let d = t.elapsed();
        assert_eq!(n, 100);
        // 第 1 次是预热（文件缓存/首次加载），不计入。
        if i > 0 { record_bench!(d); }
    }

    // ---- S2 渲染首屏（第 1 页 96DPI PNG，内存）----
    start_bench!("render_first_page_96dpi", "ms");
    for _ in 0..6 {
        let doc = PdfDoc::open(&pdfium, &pdf100, None).unwrap();
        let t = Instant::now();
        let (_, w, h) = doc.render_page_png(1, 96).unwrap();
        let d = t.elapsed();
        assert!(w > 0 && h > 0);
        record_bench!(d);
    }

    // ---- S3 翻完整本（100 页逐页 96DPI 渲染）----
    start_bench!("render_all_100p_96dpi", "ms");
    for _ in 0..3 {
        let doc = PdfDoc::open(&pdfium, &pdf100, None).unwrap();
        let t = Instant::now();
        for p in 1..=100u32 {
            doc.render_page_png(p, 96).unwrap();
        }
        record_bench!(t.elapsed());
    }

    // ---- S4 F10 全文替换（100 页全部 "bench" -> "BENCH-2026"）----
    start_bench!("f10_replace_all_100p", "ms");
    for i in 0..6 {
        let out = dir.join(format!("f10_out_{}.pdf", i));
        let t = Instant::now();
        let outcome = replace_text(
            &ctx, &pdfium, &pdf100, None, "bench", "BENCH-2026", true, false, None, &out,
        ).unwrap();
        let d = t.elapsed();
        assert!(outcome.replacements > 0, "替换必须真的生效");
        let _ = std::fs::remove_file(&out);
        record_bench!(d);
    }

    // ---- S5 F19 框选改字（单处，按坐标）----
    start_bench!("f19_rect_edit_single", "ms");
    {
        let (chars, boxes) = char_boxes(&pdfium, &pdf1);
        let rect = rect_for(&chars, &boxes, "bench");
        for i in 0..6 {
            let out = dir.join(format!("f19_out_{}.pdf", i));
            let t = Instant::now();
            let outcome = replace_text_at_rect(
                &ctx, &pdfium, &pdf1, None, 1, rect, "BENCH", Some("bench"), &out,
            ).unwrap();
            let d = t.elapsed();
            assert!(outcome.objects_modified > 0, "F19 必须生效");
            let _ = std::fs::remove_file(&out);
            record_bench!(d);
        }
    }

    // ---- S6 导出全文（100 页 -> txt）----
    start_bench!("export_text_100p_txt", "ms");
    for i in 0..6 {
        let out = dir.join(format!("export_{}.txt", i));
        let t = Instant::now();
        let (pages_n, chars_n) = export_text(&ctx, &pdfium, &pdf100, None, "txt", None, &out).unwrap();
        let d = t.elapsed();
        assert!(pages_n == 100 && chars_n > 1000);
        let _ = std::fs::remove_file(&out);
        record_bench!(d);
    }

    // ---- S7 压缩（100 页文本，medium 档）----
    start_bench!("compress_100p_medium", "ms");
    for i in 0..6 {
        let out = dir.join(format!("cmp_out_{}", i));
        let _ = std::fs::create_dir_all(&out);
        let t = Instant::now();
        let outcome = compress(&ctx, &pdf100, None, 200_000, "medium", &out).unwrap();
        let d = t.elapsed();
        assert!(outcome.actual_bytes > 0);
        let _ = std::fs::remove_dir_all(&out);
        record_bench!(d);
    }

    // ---- S8 图片转 PDF（10 页）----
    let pngs: Vec<PathBuf> = (1..=10)
        .map(|p| {
            let doc = PdfDoc::open(&pdfium, &pdf100, None).unwrap();
            let out = dir.join(format!("img_{}.png", p));
            doc.render_page(p, 96, &out, "png", 90).unwrap();
            out
        })
        .collect();
    start_bench!("images_to_pdf_10p", "ms");
    for i in 0..6 {
        let out = dir.join(format!("imgpdf_out_{}.pdf", i));
        let t = Instant::now();
        images_to_pdf(&ctx, &pngs, "custom", 0.0, &out).unwrap();
        let d = t.elapsed();
        assert!(out.exists());
        let _ = std::fs::remove_file(&out);
        record_bench!(d);
    }

    // ---- 输出 ----
    // JSON 行：机器可读，供 scripts/perf-bench.py 汇总进 docs/perf-benchmarks.md。
    for b in &benches {
        let runs = b.runs.clone();
        println!(
            "{{\"name\":\"{}\",\"unit\":\"{}\",\"median\":{:.1},\"runs\":[{}]}}",
            b.name,
            b.unit,
            median(&runs),
            runs.iter().map(|v| format!("{:.1}", v)).collect::<Vec<_>>().join(", ")
        );
    }
    eprintln!("\n==== PayOnce PDF 性能基准（release 引擎，夹具=100页文本PDF）====");
    eprintln!("{:<28}{:>10}   {}", "场景", "中位数", "各次");
    for b in &benches {
        eprintln!(
            "{:<28}{:>8.1}ms   [{}]",
            b.name,
            median(&b.runs),
            b.runs.iter().map(|v| format!("{:.0}", v)).collect::<Vec<_>>().join(", ")
        );
    }
    eprintln!("\n总耗时（含夹具生成）：{:.1}s", started.elapsed().as_secs_f64());
    eprintln!("工作目录：{}", dir.display());

    // 留下夹具路径供人工复核，输出文件已删；夹具目录留给下一次运行覆盖。
    let _ = std::fs::remove_dir_all(&dir);
}
