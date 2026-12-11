use std::io::Cursor;

use base64::Engine;
use lopdf::{dictionary, Document, Object, ObjectId, Stream};
use serde_json::{json, Value};

use super::{CSS_PIXELS_PER_INCH, MAX_PDF_BYTES};

const TILE_HEIGHT: f64 = 1024.0;
const POINTS_PER_PIXEL: f64 = 72.0 / CSS_PIXELS_PER_INCH;

pub(super) struct Capture {
    width: f64,
    height: f64,
    top: f64,
    bytes: usize,
    tiles: Vec<Vec<u8>>,
}

impl Capture {
    pub(super) fn new(width: f64, height: f64) -> Self {
        Self {
            width: width.ceil(),
            height: height.ceil(),
            top: 0.0,
            bytes: 0,
            tiles: Vec::new(),
        }
    }

    fn tile_height(&self, top: f64) -> f64 {
        TILE_HEIGHT.min(self.height - top)
    }

    pub(super) fn params(&self) -> Value {
        json!({"format":"jpeg", "quality":95, "fromSurface":true, "captureBeyondViewport":true,
            "clip":{"x":0,"y":self.top,"width":self.width,"height":self.tile_height(self.top),"scale":1}})
    }

    pub(super) fn push(&mut self, raw: String) -> Result<bool, String> {
        let response: Value = serde_json::from_str(&raw).map_err(|error| error.to_string())?;
        let encoded = response["data"]
            .as_str()
            .ok_or("The browser returned no screenshot")?;
        if encoded.len() > (MAX_PDF_BYTES - self.bytes).div_ceil(3) * 4 {
            return Err("PDF screenshots exceed the 64 MiB limit".into());
        }
        let tile = base64::engine::general_purpose::STANDARD
            .decode(encoded)
            .map_err(|error| error.to_string())?;
        self.bytes += tile.len();
        if self.bytes > MAX_PDF_BYTES {
            return Err("PDF screenshots exceed the 64 MiB limit".into());
        }
        self.tiles.push(tile);
        self.top += self.tile_height(self.top);
        Ok(self.top == self.height)
    }

    pub(super) fn into_pdf(mut self) -> Result<Vec<u8>, String> {
        let width = self.width * POINTS_PER_PIXEL;
        let height = self.height * POINTS_PER_PIXEL;
        let mut pdf = Document::with_version("1.4");
        let mut images = lopdf::Dictionary::new();
        let mut content = String::new();
        let mut top = 0.0;
        for tile in std::mem::take(&mut self.tiles) {
            use std::fmt::Write;
            let mut decoder = jpeg_decoder::Decoder::new(Cursor::new(&tile));
            decoder.read_info().map_err(|error| error.to_string())?;
            let info = decoder
                .info()
                .ok_or("The browser returned an invalid screenshot")?;
            let color = match info.pixel_format {
                jpeg_decoder::PixelFormat::L8 => "DeviceGray",
                jpeg_decoder::PixelFormat::RGB24 => "DeviceRGB",
                _ => return Err("Unsupported screenshot color format".into()),
            };
            let image = Stream::new(
                dictionary! {
                    "Type" => "XObject", "Subtype" => "Image", "Width" => info.width,
                    "Height" => info.height, "ColorSpace" => color, "BitsPerComponent" => 8,
                    "Filter" => "DCTDecode",
                },
                tile,
            );
            let name = format!("Im{}", images.len());
            images.set(name.as_bytes(), pdf.add_object(image));
            let tile_height = self.tile_height(top);
            top += tile_height;
            let y = (self.height - top) * POINTS_PER_PIXEL;
            let h = tile_height * POINTS_PER_PIXEL;
            let _ = writeln!(content, "q {width} 0 0 {h} 0 {y} cm /{name} Do Q");
        }
        let stream = pdf.add_object(Stream::new(dictionary! {}, content.into_bytes()));
        let pages: ObjectId = pdf.new_object_id();
        let page = pdf.add_object(dictionary! {
            "Type" => "Page", "Parent" => pages, "Contents" => stream,
            "Resources" => dictionary! { "XObject" => images },
            "MediaBox" => vec![0.into(), 0.into(), Object::Real(width), Object::Real(height)],
        });
        pdf.objects.insert(
            pages,
            dictionary! {
                "Type" => "Pages", "Kids" => vec![page.into()], "Count" => 1,
            }
            .into(),
        );
        let catalog = pdf.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages });
        pdf.trailer.set("Root", catalog);
        let mut output = Vec::new();
        pdf.save_to(&mut output)
            .map_err(|error| error.to_string())?;
        Ok(output)
    }
}
