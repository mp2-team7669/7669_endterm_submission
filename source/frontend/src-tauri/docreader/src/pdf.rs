//! D1, the PDFium half: the pinned PDFium (no JavaScript engine) must open the file without a password, with 1–3
//! pages, no attachments and no XFA form. PDFium is bound before the sandbox goes on (the sandbox then forbids
//! opening files); it only ever sees the bytes from stdin.

use std::path::Path;

use paws_doclaunch::{MAX_PAGES, RejectCode};
use pdfium_render::prelude::*;

pub fn bind(lib: &Path) -> Result<Pdfium, PdfiumError> {
    Pdfium::bind_to_library(lib).map(Pdfium::new)
}

/// Opens the document strictly and returns its page count.
pub fn open_strict(pdfium: &Pdfium, bytes: &[u8]) -> Result<u32, RejectCode> {
    let doc = pdfium
        .load_pdf_from_byte_slice(bytes, None)
        .map_err(|_| RejectCode::UnsafeStructure)?;
    let pages = u32::try_from(doc.pages().len()).map_err(|_| RejectCode::UnsafeStructure)?;
    if pages == 0 {
        return Err(RejectCode::UnsafeStructure);
    }
    if pages > MAX_PAGES {
        return Err(RejectCode::TooLarge);
    }
    if !doc.attachments().is_empty() {
        return Err(RejectCode::UnsafeStructure);
    }
    if let Some(form) = doc.form()
        && matches!(
            form.form_type(),
            PdfFormType::XfaFull | PdfFormType::XfaForeground
        )
    {
        return Err(RejectCode::UnsafeStructure);
    }
    Ok(pages)
}
