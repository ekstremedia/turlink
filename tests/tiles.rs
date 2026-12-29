//! The map's own tile files at `/tiles/{name}`: a PMTiles reader asks for byte ranges, a browser
//! keeps a versioned file for a year, and nothing outside the tiles directory may ever be sent.
//!
//! The tests read the committed fixture set (`tests/fixtures/tiles`, which `src/testing.rs`
//! points `TILES_PATH` at), so they need no build and no download.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};

use laravel::http::Method;
use laravel::testing::prelude::*;

const TERRAIN: &str = "terrain-2026-12.pmtiles";
const BASEMAP: &str = "basemap-2026-12.pmtiles";

fn fixture(name: &str) -> Vec<u8> {
    fs::read(
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/tiles")
            .join(name),
    )
    .expect("the fixture tile set is committed")
}

/// What the test client's `text()` makes of these bytes: it replaces invalid UTF-8, and a tile
/// file is binary, so the expected side has to be decoded the same way to be compared.
fn as_text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

#[laravel::test]
async fn a_tile_file_is_sent_whole_and_kept_for_a_year(app: Application) {
    let bytes = fixture(TERRAIN);

    let response = app.get(format!("/tiles/{TERRAIN}")).await;

    response
        .assert_ok()
        .assert_header("cache-control", "public, max-age=31536000, immutable")
        .assert_header("accept-ranges", "bytes")
        .assert_header("content-type", "application/octet-stream")
        .assert_header("content-length", &bytes.len().to_string())
        .assert_header_present("etag")
        .assert_header_present("last-modified")
        .assert_header_missing("set-cookie");
    assert_eq!(response.text(), as_text(&bytes));
}

#[laravel::test]
async fn both_fixture_files_are_served(app: Application) {
    for name in [BASEMAP, TERRAIN] {
        app.get(format!("/tiles/{name}")).await.assert_ok();
    }
}

#[laravel::test]
async fn a_byte_range_gets_a_206_with_exactly_those_bytes(app: Application) {
    let bytes = fixture(TERRAIN);
    let total = bytes.len();

    // The 127-byte header a PMTiles reader asks for first, a slice from the middle, and the tail.
    for (range, start, end) in [
        ("bytes=0-126", 0, 126),
        ("bytes=1000-1999", 1000, 1999),
        ("bytes=-100", total - 100, total - 1),
        ("bytes=5000-", 5000, total - 1),
    ] {
        let response = app.get(format!("/tiles/{TERRAIN}")).header("range", range).await;

        response
            .assert_status(206)
            .assert_header("content-range", &format!("bytes {start}-{end}/{total}"))
            .assert_header("content-length", &(end - start + 1).to_string())
            .assert_header("accept-ranges", "bytes")
            .assert_header("cache-control", "public, max-age=31536000, immutable");
        assert_eq!(response.text(), as_text(&bytes[start..=end]), "{range}");
    }
}

#[laravel::test]
async fn the_first_bytes_are_a_pmtiles_header(app: Application) {
    app.get(format!("/tiles/{BASEMAP}"))
        .header("range", "bytes=0-6")
        .await
        .assert_status(206)
        .assert_see("PMTiles");
}

#[laravel::test]
async fn a_range_past_the_end_is_refused_with_the_size(app: Application) {
    let total = fixture(TERRAIN).len();

    app.get(format!("/tiles/{TERRAIN}"))
        .header("range", format!("bytes={total}-{}", total + 10))
        .await
        .assert_status(416)
        .assert_header("content-range", &format!("bytes */{total}"));
}

#[laravel::test]
async fn an_unchanged_file_answers_a_revalidation_with_an_empty_304(app: Application) {
    let first = app.get(format!("/tiles/{TERRAIN}")).await;
    let etag = first.header("etag").expect("a tile file carries an ETag").to_owned();

    let revalidation = app
        .get(format!("/tiles/{TERRAIN}"))
        .header("if-none-match", &etag)
        .await;

    revalidation.assert_status(304);
    assert!(revalidation.text().is_empty(), "a 304 carries no body");

    // A different tag is a changed file: the whole body again.
    app.get(format!("/tiles/{TERRAIN}"))
        .header("if-none-match", "\"something-else\"")
        .await
        .assert_ok();
}

/// pmtiles.js sends the `ETag` it first saw as `If-Match` on every later range request, so that a
/// replaced archive fails loudly instead of mixing old and new bytes.
#[laravel::test]
async fn a_range_for_a_replaced_file_is_refused_with_a_412(app: Application) {
    let first = app.get(format!("/tiles/{TERRAIN}")).await;
    let etag = first.header("etag").expect("a tile file carries an ETag").to_owned();

    app.get(format!("/tiles/{TERRAIN}"))
        .header("range", "bytes=0-99")
        .header("if-match", &etag)
        .await
        .assert_status(206);
    app.get(format!("/tiles/{TERRAIN}"))
        .header("range", "bytes=0-99")
        .header("if-match", "\"an-older-file\"")
        .await
        .assert_status(412);
}

/// HEAD is what a monitoring check or a cautious client sends: the headers of a GET and no body.
#[laravel::test]
async fn a_head_request_gets_the_headers_and_no_body(app: Application) {
    let total = fixture(TERRAIN).len();

    let response = app.request(Method::HEAD, format!("/tiles/{TERRAIN}")).await;

    response
        .assert_ok()
        .assert_header("content-length", &total.to_string())
        .assert_header("accept-ranges", "bytes")
        .assert_header("content-type", "application/octet-stream")
        .assert_header("cache-control", "public, max-age=31536000, immutable")
        .assert_header_present("etag");
    assert!(response.text().is_empty(), "a HEAD answer has no body");
}

/// `curl -I -r 0-99` is how a server's tiles are checked by hand: a 206 with the range's headers and still no body.
#[laravel::test]
async fn a_head_request_with_a_range_gets_a_206_and_no_body(app: Application) {
    let total = fixture(TERRAIN).len();

    let response = app
        .request(Method::HEAD, format!("/tiles/{TERRAIN}"))
        .header("range", "bytes=0-99")
        .await;

    response
        .assert_status(206)
        .assert_header("content-range", &format!("bytes 0-99/{total}"))
        .assert_header("content-length", "100")
        .assert_header("cache-control", "public, max-age=31536000, immutable");
    assert!(response.text().is_empty(), "a HEAD answer has no body");
}

/// A PMTiles reader never asks for several ranges at once. The file service does not build a
/// multipart answer: it refuses with a 416, which a client may follow with a single range.
#[laravel::test]
async fn several_ranges_in_one_request_are_refused(app: Application) {
    let total = fixture(TERRAIN).len();

    app.get(format!("/tiles/{TERRAIN}"))
        .header("range", "bytes=0-9,20-29")
        .await
        .assert_status(416)
        .assert_header("content-range", &format!("bytes */{total}"))
        .assert_header_missing("cache-control");
}

/// The answer to a revalidation repeats the policy and the validators, so a browser that was told
/// "a year" keeps its copy for another year.
#[laravel::test]
async fn a_304_repeats_the_cache_policy_and_the_validators(app: Application) {
    let first = app.get(format!("/tiles/{TERRAIN}")).await;
    let etag = first.header("etag").expect("a tile file carries an ETag").to_owned();

    app.get(format!("/tiles/{TERRAIN}"))
        .header("if-none-match", &etag)
        .await
        .assert_status(304)
        .assert_header("cache-control", "public, max-age=31536000, immutable")
        .assert_header("etag", &etag)
        .assert_header_present("last-modified");
}

/// A refusal is not a year-long fact: a browser must not remember a 412, a 416 or a 404 for a
/// year, and the 416's text body is not an `application/octet-stream` file.
#[laravel::test]
async fn only_an_answer_with_the_file_or_its_confirmation_is_kept_for_a_year(app: Application) {
    let total = fixture(TERRAIN).len();

    let range_not_satisfiable = app
        .get(format!("/tiles/{TERRAIN}"))
        .header("range", format!("bytes={total}-"))
        .await;
    range_not_satisfiable
        .assert_status(416)
        .assert_header_missing("cache-control");
    assert_ne!(
        range_not_satisfiable.header("content-type"),
        Some("application/octet-stream"),
        "a 416 body is not a tile file"
    );

    app.get(format!("/tiles/{TERRAIN}"))
        .header("range", "bytes=0-99")
        .header("if-match", "\"an-older-file\"")
        .await
        .assert_status(412)
        .assert_header_missing("cache-control");

    app.get("/tiles/nothing-2026-12.pmtiles")
        .await
        .assert_not_found()
        .assert_header_missing("cache-control");
}

#[laravel::test]
async fn a_file_that_is_not_there_is_a_404(app: Application) {
    app.get("/tiles/nothing-2026-12.pmtiles").await.assert_not_found();
    app.get("/tiles/basemap-2026-12.pmtiles.gz").await.assert_not_found();
}

/// Every spelling of a way out of the tiles directory, plain and percent-encoded, twice encoded,
/// with backslashes, a hidden file, the build's scratch directory and the files next to it. Each
/// is a 404, and the body is never the file it aims at.
#[laravel::test]
async fn nothing_outside_the_tiles_directory_is_ever_sent(app: Application) {
    for path in [
        "../Cargo.toml",
        "../../Cargo.toml",
        "..%2fCargo.toml",
        "..%2F..%2FCargo.toml",
        "%2e%2e/Cargo.toml",
        "%2e%2e%2fCargo.toml",
        "%2E%2E%2F%2E%2E%2FCargo.toml",
        "%2e%2e%5cCargo.toml",
        "..%5cCargo.toml",
        "..\\Cargo.toml",
        "%252e%252e%252fCargo.toml",
        "....//Cargo.toml",
        "..;/Cargo.toml",
        "%2fetc%2fpasswd",
        "/etc/passwd",
        "//etc/passwd",
        "Cargo.toml",
        "..",
        "%2e%2e",
        ".",
        ".cache",
        ".cache/tools/pmtiles-1.31.2",
        ".env",
        ".hidden-2026-12.pmtiles",
        "terrain-2026-12.pmtiles%00.png",
        "terrain-2026-12.pmtiles%00",
        "terrain-2026-12.pmtiles/..%2fbasemap-2026-12.pmtiles",
        "terrain-2026-12.pmtiles/../Cargo.toml",
        "%ff%fe.pmtiles",
        "",
    ] {
        let response = app.get(format!("/tiles/{path}")).await;

        assert_eq!(response.status(), 404, "/tiles/{path}");
        assert!(
            !response.text().contains("[package]"),
            "/tiles/{path} leaked Cargo.toml"
        );
    }
}

/// A tiles directory with a regular file, a symlink out of it, a symlink within it and a
/// directory that is named like a tile file.
fn app_with_links() -> Application {
    let dir = scratch_dir("links");
    let outside = scratch_dir("outside");
    fs::write(outside.join("secret.txt"), "not for the web").unwrap();
    fs::write(dir.join("plain-2026-12.pmtiles"), "PMTiles-fixture").unwrap();
    fs::create_dir_all(dir.join("folder-2026-12.pmtiles")).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;

        symlink(outside.join("secret.txt"), dir.join("leak-2026-12.pmtiles")).unwrap();
        symlink(dir.join("plain-2026-12.pmtiles"), dir.join("same-2026-12.pmtiles")).unwrap();
    }

    app::testing::configure()
        .with_env("TILES_PATH", dir.to_str().unwrap())
        .create()
}

/// A new empty directory under `target/`, for each call: the tests run side by side, and each builds
/// its own application and so its own tiles directory.
fn scratch_dir(name: &str) -> PathBuf {
    static NEXT: AtomicUsize = AtomicUsize::new(0);

    let dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!(
        "tiles-{name}-{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

#[cfg(unix)]
#[laravel::test(app = app_with_links)]
async fn a_symlink_leading_out_of_the_directory_is_refused(app: Application) {
    let response = app.get("/tiles/leak-2026-12.pmtiles").await;

    response.assert_not_found();
    assert!(!response.text().contains("not for the web"));
}

#[cfg(unix)]
#[laravel::test(app = app_with_links)]
async fn a_symlink_that_stays_inside_the_directory_is_followed(app: Application) {
    app.get("/tiles/same-2026-12.pmtiles")
        .await
        .assert_ok()
        .assert_see("PMTiles-fixture");
}

#[laravel::test(app = app_with_links)]
async fn a_directory_is_not_a_tile_file(app: Application) {
    app.get("/tiles/folder-2026-12.pmtiles").await.assert_not_found();
}

#[laravel::test(app = app_with_links)]
async fn the_directory_comes_from_the_configuration(app: Application) {
    // `plain-2026-12.pmtiles` exists only in the directory this application was configured with.
    app.get("/tiles/plain-2026-12.pmtiles")
        .await
        .assert_ok()
        .assert_see("PMTiles-fixture");
    app.get(format!("/tiles/{TERRAIN}")).await.assert_not_found();
}

fn app_with_an_unversioned_file() -> Application {
    let dir = scratch_dir("unversioned");
    fs::write(dir.join("current.pmtiles"), "PMTiles-fixture").unwrap();

    app::testing::configure()
        .with_env("TILES_PATH", dir.to_str().unwrap())
        .create()
}

/// Without a version in the name the file may change under it, so a browser asks again.
#[laravel::test(app = app_with_an_unversioned_file)]
async fn a_file_without_a_version_is_revalidated_instead_of_kept_for_a_year(app: Application) {
    app.get("/tiles/current.pmtiles")
        .await
        .assert_ok()
        .assert_header("cache-control", "public, no-cache")
        .assert_header_present("etag");
    app.get("/tiles/current.pmtiles")
        .header("range", "bytes=0-6")
        .await
        .assert_status(206)
        .assert_header("cache-control", "public, no-cache");
}

fn app_with_a_missing_directory() -> Application {
    app::testing::configure()
        .with_env("TILES_PATH", "storage/no-such-tiles-directory")
        .create()
}

/// A checkout that never ran `make tiles` has no directory at all: a plain 404, not a 500.
#[laravel::test(app = app_with_a_missing_directory)]
async fn a_missing_tiles_directory_is_a_404(app: Application) {
    app.get(format!("/tiles/{TERRAIN}")).await.assert_not_found();
}
