//! Times writing a big track as GPX, and reading what was written.
//!
//!     cargo run --release -p turlink-core --example export -- [points] [plain]
//!
//! Makes a synthetic track of `points` fixes (100,000 by default: the most the viewer opens without a warning), a
//! second apart, with heights, heart rate and a few moved and inserted points, then prints on standard error how long
//! `write_gpx` takes, how big the file is, how long it takes to read it again, and that the two trips are equal.
//! Debug builds are 10-30 times slower: run it with `--release`.

use std::time::Instant;
use turlink_core::{Marks, Point, Segment, Trip, parse_gpx, write_gpx};

/// A fixed random number generator (xorshift64*).
struct Random(u64);

impl Random {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }
    fn signed(&mut self) -> f64 {
        (self.next() >> 11) as f64 / (1_u64 << 52) as f64 - 1.0
    }
}

/// A trip of `count` points the way a recorder writes them: six decimals, whole seconds, a height and a pulse.
fn track(count: usize, with_pulse: bool) -> Trip {
    let mut random = Random(7);
    let (mut north, mut east, mut height) = (0.0_f64, 0.0_f64, 1000.0_f64);
    let points = (0..count)
        .map(|second| {
            north += 1.2 + random.signed();
            east += random.signed();
            height += random.signed() * 1.5;
            let round = |value: f64| (value * 1e6).round() / 1e6;
            let mut point = Point::new(round(61.5 + north / 111_195.0), round(8.8 + east / 52_900.0));
            point.ele = Some((height * 10.0).round() / 10.0);
            point.time_ms = Some(1_800_000_000_000 + second as i64 * 1000);
            point.hr = with_pulse.then_some(100 + (second % 90) as u16);
            // Every thousandth point was moved, every thousandth and a half inserted: marks to write.
            if second % 1000 == 500 {
                point.marks = Marks::MOVED;
            }
            if second % 1500 == 0 && second > 0 {
                point.marks = Marks::INSERTED;
                point.time_ms = None;
                point.hr = None;
            }
            point
        })
        .collect();
    Trip {
        segments: vec![Segment { points }],
        ..Trip::default()
    }
}

fn milliseconds(started: Instant) -> f64 {
    started.elapsed().as_secs_f64() * 1000.0
}

fn main() {
    let count = std::env::args()
        .nth(1)
        .and_then(|value| value.parse().ok())
        .unwrap_or(100_000);
    // `plain` as the second argument leaves the heart rate out: heights and times only, as the big fixture has them.
    let with_pulse = std::env::args().nth(2).as_deref() != Some("plain");
    let trip = track(count, with_pulse);

    // Best of five: the first write also pays for the page faults of the new allocation.
    let mut text = String::new();
    let mut best = f64::MAX;
    for _ in 0..5 {
        let started = Instant::now();
        text = write_gpx(&trip);
        best = best.min(milliseconds(started));
    }
    eprintln!("write  {count} points: {best:8.1} ms, {} bytes", text.len());

    let mut best = f64::MAX;
    let mut again = None;
    for _ in 0..5 {
        let started = Instant::now();
        again = Some(parse_gpx(text.as_bytes()).expect("the file reads again"));
        best = best.min(milliseconds(started));
    }
    eprintln!("read   {count} points: {best:8.1} ms");
    eprintln!("round trip equal: {}", again.as_ref() == Some(&trip));
}
