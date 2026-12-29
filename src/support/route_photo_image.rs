//! Bounded, local conversions for a route gallery. Only freshly encoded AVIF images reach storage.

use std::io::Cursor;

use exif::{Field, In, Tag, Value, experimental::Writer};
use image::codecs::png::{CompressionType, FilterType as PngFilter, PngEncoder};
use image::imageops::FilterType;
use image::metadata::Orientation;
use image::{DynamicImage, ImageDecoder, ImageEncoder, ImageFormat, ImageReader, Limits, Pixel, RgbImage, Rgba};
use ravif::{BitDepth, Encoder, Img};
use rgb::FromSlice;
use serde::Deserialize;
use spatie_medialibrary::{Conversion, Fit, ImageProcessor, OutputFormat, RasterProcessor};
use tokio::sync::Semaphore;

/// The largest upload the decoder accepts, also enforced at the HTTP boundary.
pub const MAX_BYTES: usize = 12 << 20;
const MAX_SIDE: u32 = 8192;
const MAX_PIXELS: u64 = 25_000_000;
const MAX_DECODED: u64 = 96 << 20;
const FULL: u32 = 2048;
const THUMBNAIL: u32 = 320;
static CONVERSIONS: Semaphore = Semaphore::const_new(2);

/// The camera position the uploader chose to retain, independent of the pin on the route.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Gps {
    /// Degrees north of the equator.
    pub lat: f64,
    /// Degrees east of Greenwich.
    pub lon: f64,
    /// Metres above sea level, when the camera measured it.
    pub altitude: Option<f64>,
}

/// The two sizes of the same upright still, with only the optional camera position.
pub struct Photo {
    /// Opened only when the person selects the photo.
    pub full: Vec<u8>,
    /// The smaller copy used in the gallery.
    pub thumbnail: Vec<u8>,
}

/// A client may retry later if another conversion is keeping the server busy.
#[derive(Debug, PartialEq, Eq)]
pub enum Failure {
    /// Undecodable, unsupported or outside the upload limits.
    Invalid,
    /// Both workers are occupied.
    Busy,
}

/// Bound concurrent decodes without queuing requests and their upload buffers in memory.
pub async fn process(data: Vec<u8>, gps: Option<Gps>) -> Result<Photo, Failure> {
    if data.len() > MAX_BYTES {
        return Err(Failure::Invalid);
    }
    let permit = CONVERSIONS.try_acquire().map_err(|_| Failure::Busy)?;
    tokio::task::spawn_blocking(move || {
        // Cancellation of the HTTP request must not free a slot while its decoder still runs.
        let _permit = permit;
        convert(&data, gps).ok_or(Failure::Invalid)
    })
    .await
    .map_err(|_| Failure::Invalid)?
}

fn convert(data: &[u8], gps: Option<Gps>) -> Option<Photo> {
    let exif = match gps {
        Some(position) => Some(position.tiff()?),
        None => None,
    };
    let format = image::guess_format(data).ok()?;
    if !matches!(format, ImageFormat::Jpeg | ImageFormat::Png | ImageFormat::WebP) {
        return None;
    }
    let mut reader = ImageReader::with_format(Cursor::new(data), format);
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_SIDE);
    limits.max_image_height = Some(MAX_SIDE);
    limits.max_alloc = Some(MAX_DECODED);
    reader.limits(limits);
    let mut decoder = reader.into_decoder().ok()?;
    let (width, height) = decoder.dimensions();
    // Some decoders only enforce the dimensions, and 16-bit PNGs can use eight bytes per pixel.
    if u64::from(width) * u64::from(height) > MAX_PIXELS || decoder.total_bytes() > MAX_DECODED {
        return None;
    }
    let orientation = if format == ImageFormat::WebP {
        // The image wrapper does not pass its limits on to the WebP metadata reader.
        let mut webp = image_webp::WebPDecoder::new(Cursor::new(data)).ok()?;
        webp.set_memory_limit(data.len());
        webp.exif_metadata()
            .ok()?
            .as_deref()
            .and_then(Orientation::from_exif_chunk)
            .unwrap_or(Orientation::NoTransforms)
    } else {
        decoder.orientation().ok()?
    };

    let mut image = DynamicImage::ImageRgb8(opaque(DynamicImage::from_decoder(decoder).ok()?));
    if width.max(height) > FULL {
        image = image.resize(FULL, FULL, FilterType::Triangle);
    }
    image.apply_orientation(orientation);
    let image = image.into_rgb8();
    let full = avif(&image, 70.0, exif.as_deref())?;
    let thumbnail = if image.width().max(image.height()) > THUMBNAIL {
        avif(&resize(&image)?, 60.0, exif.as_deref())?
    } else {
        avif(&image, 60.0, exif.as_deref())?
    };
    Some(Photo { full, thumbnail })
}

fn resize(image: &RgbImage) -> Option<RgbImage> {
    // A lossless in-memory PNG keeps Spatie on its Rust path even for WebP uploads. Only our
    // own bounded, upright pixels reach its decoder. PNG quality selects compression effort.
    let mut input = Vec::new();
    PngEncoder::new_with_quality(&mut input, CompressionType::Uncompressed, PngFilter::NoFilter)
        .write_image(
            image.as_raw(),
            image.width(),
            image.height(),
            image::ExtendedColorType::Rgb8,
        )
        .ok()?;
    let conversion = Conversion::new("thumbnail")
        .fit(Fit::Max, THUMBNAIL, THUMBNAIL)
        .format(OutputFormat::Png)
        .quality(30)
        .non_optimized();
    let png = RasterProcessor.convert(&input, "image/png", &conversion).ok()?;
    Some(
        image::load_from_memory_with_format(&png, ImageFormat::Png)
            .ok()?
            .into_rgb8(),
    )
}

fn avif(image: &RgbImage, quality: f32, exif: Option<&[u8]>) -> Option<Vec<u8>> {
    let mut encoder = Encoder::new()
        .with_speed(9)
        .with_quality(quality)
        .with_bit_depth(BitDepth::Eight)
        .with_num_threads(Some(1));
    if let Some(tiff) = exif {
        encoder = encoder.with_exif(tiff);
    }
    let pixels = Img::new(image.as_raw().as_rgb(), image.width() as usize, image.height() as usize);
    Some(encoder.encode_rgb(pixels).ok()?.avif_file)
}

impl Gps {
    fn tiff(&self) -> Option<Vec<u8>> {
        if !(-90.0..=90.0).contains(&self.lat)
            || !(-180.0..=180.0).contains(&self.lon)
            || self.altitude.is_some_and(|m| !(-12_000.0..=100_000.0).contains(&m))
        {
            return None;
        }
        let field = |tag, value| Field {
            tag,
            ifd_num: In::PRIMARY,
            value,
        };
        let mut fields = vec![
            field(Tag::GPSVersionID, Value::Byte(vec![2, 3, 0, 0])),
            field(
                Tag::GPSLatitudeRef,
                Value::Ascii(vec![vec![if self.lat < 0.0 { b'S' } else { b'N' }]]),
            ),
            field(Tag::GPSLatitude, degrees_minutes_seconds(self.lat)),
            field(
                Tag::GPSLongitudeRef,
                Value::Ascii(vec![vec![if self.lon < 0.0 { b'W' } else { b'E' }]]),
            ),
            field(Tag::GPSLongitude, degrees_minutes_seconds(self.lon)),
        ];
        if let Some(m) = self.altitude {
            fields.push(field(Tag::GPSAltitudeRef, Value::Byte(vec![u8::from(m < 0.0)])));
            fields.push(field(
                Tag::GPSAltitude,
                Value::Rational(vec![((m.abs() * 1000.0).round() as u32, 1000).into()]),
            ));
        }
        let mut writer = Writer::new();
        for field in &fields {
            writer.push_field(field);
        }
        let mut tiff = Cursor::new(Vec::new());
        writer.write(&mut tiff, false).ok()?;
        Some(tiff.into_inner())
    }
}

fn degrees_minutes_seconds(angle: f64) -> Value {
    // Round once so seconds carry correctly at a degree or minute boundary.
    let ticks = (angle.abs() * 3_600_000_000.0).round() as u64;
    Value::Rational(vec![
        ((ticks / 3_600_000_000) as u32, 1).into(),
        (((ticks / 60_000_000) % 60) as u32, 1).into(),
        ((ticks % 60_000_000) as u32, 1_000_000).into(),
    ])
}

// Dropping the alpha channel would expose the colours behind transparent pixels.
fn opaque(image: DynamicImage) -> RgbImage {
    if !image.color().has_alpha() {
        return image.into_rgb8();
    }
    let rgba = image.into_rgba8();
    RgbImage::from_fn(rgba.width(), rgba.height(), |x, y| {
        let mut white = Rgba([255; 4]);
        white.blend(rgba.get_pixel(x, y));
        white.to_rgb()
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::RgbaImage;
    use image::codecs::jpeg::JpegEncoder;

    fn picture(width: u32, height: u32, format: ImageFormat) -> Vec<u8> {
        let mut data = Cursor::new(Vec::new());
        RgbImage::new(width, height).write_to(&mut data, format).unwrap();
        data.into_inner()
    }

    fn dimensions(mut bytes: &[u8]) -> (u32, u32) {
        let file = avif_parse::read_avif(&mut bytes).unwrap();
        assert!(file.alpha_item.is_none());
        let metadata = file.primary_item_metadata().unwrap();
        assert!(metadata.still_picture);
        assert_eq!(metadata.bit_depth, 8);
        (metadata.max_frame_width.get(), metadata.max_frame_height.get())
    }

    #[test]
    fn small_images_keep_their_dimensions_and_only_fresh_pixels_survive() {
        for format in [ImageFormat::Jpeg, ImageFormat::Png, ImageFormat::WebP] {
            let mut data = picture(32, 12, format);
            data.extend_from_slice(b"unwanted trailer");
            let photo = convert(&data, None).unwrap();
            for avif in [photo.full, photo.thumbnail] {
                assert_eq!(dimensions(&avif), (32, 12));
                assert!(!avif.windows(16).any(|window| window == b"unwanted trailer"));
            }
        }
    }

    #[test]
    fn copies_preserve_shape_apply_camera_rotation_and_strip_exif() {
        let mut input = Vec::new();
        let mut encoder = JpegEncoder::new(&mut input);
        // A synthetic little-endian TIFF header with one orientation tag, rotate 90 degrees.
        encoder
            .set_exif_metadata(b"II*\0\x08\0\0\0\x01\0\x12\x01\x03\0\x01\0\0\0\x06\0\0\0\0\0\0\0".to_vec())
            .unwrap();
        encoder.encode_image(&RgbImage::new(4096, 512)).unwrap();
        let photo = convert(&input, None).unwrap();
        assert!(photo.thumbnail.len() < photo.full.len());
        assert!(photo.full.len() < input.len());
        for (avif, size) in [(photo.full, (256, 2048)), (photo.thumbnail, (40, 320))] {
            assert_eq!(dimensions(&avif), size);
            assert!(matches!(
                exif::Reader::new().read_from_container(&mut Cursor::new(avif)),
                Err(exif::Error::NotFound(_))
            ));
        }
    }

    #[test]
    fn transparent_pixels_do_not_reappear_in_the_copy() {
        let mut data = Cursor::new(Vec::new());
        RgbaImage::from_pixel(8, 8, Rgba([255, 0, 0, 0]))
            .write_to(&mut data, ImageFormat::Png)
            .unwrap();
        let photo = convert(data.get_ref(), None).unwrap();
        let white = RgbImage::from_pixel(8, 8, image::Rgb([255; 3]));
        assert_eq!(photo.full, avif(&white, 70.0, None).unwrap());
        assert_eq!(photo.thumbnail, avif(&white, 60.0, None).unwrap());
    }

    fn coordinate(exif: &exif::Exif, tag: Tag, side: Tag, negative: &[u8]) -> f64 {
        let Value::Rational(parts) = &exif.get_field(tag, In::PRIMARY).unwrap().value else {
            panic!("missing angle");
        };
        let Value::Ascii(directions) = &exif.get_field(side, In::PRIMARY).unwrap().value else {
            panic!("missing hemisphere");
        };
        let angle = parts[0].to_f64() + parts[1].to_f64() / 60.0 + parts[2].to_f64() / 3600.0;
        if directions[0] == negative { -angle } else { angle }
    }

    #[test]
    fn both_copies_carry_only_the_requested_gps_and_never_inherit_it() {
        let gps = Gps {
            lat: -12.345_678_9,
            lon: -45.678_901_2,
            altitude: Some(-24.125),
        };
        let mut data = Vec::new();
        let mut jpeg = JpegEncoder::new(&mut data);
        jpeg.set_exif_metadata(gps.tiff().unwrap()).unwrap();
        jpeg.encode_image(&RgbImage::new(480, 32)).unwrap();
        let photo = convert(&data, Some(gps)).unwrap();
        for avif in [&photo.full, &photo.thumbnail] {
            let exif = exif::Reader::new().read_from_container(&mut Cursor::new(avif)).unwrap();
            assert_eq!(exif.fields().count(), 7);
            let lat = coordinate(&exif, Tag::GPSLatitude, Tag::GPSLatitudeRef, b"S");
            let lon = coordinate(&exif, Tag::GPSLongitude, Tag::GPSLongitudeRef, b"W");
            assert!((lat + 12.345_678_9).abs() < 1e-9);
            assert!((lon + 45.678_901_2).abs() < 1e-9);
            assert_eq!(
                exif.get_field(Tag::GPSAltitudeRef, In::PRIMARY)
                    .unwrap()
                    .value
                    .get_uint(0),
                Some(1)
            );
            let Value::Rational(alt) = &exif.get_field(Tag::GPSAltitude, In::PRIMARY).unwrap().value else {
                panic!("missing altitude");
            };
            assert_eq!(alt[0].to_f64(), 24.125);
        }
        let stripped = convert(&data, None).unwrap();
        for avif in [stripped.full, stripped.thumbnail] {
            assert!(matches!(
                exif::Reader::new().read_from_container(&mut Cursor::new(avif)),
                Err(exif::Error::NotFound(_))
            ));
        }
    }

    #[test]
    fn unmeasured_height_stays_absent_and_invalid_tag_values_are_refused() {
        let data = picture(8, 8, ImageFormat::Jpeg);
        let gps = Gps {
            lat: 90.0,
            lon: 180.0,
            altitude: None,
        };
        let photo = convert(&data, Some(gps)).unwrap();
        let exif = exif::Reader::new()
            .read_from_container(&mut Cursor::new(photo.full))
            .unwrap();
        assert_eq!(exif.fields().count(), 5);
        assert!(exif.get_field(Tag::GPSAltitude, In::PRIMARY).is_none());
        assert_eq!(coordinate(&exif, Tag::GPSLatitude, Tag::GPSLatitudeRef, b"S"), 90.0);
        assert_eq!(coordinate(&exif, Tag::GPSLongitude, Tag::GPSLongitudeRef, b"W"), 180.0);
        for (lat, lon, altitude) in [
            (91.0, 0.0, None),
            (0.0, -181.0, None),
            (f64::NAN, 0.0, None),
            (0.0, 0.0, Some(f64::INFINITY)),
            (0.0, 0.0, Some(-12_001.0)),
        ] {
            assert!(convert(&data, Some(Gps { lat, lon, altitude })).is_none());
        }
    }

    #[tokio::test]
    async fn refuses_non_photos_oversized_uploads_and_excessive_dimensions() {
        for data in [
            b"<svg/>".to_vec(),
            picture(1, 1, ImageFormat::Gif),
            picture(MAX_SIDE + 1, 1, ImageFormat::Png),
            vec![0; MAX_BYTES + 1],
        ] {
            assert!(matches!(process(data, None).await, Err(Failure::Invalid)));
        }
        let _busy = CONVERSIONS.try_acquire_many(2).unwrap();
        assert!(matches!(
            process(picture(1, 1, ImageFormat::Png), None).await,
            Err(Failure::Busy)
        ));
    }
}
