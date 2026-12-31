//! Old trips on the map: the ghost lines and the heatmap (`docs/app-api.md`, "Old trips on the map"; the handlers are
//! `src/http/handlers/api/{trip_lines,trip_heat}.rs`, the cells `src/models/trip_cell.rs`, the grid
//! `turlink_core::cells`). What a friend sees of them is cut by the policy and is in `tests/sharing.rs`; this file
//! is the account's own trips: the view, the limits, the counts, and the life of a trip's cells.
//!
//! Every route is mounted twice, so each test is one table run against both mounts (`support::people::MOUNTS`).

mod support;

use laravel::db;
use laravel::testing::prelude::*;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use support::people::*;
use turlink_core::Fix;
use turlink_core::cells::{Cell, cell_of, cells_of, centre, exponent_for_zoom};

/// A trip made of `points` `(lat, lon, starts_a_segment)`, one every five seconds from `started_at_ms`, ended an
/// hour after it began. Returns its `uuid`.
async fn trip_through(site: &Site<'_>, who: &Person, started_at_ms: i64, points: &[(f64, f64, bool)]) -> String {
    let uuid = running_trip_through(site, who, started_at_ms, points).await;
    site.patch(
        who,
        &format!("/trips/{uuid}"),
        json!({ "ended_at_ms": started_at_ms + 3_600_000 }),
    )
    .await
    .assert_ok();

    uuid
}

async fn running_trip_through(
    site: &Site<'_>,
    who: &Person,
    started_at_ms: i64,
    points: &[(f64, f64, bool)],
) -> String {
    let uuid = laravel::str::uuid().to_string();
    site.put(
        who,
        &format!("/trips/{uuid}"),
        json!({ "started_at_ms": started_at_ms }),
    )
    .await
    .assert_status(201);
    for (batch, chunk) in points.chunks(500).enumerate() {
        let body: Vec<Value> = chunk
            .iter()
            .enumerate()
            .map(|(at, (lat, lon, starts))| {
                let seq = batch * 500 + at;
                json!({ "seq": seq, "t": started_at_ms + seq as i64 * 5_000, "lat": lat, "lon": lon, "new_segment": starts })
            })
            .collect();
        site.post(who, &format!("/trips/{uuid}/points"), json!({ "points": body }))
            .await
            .assert_ok();
    }

    uuid
}

/// `count` points north from `(lat, lon)`, `step` degrees apart.
fn north(lat: f64, lon: f64, step: f64, count: usize) -> Vec<(f64, f64, bool)> {
    (0..count).map(|i| (lat + step * i as f64, lon, false)).collect()
}

fn fixes_of(points: &[(f64, f64, bool)]) -> Vec<Fix> {
    points
        .iter()
        .map(|(lat, lon, starts)| Fix {
            lat: *lat,
            lon: *lon,
            ele: None,
            time_ms: 0,
            new_segment: *starts,
        })
        .collect()
}

const VIEW: &str = "bbox=9.0,59.0,11.0,61.0";

/// A view of the heat that a map at zoom 14 can show (at most 64 tiles of that zoom a side, `cells::MAX_VIEW_TILES`),
/// holding the walks of the tests below: `VIEW` is two degrees wide, which is 91 tiles at zoom 14.
const NEAR: &str = "bbox=9.9,59.95,10.4,60.2";

// ---------------------------------------------------------------------------------------------
// Ghost lines
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn the_lines_of_my_old_trips_inside_a_view_newest_first_as_geojson(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let mari = site.person("mari").await?;
        // Three trips in the view, one far away, one that is still being recorded and one that only crosses it.
        let oldest = trip_through(&site, &mari, T0, &north(60.0, 10.0, 0.0005, 40)).await;
        let middle = trip_through(&site, &mari, T0 + 86_400_000, &north(60.0, 10.1, 0.0005, 40)).await;
        let newest = trip_through(&site, &mari, T0 + 2 * 86_400_000, &north(60.0, 10.2, 0.0005, 40)).await;
        let far = trip_through(&site, &mari, T0 + 3 * 86_400_000, &north(65.0, 10.0, 0.0005, 40)).await;
        let running = running_trip_through(&site, &mari, T0 + 4 * 86_400_000, &north(60.0, 10.3, 0.0005, 40)).await;
        // Its two vertices are outside the view and its line goes through it: a trip that crosses is in.
        let crossing = trip_through(
            &site,
            &mari,
            T0 + 5 * 86_400_000,
            &[(59.5, 8.0, false), (59.5, 12.0, false)],
        )
        .await;

        let lines = site.get(&mari, &format!("/trips/lines?{VIEW}")).await;
        lines.assert_ok();
        assert_private(&lines, "lines");
        let json = lines.json();
        assert_eq!(json["type"], "FeatureCollection");
        assert_eq!(json["truncated"], false);
        assert!(json["server_time"].as_str().is_some_and(|at| at.ends_with('Z')));
        let uuids: Vec<&str> = json["features"]
            .as_array()
            .unwrap()
            .iter()
            .map(|f| f["properties"]["uuid"].as_str().unwrap())
            .collect();
        assert_eq!(
            uuids,
            [crossing.as_str(), newest.as_str(), middle.as_str(), oldest.as_str()],
            "{mount:?}: newest first, in the view only"
        );
        assert!(!uuids.contains(&far.as_str()) && !uuids.contains(&running.as_str()));

        let feature = &json["features"][3];
        assert_eq!(feature["type"], "Feature");
        assert_eq!(feature["geometry"]["type"], "MultiLineString");
        assert_eq!(feature["properties"]["started_at_ms"], T0);
        assert!(
            feature["properties"]["name"].is_string(),
            "the trip has been named: {feature}"
        );
        let distance = feature["properties"]["distance_m"].as_f64().unwrap();
        assert!((distance - 39.0 * 0.0005 * 111_194.93).abs() < 1.0, "{distance}");
        assert!(
            feature.get("owner").is_none()
                && feature["properties"].get("owner_name").is_none()
                && feature["properties"].get("owner_username").is_none(),
            "an own trip says whose it is by saying nothing"
        );
        let coordinates = feature["geometry"]["coordinates"].as_array().unwrap();
        assert_eq!(coordinates.len(), 1, "one LineString for the one segment");
        assert_eq!(
            coordinates[0].as_array().unwrap().first(),
            Some(&json!([10.0, 60.0])),
            "[lon, lat]"
        );

        // A view beside the trips: nothing.
        let none = site.get(&mari, "/trips/lines?bbox=20,50,21,51").await.json();
        assert_eq!(none["features"], json!([]));
        assert_eq!(none["truncated"], false);
    }

    Ok(())
}

#[laravel::test]
async fn a_break_is_a_line_of_its_own_and_the_limit_cuts_the_oldest(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let mari = site.person("mari").await?;
        let mut points = north(60.0, 10.0, 0.0005, 20);
        points.extend(
            north(60.1, 10.0, 0.0005, 20)
                .into_iter()
                .enumerate()
                .map(|(i, (lat, lon, _))| (lat, lon, i == 0)),
        );
        let broken = trip_through(&site, &mari, T0, &points).await;
        let mut made = vec![broken.clone()];
        for day in 1..=4 {
            made.push(trip_through(&site, &mari, T0 + day * 86_400_000, &north(60.0, 10.5, 0.0005, 10)).await);
        }

        let all = site.get(&mari, &format!("/trips/lines?{VIEW}")).await.json();
        let oldest = all["features"].as_array().unwrap().last().unwrap().clone();
        assert_eq!(oldest["properties"]["uuid"], broken.as_str());
        assert_eq!(
            oldest["geometry"]["coordinates"].as_array().unwrap().len(),
            2,
            "one line for each segment, none across the break"
        );

        let some = site.get(&mari, &format!("/trips/lines?{VIEW}&limit=2")).await.json();
        assert_eq!(some["features"].as_array().unwrap().len(), 2);
        assert_eq!(some["truncated"], true);
        assert_eq!(some["features"][0]["properties"]["uuid"], made[4].as_str());
        let exactly = site.get(&mari, &format!("/trips/lines?{VIEW}&limit=5")).await.json();
        assert_eq!(exactly["features"].as_array().unwrap().len(), 5);
        assert_eq!(exactly["truncated"], false, "nothing was left out");
    }

    Ok(())
}

#[laravel::test]
async fn heat_lines_keep_the_same_shape_and_counts_at_every_zoom(app: Application) -> laravel::Result<()> {
    let now: laravel::time::Timestamp = "2026-12-29T12:00:00Z".parse().unwrap();
    app.travel_to(now.in_tz("UTC").unwrap());
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let mari = site.person("mari").await?;
        let points = [
            (60.0, 10.0, false),
            (60.001, 10.003, false),
            (60.0, 10.005, false),
            (60.01, 10.0, true),
            (60.011, 10.001, false),
        ];
        let first = trip_through(&site, &mari, T0, &points).await;
        let second = trip_through(&site, &mari, T0 + 86400000, &points).await;
        running_trip_through(&site, &mari, T0, &points).await;
        for (uuid, name) in [(&first, "Birch"), (&second, "Pine")] {
            site.patch(&mari, &format!("/trips/{uuid}"), json!({"name": name}))
                .await
                .assert_ok();
        }
        let mut previous = None;
        for zoom in [9, 10, 11, 12, 13, 14] {
            let reply = site.get(&mari, &format!("/trips/heat?{NEAR}&z={zoom}&lines=1")).await;
            reply.assert_ok();
            assert_private(&reply, "heat lines");
            let trails = reply.json()["trails"].clone();
            assert_eq!(trails[0]["walks"][0]["uuid"], second);
            assert_eq!(trails[0]["walks"][1]["uuid"], first);
            assert_eq!(
                trails[0]["parts"],
                json!([
                    {"n": 2, "line": [[10.0,60.0],[10.003,60.001],[10.005,60.0]]},
                    {"n": 2, "line": [[10.0,60.01],[10.001,60.011]]}
                ])
            );
            if let Some(before) = previous {
                assert_eq!(trails, before);
            } else {
                let mut body = reply.json();
                body["trails"][0]["walks"][0]["uuid"] = json!("10000000-0000-4000-8000-000000000002");
                body["trails"][0]["walks"][1]["uuid"] = json!("10000000-0000-4000-8000-000000000001");
                support::answers::check("heat-lines", body);
            }
            previous = Some(trails);
        }
        site.get(&mari, &format!("/trips/heat?{NEAR}&z=12&lines=bad"))
            .await
            .assert_status(422);
    }
    Ok(())
}

#[laravel::test]
async fn a_close_bend_is_rounded_at_every_zoom_only_on_the_heatmap(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let mari = site.person("mari").await?;
        let points = [(60., 10., false), (60., 10.001, false), (60.0005, 10.001, false)];
        trip_through(&site, &mari, T0, &points).await;
        let mut previous = None;
        for zoom in [9, 14] {
            let reply = site.get(&mari, &format!("/trips/heat?{NEAR}&z={zoom}&lines=1")).await;
            reply.assert_ok();
            let parts = reply.json()["trails"][0]["parts"].clone();
            let line = parts[0]["line"].as_array().unwrap();
            assert_eq!(parts[0]["n"], 1);
            assert_eq!(line.first(), Some(&json!([10., 60.])));
            assert_eq!(line.last(), Some(&json!([10.001, 60.0005])));
            assert!(line.len() > 3 && !line.contains(&json!([10.001, 60.])));
            if let Some(before) = previous {
                assert_eq!(parts, before);
            }
            previous = Some(parts);
        }
        let tracks = site.get(&mari, &format!("/trips/lines?{NEAR}")).await;
        tracks.assert_ok();
        assert_eq!(
            tracks.json()["features"][0]["geometry"]["coordinates"][0],
            json!([[10., 60.], [10.001, 60.], [10.001, 60.0005]])
        );
    }
    Ok(())
}

#[laravel::test]
async fn heat_keeps_every_walk_on_a_popular_path_or_refuses_the_view(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let mari = site.person("mari").await?;
        let id = mari.id();
        for count in [2500, 7501] {
            db::query!(
                "WITH walks AS (
                    INSERT INTO trips (uuid,user_id,started_at,ended_at,point_count,west,south,east,north,created_at,updated_at)
                    SELECT gen_random_uuid(),{id},now(),now(),2,10,60,10.01,60.01,now(),now()
                    FROM generate_series(1,{count}) RETURNING id
                 ) INSERT INTO trip_lines (trip_id,line)
                    SELECT id,ST_GeomFromText('MULTILINESTRING((10 60,10.01 60.01))',4326) FROM walks"
            )
            .insert()
            .await?;
            let reply = site.get(&mari, &format!("/trips/heat?{NEAR}&z=12&lines=1")).await;
            if count == 2500 {
                reply.assert_ok();
                let body = reply.json();
                assert_eq!(body["trails"].as_array().unwrap().len(), 1);
                assert_eq!(body["trails"][0]["walks"].as_array().unwrap().len(), 2500);
                assert_eq!(
                    body["trails"][0]["parts"],
                    json!([{"n":12,"line":[[10.,60.],[10.01,60.01]]}])
                );
            } else {
                reply.assert_status(422);
                assert_eq!(reply.json()["errors"]["bbox"], json!(["api.error.out_of_range"]));
            }
        }
    }
    Ok(())
}

#[laravel::test]
async fn a_view_that_is_wrong_is_refused_with_a_key(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let mari = site.person("mari").await?;
        let bbox_cases = [
            ("", "api.error.required"),
            // An empty value is no value, as everywhere in the framework's query: the key is `required`.
            ("bbox=", "api.error.required"),
            ("bbox=1,2,3", "api.error.invalid"),
            ("bbox=1,2,3,4,5", "api.error.invalid"),
            ("bbox=a,b,c,d", "api.error.invalid"),
            ("bbox=11,59,10,61", "api.error.invalid"),
            ("bbox=10,59,10,61", "api.error.invalid"),
            ("bbox=10,61,11,59", "api.error.invalid"),
            ("bbox=-181,59,10,61", "api.error.invalid"),
            ("bbox=9,-91,10,61", "api.error.invalid"),
            ("bbox=9,59,181,61", "api.error.invalid"),
            ("bbox=9,59,10,91", "api.error.invalid"),
            ("bbox=NaN,59,10,61", "api.error.invalid"),
            ("bbox=inf,59,10,61", "api.error.invalid"),
        ];
        for (query, key) in bbox_cases {
            for route in [format!("/trips/lines?{query}"), format!("/trips/heat?{query}&z=10")] {
                let refused = site.get(&mari, &route).await;
                assert_refused(&refused, "bbox", key, mount.tag());
            }
        }
        for (query, key) in [
            ("limit=0", "api.error.out_of_range"),
            ("limit=201", "api.error.out_of_range"),
            ("limit=x", "api.error.invalid"),
            ("limit=1.5", "api.error.invalid"),
        ] {
            assert_refused(
                &site.get(&mari, &format!("/trips/lines?{VIEW}&{query}")).await,
                "limit",
                key,
                query,
            );
        }
        for value in ["2", "yes", "x"] {
            assert_refused(
                &site.get(&mari, &format!("/trips/lines?{VIEW}&friends={value}")).await,
                "friends",
                "api.error.invalid",
                value,
            );
        }
        for value in ["0", "1", "true", "false"] {
            site.get(&mari, &format!("/trips/lines?{VIEW}&friends={value}"))
                .await
                .assert_ok();
        }
        let z_cases = [
            ("", "api.error.required"),
            ("&z=-1", "api.error.out_of_range"),
            ("&z=23", "api.error.out_of_range"),
            ("&z=x", "api.error.invalid"),
            ("&z=1.5", "api.error.invalid"),
        ];
        for (query, key) in z_cases {
            assert_refused(
                &site.get(&mari, &format!("/trips/heat?{NEAR}{query}")).await,
                "z",
                key,
                query,
            );
        }
        // The edges of the zoom: the whole of a view that fits at 0, and a few tiles at 22.
        site.get(&mari, &format!("/trips/heat?{NEAR}&z=0")).await.assert_ok();
        site.get(&mari, "/trips/heat?bbox=10.0,60.0,10.001,60.001&z=22")
            .await
            .assert_ok();
        // Several wrong at once: the first, and all of them in `errors`.
        let both = site.get(&mari, "/trips/heat?bbox=1&z=99").await;
        assert_eq!(both.status().as_u16(), 422);
        assert_eq!(both.json()["errors"].as_object().unwrap().len(), 2);
    }

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// The heatmap
// ---------------------------------------------------------------------------------------------

/// The cells a heat answer holds, by the cell each centre is in at `exponent`, with their counts.
fn heat_cells(answer: &Value, exponent: u32) -> BTreeMap<Cell, u64> {
    let cells = &answer["cells"];
    let (lons, lats, counts) = (
        cells["lon"].as_array().unwrap(),
        cells["lat"].as_array().unwrap(),
        cells["n"].as_array().unwrap(),
    );
    assert!(
        lons.len() == lats.len() && lats.len() == counts.len(),
        "three arrays as long as one another"
    );

    (0..lons.len())
        .map(|i| {
            (
                cell_of(lats[i].as_f64().unwrap(), lons[i].as_f64().unwrap()).at(exponent),
                counts[i].as_u64().unwrap(),
            )
        })
        .collect()
}

/// What each zoom must say of trips made of `paths`: for every cell of the zoom's size, how many **trips** went
/// through it, worked out from the finest cells with no help from the stored levels.
fn expected_counts(paths: &[&[(f64, f64, bool)]], zoom: u32) -> BTreeMap<Cell, u64> {
    let exponent = exponent_for_zoom(zoom);
    let mut counts = BTreeMap::new();
    for path in paths {
        let mut cells: Vec<Cell> = cells_of(&fixes_of(path))
            .into_iter()
            .map(|cell| cell.at(exponent))
            .collect();
        cells.sort_unstable();
        cells.dedup();
        for cell in cells {
            *counts.entry(cell).or_insert(0) += 1;
        }
    }

    counts
}

#[laravel::test]
async fn the_heat_of_every_zoom_counts_trips_in_each_cell_and_never_a_sum_of_finer_counts(
    app: Application,
) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let mari = site.person("mari").await?;
        // Two walks of 1 km that share a line and part ways, and one on its own near them.
        let shared = north(60.0, 10.0, 0.00009, 100);
        let wanders: Vec<(f64, f64, bool)> = shared
            .iter()
            .enumerate()
            .map(|(i, (lat, lon, _))| (*lat, *lon + if i > 50 { 0.002 } else { 0.0 }, false))
            .collect();
        let aside = north(60.05, 10.3, 0.0001, 60);
        for (at, path) in [&shared, &wanders, &aside].into_iter().enumerate() {
            trip_through(&site, &mari, T0 + at as i64 * 86_400_000, path).await;
        }
        let paths: [&[(f64, f64, bool)]; 3] = [&shared, &wanders, &aside];

        // Zoom 14 and finer all have the finest cells; the view `NEAR` is as wide as a map may be at 14.
        for zoom in [14, 13, 12, 11, 10, 9, 8, 7, 5, 3, 0] {
            let answer = site.get(&mari, &format!("/trips/heat?{NEAR}&z={zoom}")).await;
            answer.assert_ok();
            assert_private(&answer, "heat");
            let json = answer.json();
            let exponent = exponent_for_zoom(zoom);
            assert_eq!(
                json["cell_m"].as_f64().unwrap(),
                50.0 * f64::from(1_u32 << exponent),
                "z={zoom}"
            );
            assert!(json["server_time"].is_string());
            assert_eq!(
                heat_cells(&json, exponent),
                expected_counts(&paths, zoom),
                "{mount:?} z={zoom}"
            );
        }

        // At the finest zoom the shared line is warmer than the line walked once.
        let finest = site.get(&mari, &format!("/trips/heat?{NEAR}&z=14")).await.json();
        let counts = heat_cells(&finest, 0);
        assert_eq!(counts.values().copied().max(), Some(2));
        assert!(counts.values().any(|n| *n == 1));
        // And in a coarse cell holding many fine ones the count is of trips, never more than the trips there are.
        let coarse = site.get(&mari, &format!("/trips/heat?{NEAR}&z=8")).await.json();
        assert!(
            coarse["cells"]["n"]
                .as_array()
                .unwrap()
                .iter()
                .all(|n| n.as_u64().unwrap() <= 3)
        );
        // The cell's centre is where the contract says: the middle of the cell, not a corner, to five decimals.
        let one = site
            .get(&mari, "/trips/heat?bbox=10.29,60.049,10.31,60.0505&z=14")
            .await
            .json();
        let (lat, lon) = (
            one["cells"]["lat"][0].as_f64().unwrap(),
            one["cells"]["lon"][0].as_f64().unwrap(),
        );
        let (middle_lat, middle_lon) = centre(cell_of(lat, lon), 0);
        assert!(
            (middle_lat - lat).abs() < 1e-5 && (middle_lon - lon).abs() < 1e-5,
            "{lat},{lon} {middle_lat},{middle_lon}"
        );
    }

    Ok(())
}

#[laravel::test]
async fn a_view_that_cuts_a_coarse_cell_in_two_counts_every_trip_of_the_whole_cell(
    app: Application,
) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let mari = site.person("mari").await?;
        let shared = north(60.0, 10.0, 0.00009, 100);
        let wanders: Vec<(f64, f64, bool)> = shared
            .iter()
            .enumerate()
            .map(|(i, (lat, lon, _))| (*lat, *lon + if i > 50 { 0.002 } else { 0.0 }, false))
            .collect();
        for (at, path) in [&shared, &wanders].into_iter().enumerate() {
            trip_through(&site, &mari, T0 + at as i64 * 86_400_000, path).await;
        }
        let paths: [&[(f64, f64, bool)]; 2] = [&shared, &wanders];

        // A thin view through the middle of both walks: its edges fall inside coarse cells at every size above 50 m,
        // and a cell at the edge still counts the trips of its whole area, not only of the part the view holds.
        let bbox = [9.9998, 60.003, 10.0012, 60.006];
        for zoom in [14, 13, 12, 11, 10, 9, 8, 6] {
            let json = site
                .get(
                    &mari,
                    &format!(
                        "/trips/heat?bbox={},{},{},{}&z={zoom}",
                        bbox[0], bbox[1], bbox[2], bbox[3]
                    ),
                )
                .await
                .json();
            let exponent = exponent_for_zoom(zoom);
            let (south_west, north_east) = turlink_core::cells::span(bbox, exponent);
            let expected: BTreeMap<Cell, u64> = expected_counts(&paths, zoom)
                .into_iter()
                .filter(|(cell, _)| {
                    (south_west.x..=north_east.x).contains(&cell.x) && (south_west.y..=north_east.y).contains(&cell.y)
                })
                .collect();
            assert!(!expected.is_empty());
            assert_eq!(heat_cells(&json, exponent), expected, "{mount:?} z={zoom}");
        }
    }

    Ok(())
}

/// What a heat answer must be for trips through `paths` in `bbox` at `zoom` when an answer holds at most `max_cells`:
/// the exponent of the finest size that fits and its cells with their counts of distinct trips, an edge cell counting
/// its whole area. Worked out from the walks' own finest cells, with no help from the stored levels or the model.
fn expected_heat(
    paths: &[&[(f64, f64, bool)]],
    bbox: [f64; 4],
    zoom: u32,
    max_cells: usize,
) -> (u32, BTreeMap<Cell, u64>) {
    let first = exponent_for_zoom(zoom);
    let at = |exponent: u32| {
        let (south_west, north_east) = turlink_core::cells::span(bbox, exponent);
        let mut counts = BTreeMap::new();
        for path in paths {
            let mut cells: Vec<Cell> = cells_of(&fixes_of(path))
                .into_iter()
                .map(|cell| cell.at(exponent))
                .filter(|cell| {
                    (south_west.x..=north_east.x).contains(&cell.x) && (south_west.y..=north_east.y).contains(&cell.y)
                })
                .collect();
            cells.sort_unstable();
            cells.dedup();
            for cell in cells {
                *counts.entry(cell).or_insert(0) += 1;
            }
        }
        counts
    };
    let exponent = (first..=13)
        .find(|exponent| at(*exponent).len() <= max_cells)
        .unwrap_or(13);

    (exponent, at(exponent))
}

/// The cells of a model answer, by the cell each centre is in at `exponent`.
fn model_cells(heat: &app::models::Heat, exponent: u32) -> BTreeMap<Cell, u64> {
    (0..heat.n.len())
        .map(|at| (cell_of(heat.lat[at], heat.lon[at]).at(exponent), heat.n[at] as u64))
        .collect()
}

#[laravel::test]
async fn a_heat_answered_one_two_three_or_four_doublings_up_is_the_same_by_every_path(
    app: Application,
) -> laravel::Result<()> {
    use app::models::{Limits, heat_within};

    let site = Site::on(&app, Mount::Api);
    let mari = site.person("mari").await?;
    // A walk of 3 km and a second that parts from it halfway: the cells are 2 in places and 1 in others.
    let shared = north(60.0, 10.0, 0.00009, 300);
    let wanders: Vec<(f64, f64, bool)> = shared
        .iter()
        .enumerate()
        .map(|(i, (lat, lon, _))| (*lat, *lon + if i > 150 { 0.002 } else { 0.0 }, false))
        .collect();
    trip_through(&site, &mari, T0, &shared).await;
    trip_through(&site, &mari, T0 + 86_400_000, &wanders).await;
    let paths: [&[(f64, f64, bool)]; 2] = [&shared, &wanders];

    // A view with its edges inside coarse cells, at the finest zoom: size 0 is the first, and the answer is held
    // at 0, 1, 2 (the fetch reaches them: `Limits::reach` is 2), then 3 and 4 (the database counts them).
    let bbox = [9.9995, 60.004, 10.003, 60.022];
    for doublings in 0..=4_u32 {
        // The cap is the number of cells the view has at that size, so the answer is held there and not finer.
        let max_cells = expected_heat(&paths, bbox, 13, usize::MAX).1.len();
        let max_cells = if doublings == 0 {
            max_cells
        } else {
            let (_, at_size) = expected_heat(&paths, bbox, 13 - doublings, usize::MAX);
            at_size.len()
        };
        let (exponent, expected) = expected_heat(&paths, bbox, 13, max_cells);
        assert_eq!(
            exponent, doublings,
            "the cap must make the answer {doublings} doublings up"
        );

        // The fetch that reaches (the default: 0, 1 and 2 doublings), the database counting every size, and a
        // fetch that reaches no doubling at all.
        for (what, limits) in [
            (
                "the fetch",
                Limits {
                    max_cells,
                    ..Limits::default()
                },
            ),
            (
                "the database",
                Limits {
                    fetch_rows: 0,
                    max_cells,
                    ..Limits::default()
                },
            ),
            (
                "no reach",
                Limits {
                    reach: 0,
                    max_cells,
                    ..Limits::default()
                },
            ),
        ] {
            let heat = heat_within(mari.id(), bbox, 13, false, limits).await?;
            assert_eq!(heat.cell_m, 50 << exponent, "{what}, {doublings} doublings up");
            assert_eq!(
                model_cells(&heat, exponent),
                expected,
                "{what}, {doublings} doublings up"
            );
        }
    }

    Ok(())
}

async fn cells_double_until_they_fit(app: Application, mount: Mount) -> laravel::Result<()> {
    let site = Site::on(&app, mount);
    let mari = site.person("mari").await?;
    // 200 passes of 36 km, 220 m apart, each made of its two ends (a leg is sampled twice a cell between
    // them): about 220,000 cells of 50 m of the plane, in a view that is 32 tiles of zoom 13 wide.
    let zigzag: Vec<(f64, f64, bool)> = (0..200)
        .flat_map(|pass| {
            let lat = 50.0 + f64::from(pass) * 0.002;
            let (from, to) = if pass % 2 == 0 { (10.0, 10.5) } else { (10.5, 10.0) };
            [(lat, from, false), (lat, to, false)]
        })
        .collect();
    trip_through(&site, &mari, T0, &zigzag).await;
    let fine_cells = cells_of(&fixes_of(&zigzag));
    let view = "bbox=9.9,49.9,10.6,50.5";
    let cells_at = |exponent: u32| {
        let mut cells: Vec<Cell> = fine_cells.iter().map(|cell| cell.at(exponent)).collect();
        cells.sort_unstable();
        cells.dedup();
        cells.len()
    };

    let fine = site.get(&mari, &format!("/trips/heat?{view}&z=13")).await;
    fine.assert_ok();
    let json = fine.json();
    let cells = json["cells"]["n"].as_array().unwrap().len();
    let cell_m = json["cell_m"].as_f64().unwrap();
    assert!(
        cells_at(0) > 20_000,
        "the test's walk must not fit at 50 m: {}",
        cells_at(0)
    );
    assert!(cells <= 20_000, "{cells}");
    assert!(
        cell_m > 50.0 && (cell_m / 50.0).log2().fract() == 0.0,
        "doubled from 50 m: {cell_m}"
    );
    // The cells are the ones of the coarser size, and one doubling less would have been too many.
    let exponent = (cell_m / 50.0).log2() as u32;
    assert_eq!(heat_cells(&json, exponent).len(), cells);
    assert_eq!(cells, cells_at(exponent));
    assert!(cells_at(exponent - 1) > 20_000, "no coarser than it had to be");
    // A zoom that was already coarse enough is as asked.
    assert_eq!(
        site.get(&mari, &format!("/trips/heat?{view}&z=2")).await.json()["cell_m"],
        50.0 * 2048.0
    );

    // A view that cuts through the walk, its edges inside coarse cells: the size is the finest that fits in what
    // the view holds, and an edge cell counts the trips of its whole area (worked out here from the walk's cells).
    let partial = [9.95, 49.95, 10.3, 50.25];
    let cut = site
        .get(
            &mari,
            &format!(
                "/trips/heat?bbox={},{},{},{}&z=13",
                partial[0], partial[1], partial[2], partial[3]
            ),
        )
        .await
        .json();
    let in_view = |exponent: u32| -> BTreeMap<Cell, u64> {
        let (south_west, north_east) = turlink_core::cells::span(partial, exponent);
        let mut cells: Vec<Cell> = fine_cells.iter().map(|cell| cell.at(exponent)).collect();
        cells.sort_unstable();
        cells.dedup();
        cells
            .into_iter()
            .filter(|cell| {
                (south_west.x..=north_east.x).contains(&cell.x) && (south_west.y..=north_east.y).contains(&cell.y)
            })
            .map(|cell| (cell, 1))
            .collect()
    };
    let fitting = (0..=13).find(|exponent| in_view(*exponent).len() <= 20_000).unwrap();
    assert!(fitting >= 1, "the cut view must hold too many cells at the finest size");
    assert_eq!(cut["cell_m"], 50.0 * f64::from(1_u32 << fitting), "{mount:?}");
    assert_eq!(
        heat_cells(&cut, fitting),
        in_view(fitting),
        "{mount:?}: the edge cells are whole"
    );

    // The same walk again: the view now holds about 440,000 stored rows, more than one fetch of the heat takes
    // (`Limits::fetch_rows`), so the database counts them one size at a time. The answer is the same cells and sizes,
    // every cell now with two trips.
    trip_through(&site, &mari, T0 + 86_400_000, &zigzag).await;
    let again = site.get(&mari, &format!("/trips/heat?{view}&z=13")).await.json();
    assert_eq!(again["cell_m"], json["cell_m"], "{mount:?}: the same size");
    assert_eq!(again["cells"]["lon"], json["cells"]["lon"], "{mount:?}: the same cells");
    assert_eq!(again["cells"]["lat"], json["cells"]["lat"], "{mount:?}");
    assert!(
        again["cells"]["n"].as_array().unwrap().iter().all(|n| *n == 2),
        "{mount:?}: two trips in each: {}",
        again["cells"]["n"]
    );

    Ok(())
}

#[laravel::test]
async fn api_a_view_holds_at_most_20000_cells_and_the_cells_double_until_they_fit(
    app: Application,
) -> laravel::Result<()> {
    cells_double_until_they_fit(app, Mount::Api).await
}

#[laravel::test]
async fn account_a_view_holds_at_most_20000_cells_and_the_cells_double_until_they_fit(
    app: Application,
) -> laravel::Result<()> {
    cells_double_until_they_fit(app, Mount::Account).await
}

#[laravel::test]
async fn a_view_wider_or_taller_than_a_map_can_be_at_its_zoom_is_refused_before_anything_is_read(
    app: Application,
) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let mari = site.person("mari").await?;
        trip_through(&site, &mari, T0, &north(60.0, 10.0, 0.0001, 50)).await;

        // The refusal: the key of an out-of-range value, on `bbox`, whatever else is asked.
        let refused = [
            // The whole world at the finest zoom: the request that cost fifteen reads of every level.
            "bbox=-180,-85,180,85&z=22&friends=1",
            "bbox=-180,-85,180,85&z=22",
            "bbox=-180,-85,180,85&z=7",
            // Just past 64 tiles wide at zoom 13 (2.8125 degrees), and just past 64 tiles tall at the equator.
            "bbox=10,60,12.83,60.1&z=13",
            "bbox=10,0,10.1,2.9&z=13",
            // The same degrees are small at a lower zoom, and too much at a finer one.
            "bbox=10,60,10.5,60.1&z=16",
        ];
        for query in refused {
            let answer = site.get(&mari, &format!("/trips/heat?{query}")).await;
            assert_refused(&answer, "bbox", "api.error.out_of_range", mount.tag());
            assert_private(&answer, query);
        }
        let allowed = [
            // The whole world fits at zoom 6 and below, where no map shows more than the world.
            "bbox=-180,-85,180,85&z=6",
            "bbox=-180,-85,180,85&z=0&friends=1",
            // 63.9 tiles wide at 13; 63.7 tall at the equator; 4K screen at zoom 14 and 22.
            "bbox=10,60,12.8,60.1&z=13",
            "bbox=10,0,10.1,2.8&z=13",
            "bbox=10,60,10.5,60.1&z=14",
            "bbox=10,60,10.0004,60.0002&z=22",
        ];
        for query in allowed {
            site.get(&mari, &format!("/trips/heat?{query}")).await.assert_ok();
        }
        // A request that is wrong in another way says that, and not that it is too big: the size is judged last.
        let wrong = site.get(&mari, "/trips/heat?bbox=-180,-85,180,85&z=99").await;
        assert_refused(&wrong, "z", "api.error.out_of_range", "a zoom out of range");
        assert!(wrong.json()["errors"].get("bbox").is_none());
        // Lines are not sized by a zoom (the map sends none), and are limited by their count.
        site.get(&mari, "/trips/lines?bbox=-180,-85,180,85&friends=1")
            .await
            .assert_ok();
    }

    Ok(())
}

#[laravel::test]
async fn the_heat_is_the_accounts_own_and_a_view_with_nothing_in_it_is_three_empty_arrays(
    app: Application,
) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let (mari, ola) = (site.person("mari").await?, site.person("ola").await?);
        trip_through(&site, &mari, T0, &north(60.0, 10.0, 0.0001, 50)).await;
        running_trip_through(&site, &mari, T0 + 1, &north(60.2, 10.0, 0.0001, 50)).await;

        assert_eq!(
            site.get(&ola, &format!("/trips/heat?{NEAR}&z=14")).await.json()["cells"],
            json!({ "lon": [], "lat": [], "n": [] })
        );
        assert_eq!(
            site.get(&mari, "/trips/heat?bbox=20,50,20.5,50.4&z=14").await.json()["cells"],
            json!({ "lon": [], "lat": [], "n": [] })
        );
        // The trip that is still being recorded is the recorder's line, not a heat cell.
        let warm = site.get(&mari, "/trips/heat?bbox=9.9,60.1,10.1,60.3&z=14").await.json();
        assert_eq!(warm["cells"]["n"], json!([]));
    }

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// The life of a trip's cells: folded when it ends, again when it changes, gone with it
// ---------------------------------------------------------------------------------------------

async fn cell_rows(uuid: &str) -> i64 {
    db::query!("SELECT count(*) FROM trip_cells c JOIN trips t ON t.id = c.trip_id WHERE t.uuid::text = {uuid}")
        .select_one_as::<i64>()
        .await
        .expect("the cells can be counted")
        .unwrap_or_default()
}

async fn finest_cells(uuid: &str) -> i64 {
    db::query!(
        "SELECT count(*) FROM trip_cells c JOIN trips t ON t.id = c.trip_id WHERE t.uuid::text = {uuid} AND c.level = 0"
    )
    .select_one_as::<i64>()
    .await
    .expect("the cells can be counted")
    .unwrap_or_default()
}

#[laravel::test]
async fn a_trips_cells_are_made_when_it_ends_made_again_when_points_come_or_go_and_go_with_it(
    app: Application,
) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let mari = site.person("mari").await?;
        let first = north(60.0, 10.0, 0.0001, 100);
        let uuid = running_trip_through(&site, &mari, T0, &first).await;
        assert_eq!(cell_rows(&uuid).await, 0, "a trip being recorded is not in the heat");

        site.patch(
            &mari,
            &format!("/trips/{uuid}"),
            json!({ "ended_at_ms": T0 + 3_600_000 }),
        )
        .await
        .assert_ok();
        let expected = cells_of(&fixes_of(&first));
        assert_eq!(
            finest_cells(&uuid).await,
            expected.len() as i64,
            "{mount:?}: when it ends"
        );
        assert!(
            cell_rows(&uuid).await > expected.len() as i64,
            "and the coarser levels with it"
        );
        // Ending it again with another time makes the same rows, not twice as many.
        let rows = cell_rows(&uuid).await;
        site.patch(
            &mari,
            &format!("/trips/{uuid}"),
            json!({ "ended_at_ms": T0 + 3_700_000 }),
        )
        .await
        .assert_ok();
        assert_eq!(cell_rows(&uuid).await, rows);

        // Late points come to an ended trip: its cells are made again, from every point.
        let more: Vec<(f64, f64, bool)> = north(60.0 + 0.0001 * 100.0, 10.0, 0.0001, 100);
        let body: Vec<Value> = more
            .iter()
            .enumerate()
            .map(|(i, (lat, lon, _))| json!({ "seq": 100 + i, "t": T0 + (100 + i as i64) * 5_000, "lat": lat, "lon": lon }))
            .collect();
        site.post(&mari, &format!("/trips/{uuid}/points"), json!({ "points": body }))
            .await
            .assert_ok();
        let all: Vec<(f64, f64, bool)> = first.iter().chain(more.iter()).copied().collect();
        assert_eq!(
            finest_cells(&uuid).await,
            cells_of(&fixes_of(&all)).len() as i64,
            "{mount:?}: late points"
        );
        let heat = site.get(&mari, &format!("/trips/heat?{NEAR}&z=14")).await.json();
        assert_eq!(heat_cells(&heat, 0), expected_counts(&[&all], 14));

        // A deleted stretch takes its cells out: seq 50 to 149 is a hundred metres gone from the middle.
        site.delete(&mari, &format!("/trips/{uuid}/points?ranges=50-149"))
            .await
            .assert_ok();
        let kept: Vec<(f64, f64, bool)> = all
            .iter()
            .enumerate()
            .filter(|(i, _)| !(50..=149).contains(i))
            .map(|(i, p)| (p.0, p.1, i == 150))
            .collect();
        assert_eq!(
            finest_cells(&uuid).await,
            cells_of(&fixes_of(&kept)).len() as i64,
            "{mount:?}: a deleted stretch"
        );
        let heat = site.get(&mari, &format!("/trips/heat?{NEAR}&z=14")).await.json();
        assert_eq!(heat_cells(&heat, 0), expected_counts(&[&kept], 14));
        assert!(
            !heat_cells(&heat, 0).contains_key(&cell_of(all[100].0, all[100].1)),
            "no cell where the stretch was"
        );

        // Deleting the trip takes them all in the same request.
        site.delete(&mari, &format!("/trips/{uuid}")).await.assert_status(204);
        assert_eq!(cell_rows(&uuid).await, 0);
        assert_eq!(
            site.get(&mari, &format!("/trips/heat?{NEAR}&z=14")).await.json()["cells"]["n"],
            json!([])
        );
        assert_eq!(
            site.get(&mari, &format!("/trips/lines?{VIEW}")).await.json()["features"],
            json!([])
        );
    }

    Ok(())
}

#[laravel::test]
async fn a_trip_with_one_point_or_a_deleted_track_has_a_cell_or_none_and_no_line(
    app: Application,
) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let mari = site.person("mari").await?;
        let single = trip_through(&site, &mari, T0, &[(60.0, 10.0, false)]).await;
        assert_eq!(finest_cells(&single).await, 1);
        let heat = format!("/trips/heat?{NEAR}&z=12&lines=1");
        let dot = site.get(&mari, &heat).await.json();
        assert_eq!(dot["trails"][0]["walks"][0]["uuid"], single);
        assert_eq!(dot["trails"][0]["parts"], json!([{"n":1,"line":[[10.,60.]]}]));
        assert_eq!(
            site.get(&mari, &format!("/trips/lines?{VIEW}")).await.json()["features"],
            json!([]),
            "one point is no line"
        );
        site.delete(&mari, &format!("/trips/{single}/points?ranges=0-0"))
            .await
            .assert_ok();
        assert_eq!(cell_rows(&single).await, 0, "every point deleted, every cell too");
        assert_eq!(site.get(&mari, &heat).await.json()["trails"], json!([]));
    }

    Ok(())
}
