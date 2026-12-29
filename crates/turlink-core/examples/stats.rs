//! Reads GPX files and prints what the core computes as JSON, one line per file.
//!
//!     cargo run -p turlink-core --example stats -- [--time] file.gpx [more.gpx ...]
//!
//! Each line is `{"path": ..., "ok": true, "stats": {...}}`, or
//! `{"path": ..., "ok": false, "code": "invalid_xml"}` for a file the core refuses. It exists for
//! the comparison with kart3d (`tests/core_vs_kart3d.test.mjs`) and for timing a big file by hand:
//! `--time` adds the milliseconds parsing and computing took, on standard error.

use serde_json::json;
use std::time::Instant;
use turlink_core::{compute_stats, parse_gpx};

fn main() {
    let mut show_time = false;
    let mut failed = false;
    for argument in std::env::args().skip(1) {
        if argument == "--time" {
            show_time = true;
            continue;
        }
        let bytes = match std::fs::read(&argument) {
            Ok(bytes) => bytes,
            Err(error) => {
                eprintln!("{argument}: {error}");
                failed = true;
                continue;
            }
        };
        let started = Instant::now();
        let parsed = parse_gpx(&bytes);
        let parse_ms = started.elapsed().as_secs_f64() * 1000.0;
        let line = match parsed {
            Ok(trip) => {
                let started = Instant::now();
                let stats = compute_stats(&trip);
                if show_time {
                    let stats_ms = started.elapsed().as_secs_f64() * 1000.0;
                    eprintln!("{argument}: parse {parse_ms:.1} ms, stats {stats_ms:.1} ms");
                }
                json!({ "path": argument, "ok": true, "stats": stats })
            }
            Err(error) => json!({ "path": argument, "ok": false, "code": error.code() }),
        };
        println!("{line}");
    }
    if failed {
        std::process::exit(1);
    }
}
