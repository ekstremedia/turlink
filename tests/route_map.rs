//! The routes on the map (`support::route_catalogue::{tiles, full_line}`; `docs/app-api.md`, "The route catalogue"):
//! what a vector tile of the published catalogue holds, when the tiles are made, what is at their addresses, and the
//! whole line of one route or outing. Every publication is made up, and what is read of a tile is decoded.

#[path = "support/trails.rs"]
#[allow(dead_code)]
mod trails;

use std::collections::BTreeMap;
use std::fs;
use std::io::{Read, Write};
use std::net::IpAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use app::http::middleware::MemoryThrottle;
use app::support::route_catalogue::draw::Ceilings;
use app::support::route_catalogue::full_line::{MAX_BYTES, full_line};
use app::support::route_catalogue::gates::{Gates, Refusal, assess};
use app::support::route_catalogue::lock::RunLock;
use app::support::route_catalogue::outings::{store, suspend};
use app::support::route_catalogue::projection::to_longitude_latitude;
use app::support::route_catalogue::publish::{self, Verdict};
use app::support::route_catalogue::review::{Direction, Spot};
use app::support::route_catalogue::selection;
use app::support::route_catalogue::sync::{Options, Outcome, sync};
use app::support::route_catalogue::{Limits, Source, prune, tiles};
use flate2::Compression;
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use geo_types::Geometry;
use laravel::Application;
use laravel::db;
use laravel::str::Uuid;
use laravel::testing::prelude::*;
use laravel::time::ToSpan;
use mvt_reader::Reader;
use mvt_reader::feature::Value as Property;
use serde_json::{Value, json};
use trails::{CYCLE, FOOT, OTHER, SKI, Trail, on, walk, zipped};

const KEPT: &str = "public, max-age=31536000, immutable";
/// The ground the made-up routes are on, in the source's metres.
const EAST: u32 = 262_000;
const NORTH: u32 = 6_650_000;

// ---------------------------------------------------------------------------------------------
// Made-up publications
// ---------------------------------------------------------------------------------------------

/// A foot trail through these places, in metres east and north of the made-up ground.
fn through(id: &str, number: &str, places: &[[u32; 2]]) -> Trail {
    let course: Vec<[u32; 2]> = places
        .iter()
        .map(|[east, north]| [EAST + east, NORTH + north])
        .collect();

    Trail {
        id: id.to_owned(),
        number: number.to_owned(),
        east: course[0][0],
        north: course[0][1],
        course,
        ..on(FOOT, 1)
    }
}

/// These trails and one of each family a file must have, far from them.
fn with_others(mut trails: Vec<Trail>) -> Vec<Trail> {
    trails.extend([on(FOOT, 700), on(SKI, 901), on(CYCLE, 902), on(OTHER, 903)]);

    trails
}

/// One walk of two kilometres under `name`.
fn catalogue(name: &'static str) -> Vec<Trail> {
    let walk = Trail {
        name,
        ..through("a", "1", &[[0, 0], [1_000, 40], [2_000, 0]])
    };

    with_others(vec![walk])
}

/// A scratch directory that is removed with the test.
struct Scratch(PathBuf);

impl Scratch {
    fn new() -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let path = std::env::temp_dir().join(format!(
            "route-map-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&path).expect("a scratch directory");

        Self(path)
    }

    fn file(&self, trails: &[Trail]) -> PathBuf {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let path = self.0.join(format!("{}.zip", NEXT.fetch_add(1, Ordering::Relaxed)));
        fs::write(&path, zipped(trails)).expect("an archive");

        path
    }

    async fn sync(&self, trails: &[Trail]) -> Outcome {
        let path = self.file(trails);
        let mut options = Options::new(Source::File(path), self.0.join("downloads"));
        options.limits = Limits {
            retry_delay: Duration::ZERO,
            ..Limits::default()
        };
        options.min_free_bytes = 0;
        let synced = sync(&options, laravel::now().timestamp())
            .await
            .expect("the lock is free");

        synced.outcome.expect("the run ends")
    }

    /// The generation of a changed file, which is published by the run itself.
    async fn again(&self, trails: &[Trail]) -> i64 {
        match self.sync(trails).await {
            Outcome::Published { generation_id, .. } => generation_id,
            other => panic!("published, not {other:?}"),
        }
    }

    /// Stages and derives a generation that is not published and has no tiles.
    async fn candidate(&self, app: &Application, trails: &[Trail]) -> i64 {
        let file = self.file(trails);
        app.command_args([
            "routes:sync",
            "--stage-candidate",
            "--file",
            file.to_str().expect("UTF-8"),
        ])
        .await
        .assert_successful();

        number("SELECT max(generation_id) FROM route_derivations".to_owned()).await
    }

    /// Syncs a first publication and overrides the one reason that holds it.
    async fn publish(&self, trails: &[Trail]) -> i64 {
        let Outcome::Held { generation_id, .. } = self.sync(trails).await else {
            panic!("a first publication is held");
        };
        let overridden = ["first_publication".to_owned()];
        let moment = laravel::now().timestamp();
        let verdict = publish::publish(generation_id, &overridden, "ticket 1", &Gates::default(), moment).await;
        assert!(matches!(verdict, Ok(Verdict::Published(_))), "{verdict:?}");

        generation_id
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

async fn number(statement: String) -> i64 {
    db::transaction(async |tx| tx.query(db::AssertSqlSafe(statement)).scalar::<i64>().await)
        .await
        .expect("a query")
        .expect("a number")
}

async fn statement(statement: &'static str) {
    db::transaction(async |tx| tx.query(db::AssertSqlSafe(statement.to_owned())).statement().await)
        .await
        .expect("a statement");
}

/// The public identity of the route with this number.
async fn identity(generation: i64, number: &str) -> Uuid {
    db::query!(
        "SELECT DISTINCT i.public_id FROM route_memberships m
           JOIN route_groups g ON g.generation_id = m.generation_id AND g.id = m.group_id
           JOIN route_identities i ON i.id = g.identity_id
          WHERE m.generation_id = {generation} AND m.number = {number}"
    )
    .scalar()
    .await
    .expect("a query")
    .expect("the route")
}

/// The token in the address of a generation's tiles.
async fn token(generation: i64) -> String {
    db::query!("SELECT token FROM route_tile_sets WHERE generation_id = {generation}")
        .scalar()
        .await
        .expect("a query")
        .expect("tiles")
}

// ---------------------------------------------------------------------------------------------
// Reading tiles
// ---------------------------------------------------------------------------------------------

/// The tile of a zoom that holds a place of the made-up ground.
fn tile_of(zoom: u8, east: u32, north: u32) -> (i32, i32) {
    let [longitude, latitude] = to_longitude_latitude([f64::from(EAST + east), f64::from(NORTH + north)]);
    let across = f64::from(1_u32 << zoom);
    let y = (1.0 - latitude.to_radians().tan().asinh() / std::f64::consts::PI) / 2.0;

    (((longitude + 180.0) / 360.0 * across) as i32, (y * across) as i32)
}

async fn stored(generation: i64, zoom: u8, (x, y): (i32, i32)) -> Option<Vec<u8>> {
    let zoom = i16::from(zoom);

    db::query!("SELECT tile FROM route_tiles WHERE generation_id = {generation} AND z = {zoom} AND x = {x} AND y = {y}")
        .scalar()
        .await
        .expect("a query")
}

/// Every stored tile of a zoom.
async fn at_zoom(generation: i64, zoom: u8) -> Vec<Vec<u8>> {
    let zoom = i16::from(zoom);

    db::query!("SELECT tile FROM route_tiles WHERE generation_id = {generation} AND z = {zoom} ORDER BY x, y")
        .select_as::<Vec<u8>>()
        .await
        .expect("a query")
}

fn gunzip(bytes: &[u8]) -> Vec<u8> {
    let mut plain = Vec::new();
    GzDecoder::new(bytes).read_to_end(&mut plain).expect("gzip");

    plain
}

/// What one feature says, and how many lines it is.
#[derive(Debug)]
struct Feature {
    says: BTreeMap<String, String>,
    lines: usize,
}

/// The features of a stored tile, whose one layer is `routes`.
fn features(tile: &[u8]) -> Vec<Feature> {
    let reader = Reader::new(gunzip(tile)).expect("a vector tile");
    let layers = reader.get_layer_metadata().expect("layers");
    assert_eq!(layers.len(), 1);
    assert_eq!((layers[0].name.as_str(), layers[0].extent), (tiles::LAYER, 4096));

    reader
        .get_features(0)
        .expect("features")
        .into_iter()
        .map(|feature| Feature {
            says: feature
                .properties
                .iter()
                .flatten()
                .map(|(key, value)| match value {
                    Property::String(text) => (key.clone(), text.clone()),
                    Property::UInt(n) => (key.clone(), n.to_string()),
                    Property::Int(n) | Property::SInt(n) => (key.clone(), n.to_string()),
                    Property::Bool(flag) if key == "boat" => (key.clone(), format!("flag {flag}")),
                    other => panic!("{key} is not {other:?}"),
                })
                .collect(),
            lines: match feature.get_geometry() {
                Geometry::LineString(_) => 1,
                Geometry::MultiLineString(lines) => lines.0.len(),
                other => panic!("lines, not {other:?}"),
            },
        })
        .collect()
}

/// The routes a tile's features are of, sorted.
fn routes(tile: &[u8]) -> Vec<String> {
    let mut routes: Vec<String> = features(tile)
        .iter()
        .map(|feature| feature.says["route"].clone())
        .collect();
    routes.sort();

    routes
}

/// How many stored tiles of a zoom have the route in them.
async fn tiles_with(generation: i64, zoom: u8, route: Uuid) -> usize {
    let route = route.to_string();

    at_zoom(generation, zoom)
        .await
        .iter()
        .filter(|tile| routes(tile).contains(&route))
        .count()
}

// ---------------------------------------------------------------------------------------------
// What a tile holds
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn the_parts_on_a_trail_keep_their_geometry_ids_and_get_numbers_along_the_trail(app: Application) {
    let scratch = Scratch::new();
    let course = [[0, 0], [1_000, 40], [2_000, 0]];
    let shared = Trail {
        name: "",
        grade: "B",
        ..through("b", "2", &course)
    };
    let ski = Trail {
        family: SKI,
        ..through("c", "3", &course)
    };
    // The first route has a piece of its own besides.
    let apart = through("d", "1", &[[100, 200], [500, 200]]);
    let generation = scratch
        .publish(&with_others(vec![through("a", "1", &course), apart, shared, ski]))
        .await;
    let [first, second, third] = [
        identity(generation, "1").await.to_string(),
        identity(generation, "2").await.to_string(),
        identity(generation, "3").await.to_string(),
    ];

    let tile = stored(generation, 12, tile_of(12, 1_000, 20)).await.expect("a tile");
    let drawn = features(&tile);
    assert_eq!(drawn.len(), 4);
    assert!(drawn.iter().all(|feature| feature.lines == 1));
    let preview = app.get(format!("/api/routes/{first}")).await.json();
    assert_eq!(preview["result"]["axis"], "we");
    let parts = preview["sections"].as_array().expect("a route in two parts");
    assert_eq!(parts.len(), 2);
    let says = |pairs: &[(&str, &str)]| -> BTreeMap<String, String> {
        pairs
            .iter()
            .map(|(key, value)| (key.to_string(), value.to_string()))
            .collect()
    };
    // The shorter, western part comes first on the strip, and second in the stored preview.
    for (section, position) in [(0, 2), (1, 1)] {
        assert_eq!(parts[section]["section"], section);
        assert_eq!(parts[section]["position"], position);
        let facts = &drawn
            .iter()
            .find(|f| f.says["route"] == first && f.says["part"] == section.to_string())
            .expect("its own line")
            .says;
        assert_eq!(
            *facts,
            says(&[
                ("route", &first),
                ("activity", "walking"),
                ("name", "Testløypa"),
                ("position", &position.to_string()),
                ("part", &section.to_string()),
                ("parts", "2"),
                ("length_m", &parts[section]["length_m"].to_string()),
            ])
        );
    }
    let said: BTreeMap<String, BTreeMap<String, String>> = drawn
        .into_iter()
        .map(|feature| (feature.says["route"].clone(), feature.says))
        .collect();
    for (id, mut wanted) in [
        (
            &second,
            says(&[("activity", "walking"), ("number", "2"), ("grade", "medium")]),
        ),
        (&third, says(&[("activity", "skiing"), ("name", "Testløypa")])),
    ] {
        let preview = app.get(format!("/api/routes/{id}")).await.json();
        wanted.insert("route".to_owned(), id.clone());
        wanted.insert("length_m".to_owned(), preview["result"]["length_m"].to_string());
        wanted.insert("parts".to_owned(), "1".to_owned());
        assert_eq!(said[id], wanted);
    }

    // What a search says of the same ground is what the tile says.
    let [longitude, latitude] = to_longitude_latitude([f64::from(EAST + 1_000), f64::from(NORTH)]);
    let found = app
        .post("/api/routes/search")
        .header("origin", "null")
        .json(json!({
            "box": [longitude - 0.02, latitude - 0.01, longitude + 0.02, latitude + 0.01],
            "activities": ["walking", "skiing"],
        }))
        .await
        .json();
    let mut rows: Vec<(&str, &str)> = found["results"]
        .as_array()
        .expect("rows")
        .iter()
        .map(|row| {
            (
                row["id"].as_str().expect("an id"),
                row["activity"].as_str().expect("an activity"),
            )
        })
        .collect();
    rows.sort_unstable();
    let mut drawn: Vec<(&str, &str)> = said
        .values()
        .map(|says| (says["route"].as_str(), says["activity"].as_str()))
        .collect();
    drawn.sort_unstable();
    assert_eq!(rows, drawn);
}

#[laravel::test]
async fn only_a_route_with_a_clear_direction_gets_a_strip(app: Application) {
    let generation = Scratch::new()
        .publish(&with_others(vec![
            through("a", "1", &[[100, 0], [100, 100]]),
            through("b", "1", &[[100, 300], [100, 600]]),
            through("c", "1", &[[100, 1000], [100, 1200]]),
            // Two sides of a square have no clear order along a trail.
            through("d", "2", &[[500, 0], [500, 1000]]),
            through("e", "2", &[[1500, 0], [1500, 1000]]),
        ]))
        .await;
    let trail = identity(generation, "1").await;
    let square = identity(generation, "2").await;
    let preview = app.get(format!("/api/routes/{trail}")).await.json();
    assert_eq!(preview["result"]["axis"], "ns");
    let parts = preview["sections"].as_array().unwrap();
    assert_eq!(
        parts
            .iter()
            .map(|part| part["position"].as_u64().unwrap())
            .collect::<Vec<_>>(),
        [2, 3, 1]
    );
    let unclear = app.get(format!("/api/routes/{square}")).await.json();
    assert_eq!(unclear["result"]["sections"], 2);
    assert!(unclear["result"].get("axis").is_none());
    assert!(unclear["sections"][0].get("position").is_none());
}

/// A tile contains the name or the number it goes by. An unnamed path has neither.
#[laravel::test]
async fn a_tile_says_the_name_or_the_number_a_route_is_called_by_and_neither_of_a_path(app: Application) {
    let scratch = Scratch::new();
    let named = |name, trail: Trail| Trail { name, ..trail };
    let generation = scratch
        .publish(&with_others(vec![
            // Route 1: one segment has a name and one has none, and the name is the route's.
            named("Testløypa 1", through("a", "1", &[[0, 0], [1_000, 0]])),
            named("", through("b", "1", &[[1_000, 0], [2_000, 0]])),
            // Number 2: two names, and so two routes.
            named("Åsstien", through("c", "2", &[[0, 200], [1_000, 200]])),
            named("Bekkestien", through("d", "2", &[[1_000, 200], [2_000, 200]])),
            // A real number without a name, and a made-up one without a name.
            named("", through("e", "3a", &[[0, 400], [2_000, 400]])),
            named("", through("f", "F_19920701", &[[0, 600], [2_000, 600]])),
        ]))
        .await;

    for (column, value, label, name, number) in [
        // A name is kept in the form it is compared in and told as written.
        ("name_key", "testløypa 1", "named", Some("Testløypa 1"), None),
        ("name_key", "åsstien", "named", Some("Åsstien"), None),
        ("name_key", "bekkestien", "named", Some("Bekkestien"), None),
        ("number_key", "3a", "numbered", None, Some("3a")),
        ("number_key", "F_19920701", "unnamed", None, None),
    ] {
        let id = db::query!(
            "SELECT i.public_id FROM route_groups g JOIN route_identities i ON i.id = g.identity_id
              WHERE g.generation_id = {generation}
                AND CASE WHEN {column} = 'name_key' THEN g.name_key ELSE g.number_key END = {value}"
        )
        .scalar::<Uuid>()
        .await
        .expect("a query")
        .expect("the route");
        let preview = app.get(format!("/api/routes/{id}")).await.json();
        assert_eq!(preview["result"]["label"], label, "{value}");
        assert_eq!(preview["result"]["name"].as_str(), name, "{value}");
        assert_eq!(preview["result"]["number"].as_str(), number, "{value}");
        let mut wanted = BTreeMap::from([
            ("route".to_owned(), id.to_string()),
            ("activity".to_owned(), "walking".to_owned()),
        ]);
        wanted.insert("parts".to_owned(), "1".to_owned());
        wanted.insert("length_m".to_owned(), preview["result"]["length_m"].to_string());
        wanted.extend(name.map(|name| ("name".to_owned(), name.to_owned())));
        wanted.extend(number.map(|number| ("number".to_owned(), number.to_owned())));

        // Two kilometres are left out of the tiles of the lowest zooms.
        for zoom in [9, 10, tiles::MAX_ZOOM] {
            let said: Vec<BTreeMap<String, String>> = at_zoom(generation, zoom)
                .await
                .iter()
                .flat_map(|tile| features(tile))
                .map(|feature| feature.says)
                .filter(|says| says["route"] == id.to_string())
                .collect();
            if label == "unnamed" && zoom < 10 {
                assert!(said.is_empty());
                continue;
            }
            assert!(!said.is_empty(), "{value} at {zoom}");
            assert!(said.iter().all(|says| *says == wanted), "{said:?} is not {wanted:?}");
        }
    }
}

/// An unnamed path past the peak in the test basemap, a shorter unnamed one, and a named route.
#[laravel::test]
async fn a_path_gets_its_place_when_the_tiles_are_made_and_only_a_search_that_asks_for_paths_lists_it(
    app: Application,
) {
    let scratch = Scratch::new();
    let ground = |id: &str, number: &str, length: u32, offset: u32| Trail {
        name: "",
        course: vec![[166_300, 6_835_000 + offset], [166_300 + length, 6_835_000 + offset]],
        ..through(id, number, &[[0, 0], [length, 0]])
    };
    let generation = scratch
        .publish(&with_others(vec![
            ground("a", "F_19920701", 900, 0),
            ground("b", "F_19920702", 200, 100),
            Trail {
                name: "Testløypa",
                ..ground("c", "1", 150, 200)
            },
        ]))
        .await;
    let id = identity(generation, "F_19920701").await;
    let tile = at_zoom(generation, 12)
        .await
        .into_iter()
        .flat_map(|tile| features(&tile))
        .find(|f| f.says["route"] == id.to_string())
        .expect("the path");
    assert_eq!(tile.says["place"], "Besseggen");
    assert!(!tile.says.contains_key("name"));
    let answer = app.get(format!("/api/routes/{id}")).await.json();
    assert_eq!(answer["result"]["place"], "Besseggen");
    let ask = async |body: Value| app.post("/api/routes/search").header("origin", "null").json(body).await;
    let area = [8.70, 61.49, 8.76, 61.52];
    let old = ask(json!({"box": area})).await;
    assert_eq!(old.json()["total"], 1);
    let first = ask(json!({"box": area, "paths": true, "limit": 1})).await.json();
    assert_eq!(first["total"], 3);
    assert_eq!(first["results"][0]["name"], "Testløypa");
    let cursor = &first["next_cursor"];
    let rest = ask(json!({"box": area, "paths": true, "cursor": cursor})).await.json();
    assert_eq!(rest["results"][0]["id"], id.to_string());
    assert_eq!(rest["results"][0]["place"], "Besseggen");
    assert_eq!(rest["results"][1]["label"], "unnamed");
    let named = ask(json!({"box": area, "paths": true, "text": "besseg"})).await.json();
    assert_eq!(named["results"][0]["id"], id.to_string());
    ask(json!({"box": area, "cursor": cursor})).await.assert_status(409);
    ask(json!({"box": area, "paths": "yes"})).await.assert_status(422);
}

#[laravel::test]
async fn an_outing_keeps_its_unnamed_paths_place_from_search_to_preview(app: Application) {
    let path = Trail {
        name: "",
        number: "F_19920701".to_owned(),
        east: 166_730,
        north: 6_835_000,
        ..on(FOOT, 1)
    };
    let scratch = Scratch::new();
    let trails = with_others(vec![path.clone()]);
    let generation = scratch.publish(&trails).await;
    let route = identity(generation, &path.number).await;
    let review = walk(&path, route, None, None);
    let outing = store(&review, generation, &Ceilings::default(), laravel::now().timestamp())
        .await
        .expect("a reviewed walk")
        .outing;
    assert!(matches!(
        scratch.sync(&trails).await,
        Outcome::Unchanged | Outcome::Published { .. }
    ));
    let list = app
        .post("/api/routes/search")
        .header("origin", "null")
        .json(json!({"box": [8.70, 61.49, 8.76, 61.52], "paths": true}))
        .await
        .json();
    let row = &list["results"][0];
    assert_eq!(row["id"], outing.to_string());
    assert_eq!(row["place"], "Besseggen");

    let preview = app.get(format!("/api/routes/{outing}")).await.json();
    assert_eq!(preview["result"]["label"], "unnamed");
    assert_eq!(preview["result"]["place"], row["place"]);
}

#[laravel::test]
async fn parts_after_the_fiftieth_keep_a_line_without_a_section(_app: Application) {
    let trails = (0..51)
        .map(|i| through(&format!("piece{i}"), "1", &[[0, i * 70], [100 + 5 * i, i * 70]]))
        .collect();
    let generation = Scratch::new().publish(&with_others(trails)).await;
    let id = identity(generation, "1").await.to_string();
    let mut numbered = std::collections::BTreeSet::new();
    let mut extra = false;
    for feature in at_zoom(generation, 12).await.iter().flat_map(|t| features(t)) {
        if feature.says["route"] != id {
            continue;
        }
        assert_eq!(feature.says["parts"], "51");
        if let Some(part) = feature.says.get("part") {
            numbered.insert(part.parse::<usize>().unwrap());
        } else {
            extra = true;
            assert!(!feature.says.contains_key("position"));
        }
    }
    assert_eq!(numbered, (0..50).collect());
    assert!(extra);
}

#[laravel::test]
async fn a_boat_crossing_is_drawn_as_a_path_is_and_says_that_it_is_a_boat(app: Application) {
    let scratch = Scratch::new();
    let wet = |trail: Trail| Trail {
        says: "<app:ruteFølger>VV</app:ruteFølger>",
        ..trail
    };
    let generation = scratch
        .publish(&with_others(vec![
            wet(through("a", "1", &[[0, 0], [2_000, 0]])),
            // A walk with a crossing in it is a walk: it keeps its name.
            through("b", "2", &[[0, 200], [1_000, 200]]),
            wet(through("c", "2", &[[1_000, 200], [2_000, 200]])),
        ]))
        .await;

    for (number, wanted) in [("1", vec![("boat", "flag true")]), ("2", vec![("name", "Testløypa")])] {
        let id = identity(generation, number).await;
        let mut wanted: BTreeMap<String, String> = wanted
            .into_iter()
            .map(|(key, value)| (key.to_owned(), value.to_owned()))
            .collect();
        wanted.insert("route".to_owned(), id.to_string());
        wanted.insert("activity".to_owned(), "walking".to_owned());
        wanted.insert("parts".to_owned(), "1".to_owned());
        let answer = app.get(format!("/api/routes/{id}")).await.json();
        let length = answer["result"]["length_m"].as_i64().unwrap();
        let boat = answer["result"]["crossing_m"].as_i64().unwrap();
        wanted.insert("length_m".to_owned(), (length - boat).to_string());
        let said: Vec<BTreeMap<String, String>> = at_zoom(generation, tiles::MAX_ZOOM)
            .await
            .iter()
            .flat_map(|tile| features(tile))
            .map(|feature| feature.says)
            .filter(|says| says["route"] == id.to_string())
            .collect();
        assert!(!said.is_empty(), "{number}");
        assert!(said.iter().all(|says| *says == wanted), "{said:?} is not {wanted:?}");
        assert_eq!(
            app.get(format!("/api/routes/{id}")).await.json()["result"]["name"],
            "Testløypa"
        );
    }
}

#[laravel::test]
async fn a_long_route_is_in_each_tile_it_crosses_and_a_tiny_one_is_left_out_far_away(_app: Application) {
    let scratch = Scratch::new();
    let course: Vec<[u32; 2]> = (0..=30).map(|km| [km * 1_000, (km % 2) * 200]).collect();
    let long = through("long", "1", &course);
    // Fifty metres.
    let tiny = through("tiny", "2", &[[0, 30_000], [50, 30_020]]);
    let generation = scratch.publish(&with_others(vec![long, tiny])).await;
    let (long, tiny) = (identity(generation, "1").await, identity(generation, "2").await);

    // Thirty kilometres cross six tiles or more of the finest zoom, and each along the way has it.
    let mut along: Vec<(i32, i32)> = (0..=30).map(|km| tile_of(12, km * 1_000, (km % 2) * 200)).collect();
    along.dedup();
    assert!(along.len() >= 6, "{along:?}");
    for place in along {
        let tile = stored(generation, 12, place).await.expect("a tile along the route");
        assert!(routes(&tile).contains(&long.to_string()), "{place:?}");
    }
    for zoom in tiles::MIN_ZOOM..=tiles::MAX_ZOOM {
        assert!(tiles_with(generation, zoom, long).await > 0, "the long one at {zoom}");
        assert_eq!(
            tiles_with(generation, zoom, tiny).await > 0,
            zoom > 8,
            "the tiny one at {zoom}"
        );
    }
    // None further out than the map draws them.
    let further = number(format!(
        "SELECT count(*) FROM route_tiles WHERE generation_id = {generation} AND z < 6"
    ))
    .await;
    assert_eq!(further, 0);

    // What the set says of itself is what is stored.
    let counted = number(format!(
        "SELECT count(*) FROM route_tiles t JOIN route_tile_sets s USING (generation_id)
          WHERE generation_id = {generation}
         HAVING count(*) = max(s.tile_count) AND sum(length(t.tile)) = max(s.byte_count)"
    ))
    .await;
    assert!(counted > 6);
}

/// The same trails give the same tiles, and an outing is in none of them.
#[laravel::test]
async fn an_outing_is_in_no_tile(app: Application) {
    let scratch = Scratch::new();
    let generation = scratch.publish(&with_others(vec![on(FOOT, 1)])).await;
    let before = every_tile(generation).await;

    let route = identity(generation, "1").await;
    let document = walk(&on(FOOT, 1), route, None, None);
    store(&document, generation, &Ceilings::default(), laravel::now().timestamp())
        .await
        .unwrap_or_else(|unfit| panic!("stored: {unfit}"));
    statement("DELETE FROM route_tile_sets").await;
    app.command("routes:tiles").await.assert_successful();

    assert_eq!(every_tile(generation).await, before);
}

async fn every_tile(generation: i64) -> Vec<Vec<u8>> {
    let mut every = Vec::new();
    for zoom in tiles::MIN_ZOOM..=tiles::MAX_ZOOM {
        every.extend(at_zoom(generation, zoom).await);
    }

    every
}

// ---------------------------------------------------------------------------------------------
// What is at the addresses
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn a_guest_is_told_where_the_tiles_are_only_while_something_with_tiles_is_shown(app: Application) {
    app.get("/api/routes/map").await.assert_status(404);
    app.get("/api/routes/map/00000000000000000000000000000000/12/2171/1189")
        .await
        .assert_status(404);

    let scratch = Scratch::new();
    let generation = scratch.publish(&catalogue("Stien")).await;
    let token = token(generation).await;
    assert_eq!(token.len(), 32);

    let answer = app.get("/api/routes/map").await;
    answer
        .assert_status(200)
        .assert_header_contains("cache-control", "private")
        .assert_header_contains("cache-control", "no-store");
    assert_eq!(
        answer.json(),
        json!({ "tiles": format!("/api/routes/map/{token}/{{z}}/{{x}}/{{y}}"), "minzoom": 6, "maxzoom": 12 })
    );

    // A publication without tiles, as one made before there were any, is searched as before and drawn nowhere.
    statement("DELETE FROM route_tile_sets").await;
    app.get("/api/routes/map").await.assert_status(404);
}

#[laravel::test]
async fn a_tile_is_sent_as_it_is_stored_and_kept_for_a_year(app: Application) {
    let scratch = Scratch::new();
    let generation = scratch.publish(&catalogue("Stien")).await;
    let token = token(generation).await;
    let (x, y) = tile_of(12, 1_000, 20);
    let kept = stored(generation, 12, (x, y)).await.expect("a tile");
    let address = format!("/api/routes/map/{token}/12/{x}/{y}");

    let sent = app.get(&address).header("accept-encoding", "br, gzip").await;
    sent.assert_status(200)
        .assert_header("content-type", "application/vnd.mapbox-vector-tile")
        .assert_header("content-encoding", "gzip")
        .assert_header("cache-control", KEPT)
        .assert_header("vary", "accept-encoding")
        .assert_header_missing("set-cookie");
    assert_eq!(sent.text(), String::from_utf8_lossy(&kept));

    // One that takes no gzip gets the tile itself.
    for accepted in [None, Some("identity"), Some("gzip;q=0, br")] {
        let mut request = app.get(&address);
        if let Some(accepted) = accepted {
            request = request.header("accept-encoding", accepted);
        }
        let sent = request.await;
        sent.assert_status(200)
            .assert_header_missing("content-encoding")
            .assert_header("cache-control", KEPT);
        assert_eq!(sent.text(), String::from_utf8_lossy(&gunzip(&kept)), "{accepted:?}");
    }

    // Where no route is, that is as long-lived an answer.
    let empty = app.get(format!("/api/routes/map/{token}/12/0/0")).await;
    empty.assert_status(204).assert_header("cache-control", KEPT);

    // And what is no tile's address is not kept.
    let other = "0".repeat(32);
    for address in [
        format!("/api/routes/map/{other}/12/{x}/{y}"),
        // Further out than the map draws routes, and closer in than there are tiles for.
        format!("/api/routes/map/{token}/5/0/0"),
        format!("/api/routes/map/{token}/13/0/0"),
        format!("/api/routes/map/{token}/6/64/0"),
        format!("/api/routes/map/{token}/6/0/64"),
        // No text the database takes.
        "/api/routes/map/%00/6/0/0".to_owned(),
    ] {
        app.get(&address)
            .await
            .assert_status(404)
            .assert_header_contains("cache-control", "no-store");
    }
    for address in [
        format!("/api/routes/map/{token}/a/0/0"),
        format!("/api/routes/map/{token}/6/-1/0"),
    ] {
        app.get(&address).await.assert_status(404);
    }
}

#[laravel::test]
async fn the_address_is_of_what_is_shown(app: Application) {
    let scratch = Scratch::new();
    let first = scratch.publish(&catalogue("Stien")).await;
    let (x, y) = tile_of(12, 1_000, 20);
    let address = |token: &str| format!("/api/routes/map/{token}/12/{x}/{y}");
    let shown = async || {
        let told = app.get("/api/routes/map").await;
        told.assert_status(200);

        told.json()["tiles"]
            .as_str()
            .and_then(|tiles| tiles.split('/').nth(4))
            .expect("a token")
            .to_owned()
    };
    let old = shown().await;
    assert_eq!(old, token(first).await);

    // A generation that is made and not published is at no address.
    let file = scratch.file(&catalogue("Prøve"));
    app.command_args([
        "routes:sync",
        "--stage-candidate",
        "--file",
        file.to_str().expect("UTF-8"),
    ])
    .await
    .assert_successful();
    let candidate = number("SELECT max(generation_id) FROM route_derivations".to_owned()).await;
    assert_ne!(candidate, first);
    app.command_args(["routes:tiles", &candidate.to_string()])
        .await
        .assert_successful()
        .assert_output_contains("made in");
    app.get(address(&token(candidate).await)).await.assert_status(404);
    assert_eq!(shown().await, old);

    let second = scratch.again(&catalogue("Ny sti")).await;
    let new = shown().await;
    assert_ne!(new, old);
    assert_eq!(new, token(second).await);
    app.get(address(&old)).await.assert_status(404);
    app.get(address(&new)).await.assert_status(200);

    // Back to what was shown before, the address is the one it had: what is at it has not changed.
    publish::rollback("call").await.expect("rolled back");
    assert_eq!(shown().await, old);
    app.get(address(&old)).await.assert_status(200);
    app.get(address(&new)).await.assert_status(404);

    publish::close("licence").await.expect("closed");
    app.get("/api/routes/map").await.assert_status(404);
    app.get(address(&old)).await.assert_status(404);
    publish::reopen("call").await.expect("reopened");
    app.get(address(&old)).await.assert_status(200);
}

#[laravel::test]
async fn a_tile_has_no_part_in_the_searchs_limit(app: Application) {
    let scratch = Scratch::new();
    let generation = scratch.publish(&catalogue("Stien")).await;
    let address = format!("/api/routes/map/{}/12/0/0", token(generation).await);

    let sent = app.get(&address).await;
    sent.assert_status(204).assert_header("x-ratelimit-limit", "3000");
    app.get("/api/routes/map")
        .await
        .assert_header("x-ratelimit-limit", "120");
}

/// The owner's own site counts limits in the database.
fn counting_in_the_database() -> Application {
    app::testing::configure()
        .with_envs([("CACHE_STORE", "database")])
        .create()
}

#[laravel::test(app = counting_in_the_database)]
async fn a_tile_waits_for_no_counter_in_the_database(app: Application) {
    let rows = async || number("SELECT count(*) FROM cache".to_owned()).await;
    let before = rows().await;

    app.get(format!("/api/routes/map/{}/12/0/0", "0".repeat(32)))
        .await
        .assert_status(404)
        .assert_header("x-ratelimit-remaining", "2999");
    assert_eq!(rows().await, before, "a tile is counted in memory");

    // The map's address is counted as every other route is.
    app.get("/api/routes/map").await.assert_status(404);
    assert!(rows().await > before);
}

#[laravel::test]
async fn the_tiles_limit_is_3000_a_minute_for_each_address(app: Application) {
    app.freeze_time();
    // No tile's address: it is counted before it is looked at, and nothing is read.
    let address = format!("/api/routes/map/{}/5/0/0", "0".repeat(32));
    let ask = async |from: [u8; 4]| app.get(&address).with_ip(from).await;

    for left in (0..3_000).rev() {
        let answer = ask([10, 0, 0, 1]).await;
        answer.assert_status(404);
        assert_eq!(answer.header("x-ratelimit-remaining"), Some(left.to_string().as_str()));
    }
    let refused = ask([10, 0, 0, 1]).await;
    refused
        .assert_status(429)
        .assert_header("retry-after", "1")
        .assert_header("x-ratelimit-limit", "3000")
        .assert_header("x-ratelimit-remaining", "0")
        .assert_header("cache-control", "private, no-store");
    assert_eq!(refused.json(), json!({ "message": "account.error.throttled" }));
    ask([10, 0, 0, 2]).await.assert_status(404);

    // Fifty come back each second.
    app.travel(1.seconds());
    for _ in 0..50 {
        ask([10, 0, 0, 1]).await.assert_status(404);
    }
    ask([10, 0, 0, 1]).await.assert_status(429);
}

#[laravel::test]
async fn tile_requests_from_the_same_ipv6_network_share_one_allowance(app: Application) {
    app.freeze_time();
    let address = format!("/api/routes/map/{}/5/0/0", "0".repeat(32));
    let ask = async |net: u16, host: u16| app.get(&address).with_ip([0x2001, 0xdb8, 0, net, 0, 0, 0, host]).await;
    ask(1, 1).await.assert_header("x-ratelimit-remaining", "2999");
    ask(1, 2).await.assert_header("x-ratelimit-remaining", "2998");
    ask(2, 1).await.assert_header("x-ratelimit-remaining", "2999");
}

#[test]
fn the_addresses_that_are_counted_are_bounded_and_those_near_the_limit_stay() {
    const SECOND: i64 = 1_000_000_000;
    // Two requests a minute, four addresses at the most.
    let limit = MemoryThrottle::new(2, Duration::from_secs(60), 4);
    let from = |last: u8| IpAddr::from([10, 0, 0, last]);

    // The first spends both of its requests, three others one each.
    assert_eq!(limit.take(from(1), 0), Ok(1));
    assert_eq!(limit.take(from(1), 0), Ok(0));
    assert_eq!(limit.take(from(1), 0), Err(Duration::from_secs(30)));
    for last in 2..=4 {
        assert_eq!(limit.take(from(last), SECOND), Ok(1));
    }
    assert_eq!(limit.counted(), 4);

    // A fifth makes room, and the one at its limit is still held to it.
    assert_eq!(limit.take(from(5), SECOND), Ok(1));
    assert_eq!(limit.counted(), 2);
    assert_eq!(limit.take(from(1), SECOND), Err(Duration::from_secs(29)));

    // Those whose requests have all come back are forgotten as new ones come.
    for last in 6..=8 {
        assert_eq!(limit.take(from(last), 100 * SECOND), Ok(1));
    }
    assert_eq!(limit.counted(), 3);
    assert_eq!(limit.take(from(1), 100 * SECOND), Ok(1));
}

// ---------------------------------------------------------------------------------------------
// When the tiles are made
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn the_command_makes_them_once_and_again_after_one_that_was_stopped(app: Application) {
    app.command("routes:tiles")
        .await
        .assert_exit_code(1)
        .assert_error_output_contains("nothing_published");
    let scratch = Scratch::new();
    let generation = scratch.publish(&catalogue("Stien")).await;
    let made = every_tile(generation).await;
    let address = token(generation).await;

    app.command("routes:tiles")
        .await
        .assert_successful()
        .assert_output_contains("made         already");
    assert_eq!(token(generation).await, address);
    // It is a writer of the catalogue like the others.
    let lock = RunLock::take().await.expect("free");
    app.command("routes:tiles")
        .await
        .assert_exit_code(75)
        .assert_output_contains("outcome: busy");
    lock.release().await;
    app.command_args(["routes:tiles", "999999"])
        .await
        .assert_exit_code(1)
        .assert_error_output_contains("generation_missing");

    // Stopped while the tiles of a late zoom are written, those of the zooms before it written already, it leaves
    // nothing.
    statement("DELETE FROM route_tile_sets").await;
    statement(
        "CREATE FUNCTION stop_at_eleven() RETURNS trigger LANGUAGE plpgsql AS
         $$ BEGIN IF NEW.z = 11 THEN RAISE EXCEPTION 'stopped'; END IF; RETURN NEW; END $$",
    )
    .await;
    statement("CREATE TRIGGER stop BEFORE INSERT ON route_tiles FOR EACH ROW EXECUTE FUNCTION stop_at_eleven()").await;
    app.command("routes:tiles").await.assert_exit_code(1);
    assert_eq!(number("SELECT count(*) FROM route_tile_sets".to_owned()).await, 0);
    assert_eq!(number("SELECT count(*) FROM route_tiles".to_owned()).await, 0);

    statement("DROP TRIGGER stop ON route_tiles").await;
    app.command("routes:tiles")
        .await
        .assert_successful()
        .assert_output_contains("made in");
    assert_eq!(every_tile(generation).await, made);
    assert_ne!(token(generation).await, address, "a new set is at a new address");
}

/// PostgreSQL keeps the locks of a dropped table until the outermost transaction ends, and a test is one. Tables made
/// for each set would pile up there and fill the server's lock table.
#[laravel::test]
async fn sets_made_in_one_transaction_hold_no_more_locks_as_they_go(app: Application) {
    let scratch = Scratch::new();
    let names = ["En", "To", "Tre", "Fire", "Fem"];
    // All staged before any tiles, so that nothing but making them comes between the counts.
    let mut generations = Vec::new();
    for name in names {
        generations.push(scratch.candidate(&app, &catalogue(name)).await);
    }
    let mut held = Vec::new();
    for (generation, name) in generations.into_iter().zip(names) {
        let made = tiles::make(Some(generation)).await.expect("made");
        assert!(!made.was_there);
        // Not those on the system's own tables, whose ids are below 16384: `ANALYZE` opens more of them as the
        // statistics of `route_tiles` grow.
        held.push(
            number(
                "SELECT count(*) FROM pg_locks
                  WHERE pid = pg_backend_pid() AND coalesce(relation::bigint, 16384) >= 16384"
                    .to_owned(),
            )
            .await,
        );

        // Nothing of an earlier set is in this one.
        let route = identity(generation, "1").await.to_string();
        // Two kilometres are left out of the tiles of the lowest zooms.
        for zoom in 9..=tiles::MAX_ZOOM {
            let names: Vec<String> = at_zoom(generation, zoom)
                .await
                .iter()
                .flat_map(|tile| features(tile))
                .filter(|feature| feature.says["route"] == route)
                .map(|feature| feature.says["name"].clone())
                .collect();
            assert!(!names.is_empty(), "{name} at {zoom}");
            assert!(names.iter().all(|said| said == name), "{names:?} at {zoom}, not {name}");
        }
    }

    assert!(held[4] <= held[1], "locks after each set: {held:?}");
}

/// The first run of a transaction makes the tables the sets are drawn in. Rolled back, it takes them with it.
#[laravel::test]
async fn a_stopped_first_run_takes_its_tables_with_it(app: Application) {
    let scratch = Scratch::new();
    let candidate = scratch.candidate(&app, &catalogue("Stien")).await;
    let tables = async || {
        number(
            "SELECT count(*) FROM unnest(ARRAY['route_tile_lines', 'route_tile_sections', 'route_tile_boxes', 'route_tile_zoom']) AS t
              WHERE to_regclass('pg_temp.' || t) IS NOT NULL"
                .to_owned(),
        )
        .await
    };

    statement(
        "CREATE FUNCTION stop_at_eleven() RETURNS trigger LANGUAGE plpgsql AS
         $$ BEGIN IF NEW.z = 11 THEN RAISE EXCEPTION 'stopped'; END IF; RETURN NEW; END $$",
    )
    .await;
    statement("CREATE TRIGGER stop BEFORE INSERT ON route_tiles FOR EACH ROW EXECUTE FUNCTION stop_at_eleven()").await;
    app.command_args(["routes:tiles", &candidate.to_string()])
        .await
        .assert_exit_code(1);
    assert_eq!(tables().await, 0);

    statement("DROP TRIGGER stop ON route_tiles").await;
    app.command_args(["routes:tiles", &candidate.to_string()])
        .await
        .assert_successful()
        .assert_output_contains("made in");
    assert!(!every_tile(candidate).await.is_empty());
}

#[laravel::test]
async fn a_set_of_other_rules_is_made_anew_and_a_run_makes_what_is_missing(app: Application) {
    let scratch = Scratch::new();
    let generation = scratch.publish(&catalogue("Stien")).await;
    let address = token(generation).await;

    statement("UPDATE route_tile_sets SET version = 0").await;
    app.command("routes:tiles")
        .await
        .assert_successful()
        .assert_output_contains("made in");
    assert_ne!(token(generation).await, address);

    // As after the upgrade that brought the tiles: the file is the same, and the run makes what is shown its tiles.
    statement("DELETE FROM route_tile_sets").await;
    assert_eq!(scratch.sync(&catalogue("Stien")).await, Outcome::Unchanged);
    app.get("/api/routes/map").await.assert_status(200);
}

#[laravel::test]
async fn a_candidate_without_its_tiles_is_refused(_app: Application) {
    let scratch = Scratch::new();
    let generation = scratch.publish(&catalogue("Stien")).await;
    let refusals = async || {
        assess(generation, None, None, &Gates::default())
            .await
            .expect("assessed")
            .refusals
    };
    assert_eq!(refusals().await, []);

    statement("UPDATE route_tile_sets SET version = 0").await;
    assert_eq!(refusals().await, [Refusal::TilesMissing]);
    statement("DELETE FROM route_tile_sets").await;
    assert_eq!(refusals().await, [Refusal::TilesMissing]);
}

#[laravel::test]
async fn pruning_takes_the_tiles_with_their_generation(_app: Application) {
    let scratch = Scratch::new();
    let first = scratch.publish(&catalogue("En")).await;
    let second = scratch.again(&catalogue("To")).await;
    let third = scratch.again(&catalogue("Tre")).await;
    prune::prune().await.expect("pruned");

    for (generation, kept) in [(first, false), (second, true), (third, true)] {
        for table in ["route_tile_sets", "route_tiles"] {
            let rows = number(format!(
                "SELECT count(*) FROM {table} WHERE generation_id = {generation}"
            ))
            .await;
            assert_eq!(rows > 0, kept, "{table} of {generation}");
        }
    }
}

// ---------------------------------------------------------------------------------------------
// The whole line
// ---------------------------------------------------------------------------------------------

/// The made-up place an answer's place is, of those the trails go through. An answer says degrees to six decimals.
fn known(said: &Value, trails: &[Trail]) -> [u32; 2] {
    let number = |at: usize| said[at].as_f64().expect("degrees");

    trails
        .iter()
        .flat_map(|trail| &trail.course)
        .find(|&&[east, north]| {
            let [longitude, latitude] = to_longitude_latitude([f64::from(east), f64::from(north)]);

            (longitude - number(0)).abs() < 2e-6 && (latitude - number(1)).abs() < 2e-6
        })
        .map(|&[east, north]| [east - EAST, north - NORTH])
        .unwrap_or_else(|| panic!("{said} is no place of the source"))
}

/// The lines each from its lesser end and in order: an answer's own order and direction mean nothing.
fn ordered(mut lines: Vec<Vec<[u32; 2]>>) -> Vec<Vec<[u32; 2]>> {
    for line in &mut lines {
        if line.first() > line.last() {
            line.reverse();
        }
    }
    lines.sort();

    lines
}

/// The lines of an answer as the places of these trails.
fn lines_of(lines: &Value, trails: &[Trail]) -> Vec<Vec<[u32; 2]>> {
    ordered(
        lines
            .as_array()
            .expect("lines")
            .iter()
            .map(|line| {
                let line = line.as_array().expect("a line");

                line.iter().map(|said| known(said, trails)).collect()
            })
            .collect(),
    )
}

/// Segments that meet two and two, three at one place, one apart, and one the source has twice.
fn branched() -> Vec<Trail> {
    with_others(vec![
        through("a", "1", &[[0, 0], [100, 0]]),
        through("b", "1", &[[200, 0], [150, 10], [100, 0]]),
        through("c", "1", &[[200, 0], [300, 0]]),
        through("d", "1", &[[200, 0], [200, 100]]),
        through("e", "1", &[[500, 0], [600, 0]]),
        through("f", "1", &[[600, 0], [500, 0]]),
    ])
}

#[laravel::test]
async fn the_whole_line_is_joined_where_two_segments_meet_and_nowhere_else(app: Application) {
    let scratch = Scratch::new();
    let trails = branched();
    let generation = scratch.publish(&trails).await;
    let id = identity(generation, "1").await;

    let answer = app.get(format!("/api/routes/{id}/line")).await;
    answer
        .assert_status(200)
        .assert_header("content-type", "application/json")
        .assert_header("vary", "accept-encoding")
        .assert_header_contains("cache-control", "no-store")
        .assert_header_missing("content-encoding");
    let answer = answer.json();

    assert_eq!(answer["id"], id.to_string());
    assert_eq!(answer["exact"], true);
    assert!(answer["notice"]["attribution"].is_string(), "{answer}");
    assert_eq!(
        lines_of(&answer["lines"], &trails),
        ordered(vec![
            vec![[0, 0], [100, 0], [150, 10], [200, 0]],
            vec![[200, 0], [200, 100]],
            vec![[200, 0], [300, 0]],
            vec![[500, 0], [600, 0]],
        ])
    );
    // To six decimals.
    let written = app.get(format!("/api/routes/{id}/line")).await.text();
    let longest = written
        .split(['[', ']', ','])
        .filter_map(|number| number.parse::<f64>().ok().and(number.split_once('.')))
        .map(|(_, decimals)| decimals.len())
        .max();
    assert!(longest.is_some_and(|decimals| (5..=6).contains(&decimals)), "{written}");
}

#[laravel::test]
async fn a_line_that_names_its_publication_is_kept_a_day_and_compressed_when_taken(app: Application) {
    let scratch = Scratch::new();
    let generation = scratch.publish(&branched()).await;
    let id = identity(generation, "1").await;
    let sequence = publish::active(laravel::now().timestamp())
        .await
        .expect("a query")
        .expect("shown")
        .sequence;
    let address = format!("/api/routes/{id}/line?revision={sequence}");

    let plain = app.get(&address).await;
    plain
        .assert_status(200)
        .assert_header("cache-control", "private, max-age=86400")
        .assert_header_missing("set-cookie");
    assert_eq!(plain.json()["revision"], sequence.to_string());

    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder.write_all(plain.text().as_bytes()).expect("compressed");
    let squeezed = app.get(&address).header("accept-encoding", "gzip").await;
    squeezed
        .assert_status(200)
        .assert_header("content-encoding", "gzip")
        .assert_header("cache-control", "private, max-age=86400");
    assert_eq!(
        squeezed.text(),
        String::from_utf8_lossy(&encoder.finish().expect("closed"))
    );

    app.get(format!("/api/routes/{id}/line?revision=999999"))
        .await
        .assert_status(409);
    app.get("/api/routes/00000000-0000-4000-8000-000000000000/line")
        .await
        .assert_status(404);
    app.get("/api/routes/nothing/line").await.assert_status(404);
    publish::close("licence").await.expect("closed");
    app.get(&address).await.assert_status(503);
}

#[laravel::test]
async fn an_outings_line_is_of_the_segments_it_uses_and_says_no_way(app: Application) {
    let scratch = Scratch::new();
    // Two segments of one route: the first is walked.
    let walked = on(FOOT, 1);
    let further = Trail {
        id: "further".to_owned(),
        east: walked.east + 50,
        north: walked.north + 20,
        ..walked.clone()
    };
    let trails = with_others(vec![walked.clone(), further]);
    let generation = scratch.publish(&trails).await;
    let route = identity(generation, "1").await;
    let outing = |backwards: bool| {
        let mut document = walk(&walked, route, None, None);
        if backwards {
            document.segments[0].direction = Direction::Backward;
            let start: Spot = document.start;
            document.start = document.end.take().expect("an end");
            document.end = Some(start);
        }

        document
    };
    let mut outings = Vec::new();
    for backwards in [false, true] {
        let stored = store(
            &outing(backwards),
            generation,
            &Ceilings::default(),
            laravel::now().timestamp(),
        )
        .await
        .unwrap_or_else(|unfit| panic!("stored: {unfit}"));
        outings.push(stored.outing);
    }
    assert!(matches!(
        scratch.sync(&trails).await,
        Outcome::Unchanged | Outcome::Published { .. }
    ));

    let line = async |id: Uuid| {
        let answer = app.get(format!("/api/routes/{id}/line")).await;
        answer.assert_status(200);

        answer.json()["lines"].clone()
    };
    let (forwards, backwards) = (line(outings[0]).await, line(outings[1]).await);
    assert_eq!(forwards, backwards, "the way it is gone is not in it");
    assert_eq!(forwards.as_array().expect("lines").len(), 1);
    assert_eq!(
        forwards[0].as_array().expect("a line").len(),
        3,
        "the walked segment alone"
    );
    assert_eq!(
        line(route).await[0].as_array().expect("a line").len(),
        5,
        "the route is both"
    );

    suspend(outings[1], "call").await.expect("suspended");
    assert_eq!(line(outings[1]).await, forwards, "suspended, it is the same segments");
}

#[laravel::test]
async fn over_the_ceiling_the_line_is_thinned_and_keeps_every_end(app: Application) {
    let scratch = Scratch::new();
    // A zigzag with one long arm, and a short straight apart from it.
    let mut course: Vec<[u32; 2]> = (0..200).map(|at| [at * 10, (at % 2) * 3]).collect();
    course.push([1_000, 500]);
    course.push([2_000, 0]);
    let apart = [[5_000, 0], [5_010, 0], [5_020, 0]];
    let trails = vec![through("a", "1", &course), through("b", "1", &apart)];
    let generation = scratch.publish(&with_others(trails.clone())).await;
    let id = identity(generation, "1").await;
    let whole = app.get(format!("/api/routes/{id}/line")).await.json();
    assert_eq!(whole["exact"], true);
    let length = serde_json::to_string(&whole["lines"]).expect("JSON").len();
    assert!(length > 2_000 && length < MAX_BYTES);

    let thinned = async |ceiling: usize| {
        publish::read(laravel::now().timestamp(), async |publication| {
            let publication = publication.expect("shown");
            let selected = selection::find(&publication, id).await?.expect("the route");

            full_line(&publication, selected, ceiling).await
        })
        .await
        .expect("a line")
    };
    let cut = thinned(1_000).await;
    assert!(!cut.exact);
    let written = cut.lines.get();
    // As little as brings it under: what is left out would not have fitted.
    assert!(written.len() <= 1_000 && written.len() > 900, "{}", written.len());
    let read = |written: &str| lines_of(&serde_json::from_str(written).expect("JSON"), &trails);
    let lines = read(written);
    let ends = |lines: &[Vec<[u32; 2]>]| -> Vec<[[u32; 2]; 2]> {
        lines.iter().map(|line| [line[0], line[line.len() - 1]]).collect()
    };
    let exact = lines_of(&whole["lines"], &trails);
    assert_eq!(ends(&lines), ends(&exact));
    // The far corner matters most, and the places kept are the source's own.
    assert!(lines.iter().flatten().any(|&kept| kept == [1_000, 500]));
    assert!(
        lines
            .iter()
            .flatten()
            .all(|kept| exact.iter().flatten().any(|all| all == kept))
    );

    // However low the ceiling, every line is there with its two ends.
    let least = read(thinned(0).await.lines.get());
    assert_eq!(ends(&least), ends(&exact));
    assert!(least.iter().all(|line| line.len() == 2), "{least:?}");

    // Exactly as much as it takes is not over.
    assert!(thinned(length).await.exact);
}
