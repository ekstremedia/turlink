//! Helpers shared by the integration tests: the committed fixtures and small GPX builders.
//!
//! The fixtures are the synthetic files `npm run fixtures` writes and commits (`tests/fixtures/gpx`,
//! `tests/fixtures/manifest.json`); reading them needs neither Node nor a build step. `big`, `big-spiked` and
//! `over-limit` are git-ignored and generated on demand, so the tests that need a big file build one in memory instead.
#![allow(dead_code)] // each test file uses some of these

use serde_json::Value;
use std::path::PathBuf;
use turlink_core::{Trip, TripStats, compute_stats, parse_gpx};

/// The repository root: two levels above this crate.
pub fn repository() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

/// The bytes of a committed fixture by its manifest name (`meridian-line`, `jotunheimen`, ...).
pub fn fixture(name: &str) -> Vec<u8> {
    let path = manifest()["fixtures"][name]["path"]
        .as_str()
        .unwrap_or_else(|| panic!("no fixture {name}"))
        .to_owned();
    std::fs::read(repository().join(path)).unwrap_or_else(|error| panic!("cannot read fixture {name}: {error}"))
}

/// `tests/fixtures/manifest.json`: what is known to be true of every fixture.
pub fn manifest() -> Value {
    let text = std::fs::read_to_string(repository().join("tests/fixtures/manifest.json")).expect("manifest.json");
    serde_json::from_str(&text).expect("manifest.json is JSON")
}

/// Writes `wanted` to `path` when there is no file there, and when there is one says whether it holds the same text. A file that
/// differs is left as it is: the cases files the clients copy (`tests/cases/*.json`) are decisions somebody must see.
pub fn write_or_check(path: &std::path::Path, wanted: &str) -> Result<(), String> {
    match std::fs::read_to_string(path) {
        Ok(held) if held == wanted => Ok(()),
        Ok(_) => Err(format!(
            "{} differs from what the code computes. A case is a decision, so this test never rewrites it: if the change \
             is meant, delete the file and run the test again to write it, then copy it to the Android app's tests.",
            path.display()
        )),
        Err(_) => {
            std::fs::create_dir_all(path.parent().expect("a folder")).map_err(|error| error.to_string())?;
            std::fs::write(path, wanted).map_err(|error| error.to_string())
        }
    }
}

/// Parses text that must be valid.
pub fn parse(text: &str) -> Trip {
    parse_gpx(text.as_bytes()).unwrap_or_else(|error| panic!("{error}\n{text}"))
}

/// Parses and computes text that must be valid.
pub fn stats_of(text: &str) -> TripStats {
    compute_stats(&parse(text))
}

/// A GPX document around `body`, with the default namespace and the Garmin v2 prefix declared.
pub fn gpx(body: &str) -> String {
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="test" xmlns="http://www.topografix.com/GPX/1/1" xmlns:gpxtpx="http://www.garmin.com/xmlschemas/TrackPointExtension/v2">
{body}
</gpx>"#
    )
}

/// `<trk>` with one `<trkseg>` per list of point elements.
pub fn track(segments: &[&[String]]) -> String {
    let segments: String = segments
        .iter()
        .map(|points| format!("<trkseg>{}</trkseg>", points.concat()))
        .collect();
    gpx(&format!("<trk>{segments}</trk>"))
}

/// The time `second` seconds after 06:30:00 on 2026-07-04 (under 17 hours), as GPX writes it.
pub fn clock(second: i64) -> String {
    let total = 6 * 3600 + 30 * 60 + second;
    format!(
        "2026-07-04T{:02}:{:02}:{:02}Z",
        total / 3600,
        total / 60 % 60,
        total % 60
    )
}

/// A `<trkpt>`. `north_m` metres north of 61.5 N on the 8.8 E meridian (111,195 m to a degree, to
/// the metre), a height, and a time in seconds after the start, each optional.
pub fn point(north_m: f64, ele: Option<f64>, second: Option<i64>) -> String {
    format!("<trkpt {}>{}</trkpt>", position(north_m), details(ele, second))
}

/// The `lat` and `lon` attributes of a point `north_m` metres north of 61.5 N.
pub fn position(north_m: f64) -> String {
    format!(r#"lat="{:.7}" lon="8.8""#, 61.5 + north_m / 111_195.0)
}

/// The `<ele>` and `<time>` children of a point.
pub fn details(ele: Option<f64>, second: Option<i64>) -> String {
    let ele = ele.map(|ele| format!("<ele>{ele}</ele>")).unwrap_or_default();
    let time = second
        .map(|second| format!("<time>{}</time>", clock(second)))
        .unwrap_or_default();
    format!("{ele}{time}")
}

/// One tiny hand-checkable walk: `heights.len()` points every `step_m` metres due north, one every
/// 10 seconds, with the given heights.
pub fn ramp(step_m: f64, heights: &[f64]) -> String {
    let points: Vec<String> = heights
        .iter()
        .enumerate()
        .map(|(i, &ele)| point(i as f64 * step_m, Some(ele), Some(i as i64 * 10)))
        .collect();
    track(&[&points])
}
