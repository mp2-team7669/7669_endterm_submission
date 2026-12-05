//! The review card's crops (spec §3.4 `crops`): a grey PNG of render A around the address and the amount, so the
//! user sees the document's own pixels next to the values the app will use. A minimal PNG writer (zlib via
//! miniz_oxide, CRC-32 here), no image crate.

use base64::Engine;

use crate::page::{DPI, Gray};

/// Padding around the field, in points.
const PAD_PT: f32 = 6.0;
/// The largest crop side in pixels (an address line at 300 DPI fits).
const MAX_SIDE: usize = 2400;

/// The PNG data URL of render A around `bbox` (points, origin top left), or `None` if the box is empty.
pub fn crop(img: &Gray, bbox: [f32; 4]) -> Option<String> {
    let s = DPI / 72.0;
    let clamp = |v: f32, max: usize| (v.max(0.0) as usize).min(max);
    let x0 = clamp((bbox[0] - PAD_PT) * s, img.width);
    let y0 = clamp((bbox[1] - PAD_PT) * s, img.height);
    let x1 = clamp((bbox[2] + PAD_PT) * s, img.width).min(x0 + MAX_SIDE);
    let y1 = clamp((bbox[3] + PAD_PT) * s, img.height).min(y0 + MAX_SIDE);
    if x1 <= x0 || y1 <= y0 {
        return None;
    }
    let (w, h) = (x1 - x0, y1 - y0);
    let mut raw = Vec::with_capacity((w + 1) * h);
    for y in y0..y1 {
        raw.push(0); // filter: none
        raw.extend_from_slice(&img.px[y * img.width + x0..y * img.width + x1]);
    }
    let png = png_gray(w as u32, h as u32, &raw);
    Some(format!(
        "data:image/png;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(png)
    ))
}

fn png_gray(w: u32, h: u32, filtered_rows: &[u8]) -> Vec<u8> {
    let mut out = b"\x89PNG\r\n\x1a\n".to_vec();
    let mut ihdr = Vec::new();
    ihdr.extend_from_slice(&w.to_be_bytes());
    ihdr.extend_from_slice(&h.to_be_bytes());
    ihdr.extend_from_slice(&[8, 0, 0, 0, 0]); // 8-bit, greyscale, deflate, adaptive filter, no interlace
    chunk(&mut out, b"IHDR", &ihdr);
    chunk(
        &mut out,
        b"IDAT",
        &miniz_oxide::deflate::compress_to_vec_zlib(filtered_rows, 6),
    );
    chunk(&mut out, b"IEND", &[]);
    out
}

fn chunk(out: &mut Vec<u8>, kind: &[u8; 4], data: &[u8]) {
    out.extend_from_slice(&(data.len() as u32).to_be_bytes());
    let start = out.len();
    out.extend_from_slice(kind);
    out.extend_from_slice(data);
    let crc = crc32(&out[start..]);
    out.extend_from_slice(&crc.to_be_bytes());
}

fn crc32(data: &[u8]) -> u32 {
    let mut crc = 0xffff_ffffu32;
    for &b in data {
        crc ^= b as u32;
        for _ in 0..8 {
            crc = if crc & 1 != 0 {
                (crc >> 1) ^ 0xedb8_8320
            } else {
                crc >> 1
            };
        }
    }
    !crc
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crc_matches_the_png_reference() {
        // CRC of the IEND chunk type, as in every PNG file.
        assert_eq!(crc32(b"IEND"), 0xae42_6082);
    }

    #[test]
    fn a_crop_is_a_png_data_url_and_an_empty_box_is_none() {
        let img = Gray {
            width: 300,
            height: 300,
            px: vec![255; 300 * 300],
        };
        let url = crop(&img, [10.0, 10.0, 40.0, 20.0]).unwrap();
        let b64 = url.strip_prefix("data:image/png;base64,").unwrap();
        let png = base64::engine::general_purpose::STANDARD
            .decode(b64)
            .unwrap();
        assert!(png.starts_with(b"\x89PNG\r\n\x1a\n"));
        assert!(crop(&img, [500.0, 500.0, 600.0, 600.0]).is_none());
    }
}
