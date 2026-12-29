//! Look up a missing picture or refresh it on request. Visitors only read images from TurLink.

use std::io::Cursor;
use std::time::Duration;

use image::{ImageFormat, ImageReader, Limits};
use laravel::http::client::{Client, reqwest};
use laravel::stream::StreamExt;
use sha2::{Digest, Sha256};

use super::hex;

/// The account sees whether it has no G-rated photo or should retry later. Never return a URL or hash.
#[derive(Debug, PartialEq, Eq)]
pub enum Failure {
    /// No qualifying Gravatar for this address.
    Missing,
    /// The lookup or the bounded image decode failed.
    Unavailable,
}

const MAX_BYTES: usize = 256 * 1024;
const SIZE: u32 = 128;

/// Retrieve a static PNG using the account email's hash. The visitor's browser and cookies stay out of the request.
pub async fn photo(email: &str) -> Result<Vec<u8>, Failure> {
    if !laravel::config().section::<crate::config::gravatar::Gravatar>().lookups {
        return Err(Failure::Unavailable);
    }
    let digest = hex::encode(&Sha256::digest(email.trim().to_lowercase().as_bytes()));
    let url = format!("https://gravatar.com/avatar/{digest}?s={SIZE}&r=g&d=404");
    let response = Client::new()
        .configure_transport(|transport| transport.redirect(reqwest::redirect::Policy::none()))
        .timeout(Duration::from_secs(5))
        .get(&url)
        .header("accept", "image/jpeg, image/png, image/webp, image/gif")
        .stream()
        .await
        .map_err(|_| Failure::Unavailable)?;
    match response.status().as_u16() {
        404 => return Err(Failure::Missing),
        200 => {}
        _ => return Err(Failure::Unavailable),
    }
    let mut data = Vec::new();
    let mut chunks = response.chunks();
    while let Some(chunk) = chunks.next().await {
        let chunk = chunk.map_err(|_| Failure::Unavailable)?;
        if data.len() + chunk.len() > MAX_BYTES {
            return Err(Failure::Unavailable);
        }
        data.extend_from_slice(&chunk);
    }
    tokio::task::spawn_blocking(move || still(&data))
        .await
        .map_err(|_| Failure::Unavailable)?
}

/// Keep just the pixels of the first frame. Discard metadata, animation and any trailing bytes.
fn still(data: &[u8]) -> Result<Vec<u8>, Failure> {
    let mut reader = ImageReader::new(Cursor::new(data))
        .with_guessed_format()
        .map_err(|_| Failure::Unavailable)?;
    // Other dependencies can enable additional codecs on the shared image crate.
    if !matches!(
        reader.format(),
        Some(ImageFormat::Png | ImageFormat::Jpeg | ImageFormat::WebP | ImageFormat::Gif)
    ) {
        return Err(Failure::Unavailable);
    }
    let mut limits = Limits::default();
    limits.max_image_width = Some(SIZE);
    limits.max_image_height = Some(SIZE);
    limits.max_alloc = Some(4 * 1024 * 1024);
    reader.limits(limits);
    let pixels = reader.decode().map_err(|_| Failure::Unavailable)?.into_rgba8();
    let mut output = Cursor::new(Vec::new());
    pixels
        .write_to(&mut output, ImageFormat::Png)
        .map_err(|_| Failure::Unavailable)?;
    Ok(output.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;
    use laravel::http::client;

    fn app() -> laravel::Application {
        crate::testing::configure().create()
    }

    fn picture(side: u32, format: ImageFormat) -> Vec<u8> {
        let mut bytes = Cursor::new(Vec::new());
        image::RgbImage::new(side, side).write_to(&mut bytes, format).unwrap();
        bytes.into_inner()
    }

    #[laravel::test(app = app)]
    async fn the_lookup_uses_the_normalized_digest_and_returns_only_pixels(_app: laravel::Application) {
        let mut input = picture(SIZE, ImageFormat::Jpeg);
        input.extend_from_slice(b"extra-data");
        let http = client::fake()
            .with("gravatar.com/avatar/*", client::response().body(input))
            .prevent_stray_requests();
        let png = photo("  Walker@Example.com ").await.unwrap();
        http.assert_sent_count(1);
        http.assert_sent(|request| request.url() == "https://gravatar.com/avatar/072355a9322d34ee90d43d7f0f05fba37a09f2f541a4e09bda79d822bf998046?s=128&r=g&d=404");
        assert_eq!(image::guess_format(&png).unwrap(), ImageFormat::Png);
        assert_eq!(image::load_from_memory(&png).unwrap().width(), SIZE);
        assert!(!png.windows(10).any(|bytes| bytes == b"extra-data"));
    }

    #[laravel::test(app = app)]
    async fn missing_photos_redirects_and_unbounded_replies_never_become_avatars(_app: laravel::Application) {
        let mut big = picture(2, ImageFormat::Png);
        big.resize(MAX_BYTES + 1, 0);
        let http = client::fake()
            .with(
                "gravatar.com/avatar/*",
                client::sequence()
                    .push(404)
                    .push(
                        client::response()
                            .status(302)
                            .header("location", "https://example.com/other"),
                    )
                    .push(503)
                    .push(client::response().body(big))
                    .push(client::failed_connection()),
            )
            .prevent_stray_requests();
        let address = "walker@example.com";
        assert_eq!(photo(address).await, Err(Failure::Missing));
        for _ in 0..4 {
            assert_eq!(photo(address).await, Err(Failure::Unavailable));
        }
        http.assert_sent_count(5);
    }

    #[test]
    fn only_small_raster_images_are_accepted() {
        for format in [ImageFormat::Png, ImageFormat::WebP, ImageFormat::Gif] {
            assert!(still(&picture(SIZE, format)).is_ok());
        }
        assert_eq!(still(&picture(SIZE + 1, ImageFormat::Png)), Err(Failure::Unavailable));
        assert_eq!(still(&picture(8, ImageFormat::Bmp)), Err(Failure::Unavailable));
        assert_eq!(still(b"<svg/>"), Err(Failure::Unavailable));
    }
}
