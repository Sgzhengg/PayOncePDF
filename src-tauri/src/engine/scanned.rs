//! F10 扫描件改字：OCR 识别 + 图像区域覆盖重写（产品深度优化 C）。
//!
//! 扫描页没有文字层，F10/F19 的就地改字都会明确拒绝。本模块补上这条链路：
//!
//! 1. 识别：页渲染 300DPI → 框选区域裁剪 → tesseract TSV（词级框）→
//!    词框映射回 PDF pt 坐标，供前端预填「原文」显示；
//! 2. 改写：采样区域边缘像素得背景色 → 背景色矩形覆盖原文字 →
//!    新文字对象（CJK 用系统字体，绝不写乱码）落在区域基线上，
//!    实测宽度超区域宽度时自动缩字号撑住（与 F19 行内微调同一套逻辑）；
//! 3. 校验：写后读回，替换文字必须真的进了文本层（覆盖后该页即有文字层）。
//!
//! 全程本地：不出本机、不上传、原文件不改动。

use crate::engine::extras::pdf_error;
use crate::engine::{extras, sidecar, JobCtx};
use crate::error::{AppError, AppResult};
use image::DynamicImage;
use pdfium_render::prelude::*;
use serde::Serialize;
use std::path::Path;
use std::process::Command;

/// OCR 识别出的词框（PDF pt、页面左下原点，与 F18/F19 坐标口径一致）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RegionWord {
    pub text: String,
    pub left: f32,
    pub top: f32,
    pub right: f32,
    pub bottom: f32,
}

/// 区域识别结果：`text` 按 tesseract 的行结构拼接（行内空格、行间换行），
/// 供前端在编辑气泡里展示「识别到的原文」。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RegionOcr {
    pub page: u32,
    pub text: String,
    pub words: Vec<RegionWord>,
}

#[derive(Debug)]
pub struct PatchOutcome {
    pub page: u32,
    /// 覆盖矩形的背景色（#RRGGBB，采样自区域边缘）。
    pub background: String,
    /// 新文字最终墨迹宽度（pt），前端可展示。
    pub text_width: f32,
    /// 触发了缩字号（区域宽度不够）时为实际比例，否则 1.0。
    pub fit_scale: f32,
}

/// 渲染指定页为内存位图（300DPI），返回 (图像, 缩放系数 px/pt)。
fn render_page_image(
    pdfium: &Pdfium,
    path: &Path,
    password: Option<&str>,
    page_1based: u32,
) -> AppResult<(DynamicImage, f32, (f32, f32))> {
    const DPI: f32 = 300.0;
    let doc = pdfium.load_pdf_from_file(path, password).map_err(pdf_error)?;
    let total = doc.pages().len() as u32;
    if total == 0 {
        return Err(AppError::parse("文档没有页面"));
    }
    let page = doc
        .pages()
        .get((page_1based.min(total) - 1) as PdfPageIndex)
        .map_err(pdf_error)?;
    let scale = DPI / 72.0;
    let w_px = (page.width().value * scale).round().max(1.0) as Pixels;
    let h_px = (page.height().value * scale).round().max(1.0) as Pixels;
    let page_size = (page.width().value, page.height().value);
    let bitmap = page
        .render(w_px, h_px, None)
        .map_err(|e| AppError::internal(format!("渲染第 {} 页失败：{}", page_1based, e)))?;
    let img: DynamicImage = bitmap
        .as_image()
        .map_err(|e| AppError::internal(format!("位图转换失败：{}", e)))?;
    Ok((img, scale, page_size))
}

/// PDF pt 矩形 → 像素裁剪框（图像坐标、左上原点），已夹到图像范围内。
fn region_to_pixels(
    rect: (f32, f32, f32, f32),
    scale: f32,
    page_h: f32,
    img_w: u32,
    img_h: u32,
) -> (u32, u32, u32, u32) {
    let (l, b, r, t) = rect;
    let x0 = (l.min(r) * scale).floor().max(0.0) as u32;
    let x1 = ((l.max(r) * scale).ceil() as u32).min(img_w);
    let y_top = ((page_h - t.max(b)) * scale).floor().max(0.0) as u32;
    let y_bot = ((page_h - b.min(t)) * scale).ceil() as u32;
    let y1 = y_bot.min(img_h);
    let y0 = y_top.min(y1.saturating_sub(1));
    (x0, y0, x1.max(x0 + 1), y1.max(y0 + 1))
}

/// 从裁剪图边缘采样背景色（取边缘像素各通道中位数），返回 (r, g, b)。
/// 扫描件背景不均匀时中位数比均值稳；极端情况下退化为白色。
fn sample_background(img: &DynamicImage) -> (u8, u8, u8) {
    let rgb = img.to_rgb8();
    let (w, h) = (rgb.width() as i64, rgb.height() as i64);
    if w <= 0 || h <= 0 {
        return (255, 255, 255);
    }
    let mut rs = Vec::new();
    let mut gs = Vec::new();
    let mut bs = Vec::new();
    let band = 2i64;
    for y in 0..h {
        for x in 0..w {
            let edge = x < band || x >= w - band || y < band || y >= h - band;
            if edge {
                let p = rgb.get_pixel(x as u32, y as u32);
                rs.push(p[0] as u32);
                gs.push(p[1] as u32);
                bs.push(p[2] as u32);
            }
        }
    }
    if rs.is_empty() {
        return (255, 255, 255);
    }
    let med = |mut v: Vec<u32>| -> u8 {
        v.sort_unstable();
        v[v.len() / 2] as u8
    };
    (med(rs), med(gs), med(bs))
}

/// 运行 tesseract 并解析词级 TSV。
fn tesseract_region(
    app: &tauri::AppHandle,
    langs: &[String],
    img: &Path,
    tmp_dir: &Path,
) -> AppResult<Vec<(String, i64, i64, i64, i64)>> {
    let tessdata = sidecar::tessdata_dir(app)?;
    let tesseract = sidecar::tesseract_path(app)?;
    let langsjoined = langs.join("+");
    let outbase = tmp_dir.join("scan_region");
    let tessdata_arg = crate::engine::ocr::tessdata_arg_for_external(&tessdata);
    let mut cmd = Command::new(&tesseract);
    cmd.arg(img)
        .arg(&outbase)
        .arg("--tessdata-dir")
        .arg(&tessdata_arg)
        .arg("-l")
        .arg(&langsjoined)
        .arg("tsv");
    sidecar::apply_child_env(app, &mut cmd);
    let output = cmd
        .output()
        .map_err(|e| AppError::internal(format!("无法启动 tesseract：{}", e)))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).to_string();
        if stderr.to_ascii_lowercase().contains("traineddata")
            || stderr.to_ascii_lowercase().contains("language")
        {
            return Err(AppError::ocr_lang(format!("OCR 语言包缺失或不可用：{}", stderr.trim())));
        }
        return Err(AppError::internal(format!(
            "tesseract 执行失败：{}",
            stderr.trim()
        )));
    }
    let tsv = outbase.with_extension("tsv");
    if !tsv.exists() {
        return Err(AppError::internal("tesseract 未生成 TSV 输出"));
    }
    let content = std::fs::read_to_string(&tsv).map_err(AppError::from)?;
    let _ = std::fs::remove_file(&tsv);
    Ok(parse_tsv_words(&content))
}

/// 解析 tesseract TSV 的词级行（level=5）：(text, left, top, width, height)。
/// 纯函数，便于无头单测。
fn parse_tsv_words(content: &str) -> Vec<(String, i64, i64, i64, i64)> {
    let mut words = Vec::new();
    for (i, line) in content.lines().enumerate() {
        if i == 0 {
            continue; // 表头
        }
        let cols: Vec<&str> = line.split('\t').collect();
        if cols.len() < 12 {
            continue;
        }
        if cols[0] != "5" {
            continue; // 只要词级
        }
        let text = cols[11].trim().to_string();
        if text.is_empty() {
            continue;
        }
        let ok = |v: &str| v.parse::<i64>().unwrap_or(0);
        words.push((text, ok(cols[6]), ok(cols[7]), ok(cols[8]), ok(cols[9])));
    }
    words
}

/// 识别框选区域的文字（供前端预填）。
/// 坐标口径：`rect` 为 PDF pt（页面左下原点），与 F18/F19 一致。
pub fn ocr_region(
    app: &tauri::AppHandle,
    pdfium: &Pdfium,
    pdf: &Path,
    password: Option<&str>,
    page_1based: u32,
    rect: (f32, f32, f32, f32),
    tmp_dir: &Path,
    languages: &[String],
) -> AppResult<RegionOcr> {
    let langs: Vec<String> = if languages.is_empty() {
        vec!["eng".to_string()]
    } else {
        languages.to_vec()
    };
    for l in &langs {
        sidecar::check_language(app, l)?;
    }
    let (img, scale, page_size) = render_page_image(pdfium, pdf, password, page_1based)?;
    let (x0, y0, x1, y1) = region_to_pixels(rect, scale, page_size.1, img.width(), img.height());
    if x1.saturating_sub(x0) < 8 || y1.saturating_sub(y0) < 8 {
        return Err(AppError::parse("框选区域太小，无法识别；请拖大一点"));
    }
    let crop = img.crop_imm(x0, y0, x1 - x0, y1 - y0);
    let png = tmp_dir.join("scan_region.png");
    crop.save_with_format(&png, image::ImageFormat::Png)
        .map_err(|e| AppError::internal(format!("区域图写入失败：{}", e)))?;
    let words = tesseract_region(app, &langs, &png, tmp_dir)?;
    let _ = std::fs::remove_file(&png);
    // 词框：区域像素坐标（左上原点）→ 页面 pt 坐标（左下原点）
    let mapped: Vec<RegionWord> = words
        .iter()
        .map(|(text, l, t, w, h)| {
            let px = |v: i64| v as f32 / scale;
            RegionWord {
                text: text.clone(),
                left: (x0 as f32 + px(*l)),
                right: (x0 as f32 + px(*l + *w)),
                top: page_size.1 - (y0 as f32 + px(*t)),
                bottom: page_size.1 - (y0 as f32 + px(*t + *h)),
            }
        })
        .collect();
    // 行结构拼接：tesseract TSV 已按行输出（同一段落的词按行分组出现），
    // 直接按出现顺序拼，行变化以词的垂直位置突变判断。
    let mut text = String::new();
    let mut prev_top: Option<i64> = None;
    for (i, (w, _, t, _, _)) in words.iter().enumerate() {
        let newline = match prev_top {
            Some(p) => (t - p).abs() > 8,
            None => false,
        };
        if i > 0 {
            text.push_str(if newline { "\n" } else { " " });
        }
        text.push_str(w);
        prev_top = Some(*t);
    }
    Ok(RegionOcr {
        page: page_1based,
        text,
        words: mapped,
    })
}

/// 用背景色矩形覆盖框选区域，并把新文字写上去（扫描件改字主流程）。
/// 新文字用系统 CJK 字体（中文）或 Helvetica（纯 ASCII）；实测宽度超出
/// 区域宽度时自动缩字号撑住，与 F19 行内微调同一套策略，绝不拉伸。
pub fn patch_region(
    ctx: &JobCtx<'_>,
    pdfium: &Pdfium,
    pdf: &Path,
    password: Option<&str>,
    page_1based: u32,
    rect: (f32, f32, f32, f32),
    replace: &str,
    out_tmp: &Path,
) -> AppResult<PatchOutcome> {
    if replace.trim().is_empty() {
        return Err(AppError::parse("替换内容不能为空；如需删除文字请缩小框选范围"));
    }
    let mut doc = pdfium.load_pdf_from_file(pdf, password).map_err(pdf_error)?;
    let total = doc.pages().len() as u32;
    if total == 0 {
        return Err(AppError::parse("文档没有页面"));
    }
    let page_no = page_1based.clamp(1, total);
    ctx.tick(1, 3, format!("第 {} 页渲染采样", page_no))?;

    // 1) 渲染 + 采样背景色（边缘中位数）
    let (img, _scale, page_size) = render_page_image(pdfium, pdf, password, page_no)?;
    let (x0, y0, x1, y1) = region_to_pixels(rect, _scale, page_size.1, img.width(), img.height());
    if x1.saturating_sub(x0) < 8 || y1.saturating_sub(y0) < 8 {
        return Err(AppError::parse("框选区域太小，无法覆盖；请拖大一点"));
    }
    let crop = img.crop_imm(x0, y0, x1 - x0, y1 - y0);
    let (r, g, b) = sample_background(&crop);
    let hex = format!("#{:02X}{:02X}{:02X}", r, g, b);
    let fill = PdfColor::from_hex(&hex)
        .map_err(|e| AppError::internal(format!("背景色解析失败：{}", e)))?;

    let mut page = doc
        .pages()
        .get((page_no - 1) as PdfPageIndex)
        .map_err(pdf_error)?;
    let rect_norm = (
        rect.0.min(rect.2),
        rect.1.min(rect.3),
        rect.0.max(rect.2),
        rect.1.max(rect.3),
    );
    let (l, b, r_pt, t) = rect_norm;
    if t - b < 4.0 || r_pt - l < 4.0 {
        return Err(AppError::parse("框选区域太小（不足 4pt），无法写入文字"));
    }

    ctx.tick(2, 3, "覆盖并写入新文字".to_string())?;
    // 2) 背景色矩形覆盖（四周外扩 1pt 压住残留墨迹），后写文字（对象顺序即叠放顺序）
    let pad = 1.0;
    let cover = page
        .objects_mut()
        .create_path_object_rect(
            PdfRect::new(
                PdfPoints::new(b - pad),
                PdfPoints::new(l - pad),
                PdfPoints::new(t + pad),
                PdfPoints::new(r_pt + pad),
            ),
            None,
            None,
            Some(fill),
        )
        .map_err(pdf_error)?;
    drop(cover);

    // 3) 新文字对象：CJK 用系统字体（绝不写乱码），纯 ASCII 用 Helvetica
    let needs_cjk = replace.chars().any(|c| !c.is_ascii());
    let font_token = if needs_cjk {
        crate::engine::more::system_cjk_font().map_err(|e| {
            AppError::internal(format!("系统无可用中文字体，无法在扫描件上写中文：{}", e))
        })?;
        crate::engine::more::cjk_font_token(&mut doc)?
    } else {
        doc.fonts_mut().helvetica().token()
    };
    // 初始字号 ≈ 区域高度（含升部/降部余量），宽度撑不下再缩
    let size0 = (t - b) * 0.92;
    let mut text_obj = PdfPageTextObject::new(&doc, replace, font_token, PdfPoints::new(size0))
        .map_err(pdf_error)?;
    // 基线：区域底边上方留 ~22% 高度给降部
    let baseline = b + (t - b) * 0.22;
    text_obj
        .translate(PdfPoints::new(l), PdfPoints::new(baseline))
        .map_err(pdf_error)?;
    let mut obj = PdfPageObject::Text(text_obj);
    obj.set_fill_color(
        PdfColor::from_hex("#000000")
            .map_err(|e| AppError::internal(format!("文字色解析失败：{}", e)))?,
    )
    .ok();
    page.objects_mut().add_object(obj).map_err(pdf_error)?;
    page.regenerate_content().map_err(pdf_error)?;

    // 宽度适配：实测墨迹宽度超出区域宽度就缩字号（同 F19 行内微调下限）
    let last = page.objects().len() - 1;
    let mut fit_scale = 1.0f32;
    let text_width = {
        let o = page.objects().get(last).map_err(pdf_error)?;
        extras::ink_width(&o).unwrap_or(0.0)
    };
    {
        let avail = (r_pt - l) * 0.96;
        if text_width > avail && text_width > 0.0 {
            fit_scale = (avail / text_width).clamp(0.35, 1.0);
            let mut o = page.objects().get(last).map_err(pdf_error)?;
            if let Some(t) = o.as_text_object_mut() {
                let _ = t.set_unscaled_font_size(PdfPoints::new(size0 * fit_scale));
            }
        }
    }
    let text_width = if fit_scale < 1.0 { text_width * fit_scale } else { text_width };
    page.regenerate_content().map_err(pdf_error)?;

    ctx.tick(3, 3, "写出并校验".to_string())?;
    let bytes = doc.save_to_bytes().map_err(pdf_error)?;
    std::fs::write(out_tmp, bytes).map_err(AppError::from)?;

    // 写后读回：新文字必须真的进了文本层（覆盖后该页即有文字层）
    {
        let check = pdfium.load_pdf_from_file(out_tmp, None).map_err(pdf_error)?;
        let p = check
            .pages()
            .get((page_no - 1) as PdfPageIndex)
            .map_err(pdf_error)?;
        let text = p
            .text()
            .map(|t| {
                t.all()
                    .chars()
                    .filter(|c| !c.is_whitespace())
                    .collect::<String>()
            })
            .unwrap_or_default();
        let needle: String = replace.chars().filter(|c| !c.is_whitespace()).collect();
        if needle.is_empty() || !text.contains(&needle) {
            let _ = std::fs::remove_file(out_tmp);
            return Err(AppError::internal(
                "扫描件改字校验失败：输出文本层读不到新文字，已删除输出且未改动原文件。",
            ));
        }
    }
    Ok(PatchOutcome {
        page: page_no,
        background: hex,
        text_width,
        fit_scale,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_tsv_words_skips_header_and_low_levels() {
        let tsv = "level\tpage\tblock\tpar\tline\tword\tleft\ttop\twidth\theight\tconf\ttext\n\
1\t1\t0\t0\t0\t0\t-1\t-1\t-1\t-1\t-1\t\n\
5\t1\t1\t1\t1\t1\t10\t20\t50\t14\t96.0\tINVOICE\n\
4\t1\t1\t1\t1\t2\t70\t20\t60\t14\t95.0\tTOTAL\n\
5\t1\t1\t1\t1\t3\t140\t20\t40\t14\t-1.0\t1250\n";
        let w = parse_tsv_words(tsv);
        assert_eq!(w.len(), 2, "只取 level=5 且文本非空的词：{:?}", w);
        assert_eq!(w[0].0, "INVOICE");
        assert_eq!(w[0].1, 10);
        assert_eq!(w[1].0, "1250");
        assert_eq!(w[1].2, 20);
    }

    #[test]
    fn region_to_pixels_clamps_and_orders() {
        // 300DPI（scale≈4.17），页面 595×842pt
        let scale = 300.0 / 72.0;
        let (x0, y0, x1, y1) = region_to_pixels((100.0, 700.0, 300.0, 730.0), scale, 841.89, 2481, 3508);
        assert!(x0 < x1 && y0 < y1, "必须是有序矩形：{:?}", (x0, y0, x1, y1));
        // 越界矩形必须夹回图像范围
        let (x0, y0, x1, y1) = region_to_pixels((-50.0, 900.0, 900.0, 1000.0), scale, 841.89, 2481, 3508);
        assert!(x0 >= 0 && x1 <= 2481 && y1 <= 3508, "越界未夹回：{:?}", (x0, y0, x1, y1));
    }

    #[test]
    fn sample_background_white_page() {
        let img = DynamicImage::new_rgb8(40, 40);
        let (r, g, b) = sample_background(&img);
        assert_eq!((r, g, b), (0, 0, 0), "全黑图采样出黑色");
        let img = image::Rgb32FImage::new(40, 40);
        let _ = img;
        let white = image::RgbImage::from_pixel(40, 40, image::Rgb([253, 254, 255]));
        let (r, g, b) = sample_background(&DynamicImage::ImageRgb8(white));
        assert_eq!((r, g, b), (253, 254, 255), "白底采样出白");
    }
}

#[cfg(test)]
mod e2e {
    use super::*;
    use crate::engine::render::tests::test_pdfium;
    use std::path::PathBuf;
    use std::sync::atomic::AtomicBool;

    fn offline_ctx(cancel: &AtomicBool) -> JobCtx<'_> {
        JobCtx { app: None, job_id: "e2e_scan", cancel, emit: false }
    }

    /// 单行 Helvetica 文字的极简 PDF（与 extras 测试同一构造）。
    fn ascii_pdf_bytes(text: &str) -> Vec<u8> {
        use lopdf::{dictionary, Dictionary, Object, Stream};
        let escaped = text.replace('\\', "\\\\").replace('(', "\\(").replace(')', "\\)");
        let mut doc = lopdf::Document::with_version("1.5");
        let pages_id = doc.new_object_id();
        let font_id = doc.add_object(dictionary! {
            "Type" => "Font",
            "Subtype" => "Type1",
            "BaseFont" => "Helvetica",
            "Encoding" => "WinAnsiEncoding",
        });
        let content = format!("BT /F1 24 Tf 72 700 Td ({}) Tj ET\n", escaped);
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
        doc.objects.insert(
            pages_id,
            Object::Dictionary(dictionary! {
                "Type" => "Pages",
                "Count" => 1i64,
                "Kids" => vec![Object::Reference(pid)],
            }),
        );
        let catalog_id = doc.add_object(dictionary! {
            "Type" => "Catalog",
            "Pages" => Object::Reference(pages_id),
        });
        doc.trailer.set("Root", Object::Reference(catalog_id));
        crate::engine::pdf::save_to_bytes(&mut doc).unwrap()
    }


    /// 读单页字符紧贴框（与 extras 测试同口径）。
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
            .unwrap_or_else(|| panic!("找不到 {}", needle));
        let mut r = boxes[s];
        for i in s + 1..s + nc.len() {
            let b = boxes[i];
            r.0 = r.0.min(b.0); r.1 = r.1.min(b.1); r.2 = r.2.max(b.2); r.3 = r.3.max(b.3);
        }
        (r.0 - 1.0, r.1 - 1.0, r.2 + 1.0, r.3 + 1.0)
    }

    fn qpdf_check(path: &Path) -> bool {
        let exe = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../.sidecar-cache/qpdf/qpdf-11.9.1-mingw64/bin/qpdf.exe");
        if !exe.exists() { return false; }
        match std::process::Command::new(&exe).arg("--check").arg(path).output() {
            Ok(o) => o.status.success(),
            Err(_) => false,
        }
    }

    /// 扫描件改字端到端：文字 PDF → 72DPI 渲染（1pt=1px）→ 图片 PDF（1:1 铺放）
    /// → patch_region 覆盖重写 → 输出文本层含新文字、结构过 qpdf、渲染出目检图。
    #[test]
    fn e2e_patch_region_on_image_only_pdf() {
        let pdfium = test_pdfium();
        let dir = std::env::temp_dir().join(format!("payoncepdf_scan_e2e_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("src.pdf");
        let png = dir.join("scan.png");
        let scanned = dir.join("scanned.pdf");
        let out = dir.join("scan_edited.pdf");
        let _ = std::fs::remove_file(&out);

        std::fs::write(&src, ascii_pdf_bytes("INVOICE TOTAL 1250 USD")).unwrap();
        let cancel = AtomicBool::new(false);
        let ctx = offline_ctx(&cancel);

        // 文字页 → 图片页（72DPI：1pt = 1px；images_to_pdf 自定义页尺寸 + margin 0 → 1:1 铺放）
        {
            let doc = crate::engine::render::PdfDoc::open(pdfium, &src, None).unwrap();
            doc.render_page(1, 72, &png, "png", 90).unwrap();
        }
        crate::engine::pdf::images_to_pdf(&ctx, &[png.clone()], "custom", 0.0, &scanned).unwrap();

        // 源 PDF 的字符框在扫描件里 1:1 有效（scale=1）
        let (chars, boxes) = char_boxes(pdfium, &src);
        let rect = rect_for(&chars, &boxes, "TOTAL");

        let outcome = patch_region(&ctx, pdfium, &scanned, None, 1, rect, "AMOUNT DUE", &out)
            .expect("扫描件覆盖重写应成功");
        // "AMOUNT DUE" 比 "TOTAL" 宽：fit 机制应收进区域（墨迹 ≤ 区域宽 + 3% 容差）。
        let region_w = rect.2 - rect.0;
        assert!(
            outcome.text_width <= region_w * 1.03 && outcome.fit_scale <= 1.0,
            "替换文字必须收进区域：region_w={} outcome={:?}",
            region_w,
            outcome
        );

        // 输出文本层含新文字（patch 内已校验，这里再独立确认）
        let doc = pdfium.load_pdf_from_file(&out, None).unwrap();
        let page = doc.pages().get(0).unwrap();
        let text = page.text().unwrap().all();
        assert!(text.contains("AMOUNT DUE"), "文本层应含新文字：{:?}", text);

        // 渲染改后页面：覆盖矩形 + 新文字肉眼可见（供人工目检）
        let edited = crate::engine::render::PdfDoc::open(pdfium, &out, None).unwrap();
        let (png_out, _, _) = edited.render_page_png(1, 150).expect("应能渲染");
        let shot = PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../tests/out/scan-region-edited.png"));
        std::fs::create_dir_all(shot.parent().unwrap()).unwrap();
        std::fs::write(&shot, &png_out).unwrap();
        eprintln!("改后渲染：{}（{} 字节）", shot.display(), png_out.len());

        assert!(qpdf_check(&out), "扫描件改字输出未通过 qpdf --check");
        let _ = std::fs::remove_file(&png);
    }

    /// 替换文字远超区域宽度：必须自动缩字号（fit_scale < 1）而不是溢出。
    #[test]
    fn e2e_patch_region_shrinks_oversized_text() {
        let pdfium = test_pdfium();
        let dir = std::env::temp_dir().join(format!("payoncepdf_scan_fit_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("src.pdf");
        let png = dir.join("scan.png");
        let scanned = dir.join("scanned.pdf");
        let out = dir.join("scan_edited.pdf");
        let _ = std::fs::remove_file(&out);

        std::fs::write(&src, ascii_pdf_bytes("ABC")).unwrap();
        let cancel = AtomicBool::new(false);
        let ctx = offline_ctx(&cancel);
        {
            let doc = crate::engine::render::PdfDoc::open(pdfium, &src, None).unwrap();
            doc.render_page(1, 72, &png, "png", 90).unwrap();
        }
        crate::engine::pdf::images_to_pdf(&ctx, &[png.clone()], "custom", 0.0, &scanned).unwrap();
        let (chars, boxes) = char_boxes(pdfium, &src);
        let rect = rect_for(&chars, &boxes, "ABC");

        let outcome = patch_region(&ctx, pdfium, &scanned, None, 1, rect, "ABCDEFGHIJ", &out)
            .expect("应成功");
        assert!(outcome.fit_scale < 1.0, "远超宽必须触发缩字号：{:?}", outcome);
        let doc = pdfium.load_pdf_from_file(&out, None).unwrap();
        let page = doc.pages().get(0).unwrap();
        assert!(page.text().unwrap().all().contains("ABCDEFGHIJ"));
        let _ = std::fs::remove_file(&png);
    }
}
