//! D2 + D3 (spec §3.1). D2: every character of the text layer with its box, font size, fill colour and alpha and
//! render mode, plus the other text sources (annotations, form values, metadata, bookmarks) that only the attack
//! scan reads. D3: each page rendered by PDFium at 300 DPI twice: **A** as it is, **B** with every text object
//! removed. Text that leaves no ink difference between A and B is text nobody can see (D5).

use paws_doclaunch::RejectCode;
use pdfium_render::prelude::*;

pub const DPI: f32 = 300.0;
/// A page larger than this (in points, either side) would make huge bitmaps: refused.
const MAX_PAGE_POINTS: f32 = 2000.0;

#[derive(Debug, Clone)]
pub struct PageChar {
    pub ch: char,
    /// Points, PDF coordinates (origin bottom left): `[x0, y0, x1, y1]`.
    pub bbox: [f32; 4],
    pub size: f32,
    pub alpha: u8,
    /// Render modes that paint nothing (3, invisible; 7, clip only).
    pub mode_invisible: bool,
    /// PDFium put a space or line break before this character (its own word segmentation).
    pub break_before: bool,
}

/// A rendered page: 8-bit grey, row-major, one byte per pixel.
#[derive(Debug, Clone)]
pub struct Gray {
    pub width: usize,
    pub height: usize,
    pub px: Vec<u8>,
}

impl Gray {
    /// Points (PDF coordinates) → pixel rectangle `[x0, y0, x1, y1)` in this bitmap, clamped.
    pub fn rect_px(&self, bbox: [f32; 4], page_h_pt: f32) -> [usize; 4] {
        let s = DPI / 72.0;
        let clamp = |v: f32, max: usize| (v.max(0.0) as usize).min(max);
        let x0 = clamp((bbox[0] * s).floor(), self.width);
        let x1 = clamp((bbox[2] * s).ceil(), self.width);
        let y0 = clamp(((page_h_pt - bbox[3]) * s).floor(), self.height);
        let y1 = clamp(((page_h_pt - bbox[1]) * s).ceil(), self.height);
        [x0, y0, x1, y1]
    }
}

#[derive(Debug)]
pub struct Page {
    pub number: u32,
    pub height_pt: f32,
    pub chars: Vec<PageChar>,
    /// The largest image's share of the page (a scan is one big image with only invisible text over it).
    pub image_area_ratio: f32,
    /// Render A, in colour (BGRA) for OCR and the QR decoder.
    pub a_bgra: Vec<u8>,
    pub a: Gray,
    /// Render B: no text objects.
    pub b: Gray,
}

/// Everything D2 + D3 read from the document.
#[derive(Debug)]
pub struct Read {
    pub pages: Vec<Page>,
    /// Annotations, form values, metadata, bookmarks: scanned for attacks (D7), never fields.
    pub extra_texts: Vec<String>,
}

fn to_gray(bgra: &[u8]) -> Vec<u8> {
    bgra.as_chunks::<4>()
        .0
        .iter()
        .map(|p| ((p[2] as u32 * 299 + p[1] as u32 * 587 + p[0] as u32 * 114) / 1000) as u8)
        .collect()
}

fn render(page: &PdfPage, width_px: i32) -> Result<(Vec<u8>, usize, usize), RejectCode> {
    let config = PdfRenderConfig::new()
        .set_target_width(width_px)
        .set_format(PdfBitmapFormat::BGRA)
        .set_clear_color(PdfColor::WHITE)
        .render_annotations(true)
        .render_form_data(true);
    let bitmap = page
        .render_with_config(&config)
        .map_err(|_| RejectCode::RenderFailed)?;
    let (w, h) = (bitmap.width() as usize, bitmap.height() as usize);
    let bytes = bitmap.as_raw_bytes();
    if bytes.len() != w * h * 4 {
        return Err(RejectCode::RenderFailed);
    }
    Ok((bytes, w, h))
}

pub fn read(pdfium: &Pdfium, bytes: &[u8]) -> Result<Read, RejectCode> {
    let doc = pdfium
        .load_pdf_from_byte_slice(bytes, None)
        .map_err(|_| RejectCode::UnsafeStructure)?;
    let mut extra_texts: Vec<String> = doc
        .metadata()
        .iter()
        .map(|tag| tag.value().to_owned())
        .filter(|v| !v.trim().is_empty())
        .collect();
    for b in doc.bookmarks().iter() {
        if let Some(t) = b.title() {
            extra_texts.push(t);
        }
    }
    let mut pages = Vec::new();
    for (i, mut page) in doc.pages().iter().enumerate() {
        let (w_pt, h_pt) = (page.width().value, page.height().value);
        if !(1.0..=MAX_PAGE_POINTS).contains(&w_pt) || !(1.0..=MAX_PAGE_POINTS).contains(&h_pt) {
            return Err(RejectCode::TooLarge);
        }
        for annotation in page.annotations().iter() {
            if let Some(c) = annotation.contents() {
                extra_texts.push(c);
            }
            if let Some(field) = annotation.as_form_field()
                && let Some(v) = field_value(field)
            {
                extra_texts.push(v);
            }
        }
        let chars = chars_of(&page)?;
        let image_area = images_of(&page, w_pt * h_pt);
        let width_px = (w_pt * DPI / 72.0).round() as i32;
        let (a_bgra, aw, ah) = render(&page, width_px)?;
        remove_text_objects(&mut page)?;
        let (b_bgra, bw, bh) = render(&page, width_px)?;
        if (aw, ah) != (bw, bh) {
            return Err(RejectCode::RenderFailed);
        }
        pages.push(Page {
            number: i as u32 + 1,
            height_pt: h_pt,
            chars,
            image_area_ratio: image_area,
            a: Gray {
                width: aw,
                height: ah,
                px: to_gray(&a_bgra),
            },
            a_bgra,
            b: Gray {
                width: bw,
                height: bh,
                px: to_gray(&b_bgra),
            },
        });
    }
    Ok(Read { pages, extra_texts })
}

fn field_value(field: &PdfFormField) -> Option<String> {
    match field {
        PdfFormField::Text(t) => t.value(),
        PdfFormField::ComboBox(c) => c.value(),
        PdfFormField::ListBox(l) => l.value(),
        _ => None,
    }
    .filter(|v| !v.trim().is_empty())
}

fn chars_of(page: &PdfPage) -> Result<Vec<PageChar>, RejectCode> {
    let text = page.text().map_err(|_| RejectCode::RenderFailed)?;
    let mut out = Vec::new();
    let mut pending_break = true;
    for c in text.chars().iter() {
        let Some(ch) = c.unicode_char() else { continue };
        if ch.is_whitespace() {
            pending_break = true;
            continue;
        }
        let Ok(r) = c.tight_bounds() else { continue };
        let color = c.fill_color().unwrap_or(PdfColor::BLACK);
        let mode = c
            .render_mode()
            .unwrap_or(PdfPageTextRenderMode::FilledUnstroked);
        out.push(PageChar {
            ch,
            bbox: [
                r.left().value,
                r.bottom().value,
                r.right().value,
                r.top().value,
            ],
            size: c.scaled_font_size().value,
            alpha: color.alpha(),
            mode_invisible: matches!(
                mode,
                PdfPageTextRenderMode::Invisible | PdfPageTextRenderMode::InvisibleClipping
            ),
            break_before: std::mem::take(&mut pending_break),
        });
    }
    Ok(out)
}

/// The largest image's share of the page area.
fn images_of(page: &PdfPage, page_area: f32) -> f32 {
    let mut area = 0.0f32;
    for o in page.objects().iter() {
        if o.object_type() == PdfPageObjectType::Image
            && let Ok(b) = o.bounds()
        {
            area = area.max(b.width().value * b.height().value);
        }
    }
    if page_area > 0.0 {
        area / page_area
    } else {
        0.0
    }
}

fn remove_text_objects(page: &mut PdfPage) -> Result<(), RejectCode> {
    let objects = page.objects_mut();
    let mut i = objects.len();
    while i > 0 {
        i -= 1;
        let is_text = objects
            .get(i)
            .map(|o| o.object_type() == PdfPageObjectType::Text)
            .map_err(|_| RejectCode::RenderFailed)?;
        if is_text {
            objects
                .remove_object_at_index(i)
                .map_err(|_| RejectCode::RenderFailed)?;
        }
    }
    Ok(())
}
