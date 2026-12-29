//! Times edits on a big track, against measuring it from scratch.
//!
//!     cargo run --release -p turlink-core --example edits -- [points]
//!
//! Makes a synthetic track of `points` fixes (100,000 by default: the most the viewer opens without
//! a warning), a second apart, walking with rests, heights wandering across the 3 m threshold. Then
//! prints, on standard error, how long a full measurement takes, and how long the editor takes to
//! make each kind of edit and measure the result, to take it back, and what the history holds.
//! The numbers in `tests/browser/big.spec.ts` come from here.
//! Debug builds are 10-30 times slower: run it with `--release`.

use std::time::Instant;
use turlink_core::{Editor, Op, Point, Segment, Trip, compute_stats};

/// A fixed random number generator (xorshift64*).
struct Random(u64);

impl Random {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }
    fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }
    fn signed(&mut self) -> f64 {
        (self.next() >> 11) as f64 / (1_u64 << 52) as f64 - 1.0
    }
}

fn track(count: usize) -> Trip {
    let mut random = Random(42);
    let (mut north, mut east, mut height, mut resting) = (0.0, 0.0, 1000.0, 0);
    let points = (0..count)
        .map(|second| {
            if resting > 0 {
                resting -= 1;
                north += random.signed();
            } else if random.below(400) == 0 {
                resting = 60 + random.below(120);
            } else {
                north += 1.2 + random.signed();
                east += random.signed();
            }
            height += random.signed() * 1.5;
            let mut point = Point::new(61.5 + north / 111_195.0, 8.8 + east / 52_900.0);
            point.ele = Some(height);
            point.time_ms = Some(1_000_000_000_000 + second as i64 * 1000);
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

/// Runs `edit` for `times` places spread over the track and reports the mean and worst time in ms of
/// the edit plus the measurement after it, and of taking it back plus measuring again.
fn time_edits(editor: &mut Editor, name: &str, times: usize, op: impl Fn(&Editor, usize) -> Op) {
    let n = editor.trip().segments[0].points.len();
    let (mut sum, mut worst, mut undo_sum, mut undo_worst) = (0.0, 0.0_f64, 0.0, 0.0_f64);
    for i in 0..times {
        let at = (i * 7919 + 13) % (n - 2) + 1;
        let started = Instant::now();
        editor.apply(op(editor, at)).expect("the edit is allowed");
        let _ = editor.stats();
        let took = milliseconds(started);
        sum += took;
        worst = worst.max(took);
        let started = Instant::now();
        editor.undo();
        let _ = editor.stats();
        let took = milliseconds(started);
        undo_sum += took;
        undo_worst = undo_worst.max(took);
    }
    let times = times as f64;
    eprintln!(
        "{name:>10}: edit and measure {:6.2} ms mean, {worst:6.2} worst; undo and measure {:6.2} mean, {undo_worst:6.2} worst",
        sum / times,
        undo_sum / times
    );
}

fn main() {
    let count = std::env::args()
        .nth(1)
        .and_then(|argument| argument.parse().ok())
        .unwrap_or(100_000);
    let trip = track(count);
    eprintln!("{count} points, {} bytes each", std::mem::size_of::<Point>());

    let started = Instant::now();
    let full = compute_stats(&trip);
    eprintln!("full measurement:  {:6.2} ms", milliseconds(started));
    let started = Instant::now();
    let mut editor = Editor::new(trip).expect("positions");
    eprintln!(
        "Editor::new:       {:6.2} ms (the measurement and what is kept)",
        milliseconds(started)
    );
    assert_eq!(editor.stats(), full);

    // Suggested fixes for GPS spikes: finding them (what every answer pays), and with spikes to measure.
    let started = Instant::now();
    let clean = turlink_core::find_spikes(editor.trip());
    eprintln!(
        "find_spikes:       {:6.2} ms ({} found)",
        milliseconds(started),
        clean.len()
    );
    let started = Instant::now();
    let none = editor.suggestions();
    eprintln!(
        "suggestions:       {:6.2} ms with {} of them",
        milliseconds(started),
        none.len()
    );
    for index in [count / 10, count / 4, count / 2, count * 3 / 4, count * 9 / 10] {
        let point = &editor.trip().segments[0].points[index];
        let (lon, lat) = (point.lon + 0.02, point.lat + 0.01);
        editor
            .apply(Op::Move {
                at: index,
                lon,
                lat,
                merge: false,
            })
            .unwrap();
    }
    let started = Instant::now();
    let some = editor.suggestions();
    eprintln!(
        "suggestions:       {:6.2} ms with {} of them (each one measured by removing and taking back)",
        milliseconds(started),
        some.len()
    );
    let started = Instant::now();
    editor.accept_all_suggestions().expect("there are some");
    let _ = editor.stats();
    eprintln!(
        "accept all:        {:6.2} ms (one step, and measure)",
        milliseconds(started)
    );
    editor.undo_all();
    assert_eq!(editor.stats(), full, "back to the original, with its numbers");

    let place = |editor: &Editor, at: usize| {
        let point = &editor.trip().segments[0].points[at];
        (point.lon, point.lat)
    };
    time_edits(&mut editor, "move", 200, |editor, at| {
        let (lon, lat) = place(editor, at);
        Op::Move {
            at,
            lon: lon + 0.0001,
            lat,
            merge: false,
        }
    });
    time_edits(&mut editor, "insert", 200, |editor, at| {
        let (lon, lat) = place(editor, at);
        Op::Insert {
            after: at,
            lon: lon + 0.00001,
            lat,
        }
    });
    time_edits(&mut editor, "delete", 200, |_, at| Op::Delete { at });
    // Splitting somewhere in the middle of a timed track costs the new tail's memory and the head's pause search; the
    // merge that takes it away again is timed from a split trip (the time is of the merge and the measurement).
    time_edits(&mut editor, "split", 20, |_, at| Op::Split { at });
    time_edits(&mut editor, "append", 200, |editor, _| {
        let point = editor.trip().segments[0].points.last().expect("a point");
        Op::Append {
            at: editor.trip().segments[0].points.len(),
            lon: point.lon + 0.0001,
            lat: point.lat,
            ele: Some(1000.0),
        }
    });
    editor.apply(Op::Split { at: count / 2 }).expect("a split");
    let _ = editor.stats();
    let started = Instant::now();
    editor.apply(Op::Merge { at: count / 2 }).expect("a merge");
    let _ = editor.stats();
    eprintln!(
        "merge:             {:6.2} ms (two halves into one, and measure)",
        milliseconds(started)
    );
    editor.undo();
    editor.undo();
    time_edits(&mut editor, "trim start", 20, |_, at| Op::TrimStart {
        at: at % (count / 2) + 1,
    });
    time_edits(&mut editor, "trim end", 20, |_, at| Op::TrimEnd {
        at: at % (count / 2) + count / 2 - 2,
    });

    // History: a thousand moves, then what it holds.
    for i in 0..1000 {
        let at = (i * 7919 + 13) % (count - 2) + 1;
        let (lon, lat) = place(&editor, at);
        editor
            .apply(Op::Move {
                at,
                lon: lon + 0.0001,
                lat,
                merge: false,
            })
            .unwrap();
    }
    let started = Instant::now();
    editor.stats();
    eprintln!(
        "after 1000 steps:  {:6.2} ms to measure; the history holds {} points ({} KB)",
        milliseconds(started),
        editor.history_points(),
        editor.history_points() * std::mem::size_of::<Point>() / 1024
    );
    let started = Instant::now();
    editor.undo_all();
    let _ = editor.stats();
    eprintln!("undo all 1000:     {:6.2} ms (and measure)", milliseconds(started));
    assert_eq!(editor.stats(), full, "back to the original, with its numbers");
}
