//! Who may read whose trip, and how much of it (`docs/app-api.md`, "Sharing"; the policy is
//! `TripPolicy::reading` in `src/models/trip.rs`, the shares `src/models/trip_share.rs`, the handlers
//! `src/http/handlers/api/{trips,trip_gpx,trip_shares,shared_trips,shared}.rs`, the page `/t/{code}`
//! `src/http/handlers/shared_page.rs`).
//!
//! **The heart is one matrix** (`the_policy_answers_every_reader_of_every_trip_on_every_read_route`): every kind
//! of reader (the owner, a friend a trip is shared with by a `friend` share, a friend covered only by an
//! `all_friends` share, one covered by both, one who is a friend but not shared with, a former friend, an account
//! the owner blocked, one that blocked the owner, a stranger) against every read route, on **both mounts**, with the
//! exact status; and where the answer is a `200` for a share, that **nothing from a hidden end is in it**: no point,
//! no time, no height, no edge of a box, no GPX line, no cell. The walk is built so that every number of a point is
//! its own (`support::people`), so a leak fails loudly and names the point. The codes (a link, one that is
//! expired, withdrawn or unknown, and the ten-minute view code) are a second matrix, in time.
//!
//! The tests of the share routes themselves, and of what ends a share, follow. Friends and blocks are in
//! `tests/friends.rs`, the lines and the heatmap in `tests/old_trips.rs`.

mod support;

use app::models::{Cut, Trip, refresh_cuts};
use laravel::db;
use laravel::testing::prelude::*;
use laravel::time::ToSpan;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::ops::RangeInclusive;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use support::people::*;
use support::world::World;
use turlink_core::cells::{Cell, cell_of, cells_of};
use turlink_core::{Fix, parse_gpx};

// ---------------------------------------------------------------------------------------------
// Who, what and what the policy says
// ---------------------------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq)]
enum Who {
    Owner,
    F1,
    F2,
    F3,
    Former,
    Blocked,
    Blocker,
    /// Asked by the owner, not accepted.
    Pending,
    /// Asked the owner, not accepted.
    Asking,
    Stranger,
}

const READERS: [Who; 10] = [
    Who::Owner,
    Who::F1,
    Who::F2,
    Who::F3,
    Who::Former,
    Who::Blocked,
    Who::Blocker,
    Who::Pending,
    Who::Asking,
    Who::Stranger,
];

#[derive(Clone, Copy, Debug, PartialEq)]
enum Which {
    A,
    B,
}

/// What a reader reads of a trip.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Seen {
    /// All of it, with its sensors: the owner.
    Whole,
    /// The cut version, with the GPX where the share allows it.
    Cut { hide: f64, gpx: bool },
    /// Nothing: a `404`.
    Gone,
}

/// The policy, as `tests/support/world.rs` sets it up and `docs/app-api.md` words it.
fn seen(who: Who, which: Which) -> Seen {
    match (who, which) {
        (Who::Owner, _) => Seen::Whole,
        (Who::F1, Which::A) => Seen::Cut { hide: 200.0, gpx: true },
        (Who::F1, Which::B) => Seen::Cut {
            hide: 500.0,
            gpx: false,
        },
        (Who::F2, Which::B) => Seen::Cut {
            hide: 500.0,
            gpx: false,
        },
        (Who::F3, Which::B) => Seen::Cut { hide: 200.0, gpx: true },
        _ => Seen::Gone,
    }
}

fn person(world: &World, who: Who) -> &Person {
    match who {
        Who::Owner => &world.owner,
        Who::F1 => &world.f1,
        Who::F2 => &world.f2,
        Who::F3 => &world.f3,
        Who::Former => &world.former,
        Who::Blocked => &world.blocked,
        Who::Blocker => &world.blocker,
        Who::Pending => &world.pending,
        Who::Asking => &world.asking,
        Who::Stranger => &world.stranger,
    }
}

fn uuid_of(world: &World, which: Which) -> &str {
    match which {
        Which::A => &world.a,
        Which::B => &world.b,
    }
}

fn fixes_of(range: RangeInclusive<usize>) -> Vec<Fix> {
    range
        .map(|index| Fix {
            lat: lat_of(index),
            lon: 10.0,
            ele: Some(ele_of(index)),
            time_ms: t_of(index),
            new_segment: false,
        })
        .collect()
}

fn left_of(hide: f64) -> RangeInclusive<usize> {
    visible(POINTS, hide).expect("the walk is long enough for this cut")
}

/// What a reader of a cut share sees of the trip: the summary and the track of the contract, from the cut.
fn assert_cut_answer(answer: &Value, hide: f64, access: &str, what: &str) {
    let left = left_of(hide);
    let count = left.clone().count();
    let (first, last) = (*left.start(), *left.end());
    let trip = &answer["trip"];

    assert_eq!(trip["access"], access, "{what}");
    assert!(
        trip.get("next_seq").is_none(),
        "{what}: next_seq is the owner's: {trip}"
    );
    // Whole metres, as the contract writes them (`200`, never `200.0`).
    let metres = hide as u32;
    assert_eq!(
        trip["cut"],
        json!({ "start_m": metres, "end_m": metres, "empty": false }),
        "{what}"
    );
    assert_eq!(
        trip["totals"]["point_count"], count,
        "{what}: the cut's number of points"
    );
    assert_eq!(
        trip["started_at_ms"],
        t_of(first),
        "{what}: the first point that is left"
    );
    assert_eq!(trip["ended_at_ms"], t_of(last), "{what}: the last point that is left");
    let bbox: Vec<f64> = trip["bbox"]
        .as_array()
        .expect("a box")
        .iter()
        .map(|n| n.as_f64().unwrap())
        .collect();
    for (got, wanted) in bbox.iter().zip([10.0, lat_of(first), 10.0, lat_of(last)]) {
        assert!((got - wanted).abs() < 1e-9, "{what}: the box is of the cut: {bbox:?}");
    }
    let distance = trip["totals"]["distance_m"].as_f64().expect("a distance");
    assert!(
        (distance - LEG_M * (count - 1) as f64).abs() < 0.5,
        "{what}: {distance}"
    );

    let track = &answer["track"];
    let mut keys: Vec<&str> = track.as_object().expect("a track").keys().map(String::as_str).collect();
    keys.sort_unstable();
    assert_eq!(
        keys,
        ["count", "ele", "lat", "lon", "starts", "t"],
        "{what}: no sensor, no seq"
    );
    assert_eq!(track["count"], count, "{what}");
    assert_eq!(track["t"], json!(left.clone().map(t_of).collect::<Vec<_>>()), "{what}");
    assert_eq!(
        track["ele"],
        json!(left.clone().map(ele_of).collect::<Vec<_>>()),
        "{what}"
    );
    assert_eq!(track["starts"], json!([]), "{what}");
    assert_eq!(
        leaks(answer, POINTS, Some(&left)),
        Vec::<usize>::new(),
        "{what}: a hidden point is in the answer"
    );
}

fn assert_whole_answer(answer: &Value, what: &str) {
    let trip = &answer["trip"];

    assert_eq!(trip["access"], "owner", "{what}");
    assert_eq!(trip["next_seq"], POINTS, "{what}");
    assert_eq!(trip["totals"]["point_count"], POINTS, "{what}");
    assert_eq!(answer["track"]["count"], POINTS, "{what}");
    assert!(
        trip.get("cut").is_none() && trip.get("owner").is_none(),
        "{what}: {trip}"
    );
}

/// A `404` that tells nothing: the same status and the same bytes as for a trip that was never there.
async fn assert_gone_like_never_there(
    site: &Site<'_>,
    who: &Person,
    response: &laravel::testing::TestResponse,
    route: &str,
    what: &str,
) {
    let never = laravel::str::uuid();
    let ghost = site.get(who, &route.replace("{uuid}", &never.to_string())).await;

    assert_eq!(response.status().as_u16(), 404, "{what}: {}", response.text());
    assert_eq!(
        response.text(),
        ghost.text(),
        "{what}: the refusal says nothing about the trip"
    );
    assert_private(response, "shared response");
}

// ---------------------------------------------------------------------------------------------
// The matrix: every reader against every read route, on both mounts
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn the_policy_answers_every_reader_of_every_trip_on_every_read_route(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let world = World::build(&site).await?;

        for who in READERS {
            let reader = person(&world, who);
            for which in [Which::A, Which::B] {
                let uuid = uuid_of(&world, which);
                let what = format!("{mount:?} {who:?} reads {which:?}");
                read_trip(&site, reader, uuid, seen(who, which), &what).await;
                read_gpx(&site, reader, uuid, seen(who, which), &what).await;
                for (suffix, template) in [
                    ("/unshared", "/trips/{uuid}/unshared"),
                    ("?fields=seq&revision=1", "/trips/{uuid}?fields=seq&revision=1"),
                ] {
                    let eligibility = site.get(reader, &format!("/trips/{uuid}{suffix}")).await;
                    if matches!(seen(who, which), Seen::Whole) {
                        eligibility.assert_ok();
                        assert_private(&eligibility, "eligibility");
                    } else {
                        assert_gone_like_never_there(&site, reader, &eligibility, template, &what).await;
                    }
                }
                let photos = site.get(reader, &format!("/route-photos/for/trip/{uuid}")).await;
                photos.assert_status(if who == Who::Owner { 200 } else { 404 });
                assert_private(&photos, "photos");
                // The owner's page is a page of the site's session: it has one mount.
                if mount == Mount::Account {
                    read_trip_page(&app, reader, uuid, seen(who, which), &what).await;
                    // No account relationship or trip identifier grants a public progress image.
                    let image = app.get(format!("/w/{uuid}/map.png")).acting_as(&reader.user).await;
                    image.assert_status(404).assert_header_missing("set-cookie");
                    assert_private(&image, "photo");
                }
            }
            read_lines(&site, reader, &world, who).await;
            read_heat(&site, reader, &world, who).await;
            read_shared_list(&site, reader, &world, who).await;
        }
    }

    Ok(())
}

async fn read_trip(site: &Site<'_>, reader: &Person, uuid: &str, seen: Seen, what: &str) {
    let route = format!("/trips/{uuid}");
    let template = "/trips/{uuid}";
    let answer = site.get(reader, &route).await;
    // Opting in never changes the policy, its refusal or the effective cut when grants overlap.
    // The testing environment has no DEV state and may never issue the eligibility flag.
    let preview = site.preview(reader, uuid).await;
    assert_private(&preview, "preview");
    assert_eq!(preview.status(), answer.status(), "{what}");
    assert_eq!(preview.text(), answer.text(), "{what}");

    match seen {
        Seen::Whole => {
            answer.assert_ok();
            assert_private(&answer, "trip response");
            assert_whole_answer(&answer.json(), what);
            // The owner asks for a sensor; the owner has it.
            let sensors = site.get(reader, &format!("{route}?fields=speed,seq")).await;
            sensors.assert_ok();
            assert_eq!(sensors.json()["track"]["speed"][0], 1.25, "{what}");
        }
        Seen::Cut { hide, .. } => {
            answer.assert_ok();
            assert_private(&answer, "trip response");
            assert_cut_answer(&answer.json(), hide, "friend", what);
            let json = answer.json();
            assert!(
                json["trip"]["owner"]["username"].is_string() && json["trip"]["owner"]["name"].is_string(),
                "{what}"
            );
            // A thinned read is cut first and thinned after: still nothing from a hidden end.
            let thin = site.get(reader, &format!("{route}?max_points=10")).await;
            thin.assert_ok();
            assert_eq!(
                leaks(&thin.json(), POINTS, Some(&left_of(hide))),
                Vec::<usize>::new(),
                "{what}"
            );
            // The sensors are the owner's: asking for them is refused, never answered.
            for fields in ["speed", "seq", "h_acc,battery,steps"] {
                let refused = site.get(reader, &format!("{route}?fields={fields}")).await;
                assert_refused(&refused, "fields", "api.error.invalid", fields);
            }
        }
        Seen::Gone => {
            assert_gone_like_never_there(site, reader, &answer, template, what).await;
            for query in ["?fields=speed", "?max_points=10", "?fields=seq"] {
                let probe = site.get(reader, &format!("{route}{query}")).await;
                // A request that is wrong in itself is judged first, so only a wrong one differs.
                assert_eq!(probe.status().as_u16(), 404, "{what} {query}: {}", probe.text());
            }
        }
    }
}

/// The owner's own page of a trip, `/turer/{uuid}`: **the owner's, and no one else's**. A friend the trip is shared with
/// reads the cut trip through the JSON routes above and has no page of it (the friends' page is `Shared with me`), so
/// every reader but the owner gets the `404` of a trip that is not there, to the byte.
async fn read_trip_page(app: &Application, reader: &Person, uuid: &str, seen: Seen, what: &str) {
    let page = app.get(format!("/turer/{uuid}")).acting_as(&reader.user).await;

    match seen {
        Seen::Whole => {
            page.assert_ok();
            assert_private(&page, "page");
            page.assert_inertia().component("Trip").equals("trip.uuid", uuid);
        }
        Seen::Cut { .. } | Seen::Gone => {
            let ghost = laravel::str::uuid().to_string();
            let never = app.get(format!("/turer/{ghost}")).acting_as(&reader.user).await;
            assert_eq!(page.status().as_u16(), 404, "{what}: {}", page.text());
            // The page names the address it was asked for, and nothing else differs from the page of a trip that was
            // never there.
            assert_eq!(
                page.text().replace(uuid, "TRIP"),
                never.text().replace(&ghost, "TRIP"),
                "{what}: the refusal says nothing about the trip"
            );
        }
    }
}

async fn read_gpx(site: &Site<'_>, reader: &Person, uuid: &str, seen: Seen, what: &str) {
    let route = format!("/trips/{uuid}/gpx");
    let file = site.get(reader, &route).await;

    match seen {
        Seen::Whole => {
            file.assert_ok();
            assert_private(&file, "GPX file");
            let trip = parse_gpx(file.text().as_bytes()).expect("GPX");
            assert_eq!(
                trip.segments.iter().map(|s| s.points.len()).sum::<usize>(),
                POINTS,
                "{what}"
            );
        }
        Seen::Cut { hide, gpx: true } => {
            file.assert_ok();
            assert_private(&file, "GPX file");
            file.assert_header("content-type", "application/gpx+xml");
            let trip = parse_gpx(file.text().as_bytes()).expect("GPX");
            let left = left_of(hide);
            let points: Vec<_> = trip.segments.iter().flat_map(|s| s.points.iter()).collect();
            assert_eq!(
                points.len(),
                left.clone().count(),
                "{what}: the points of the cut and no more"
            );
            for (point, index) in points.iter().zip(left.clone()) {
                assert!((point.lat - lat_of(index)).abs() < 1e-9, "{what}: point {index}");
                assert_eq!(point.ele, Some(ele_of(index)), "{what}: point {index}");
                assert_eq!(point.time_ms, Some(t_of(index)), "{what}: point {index}");
            }
            // Not a hidden number anywhere in the text, whatever the tags are called.
            for hidden in (0..POINTS).filter(|index| !left.contains(index)) {
                let height = ele_of(hidden).to_string();
                assert!(
                    !file.text().contains(&format!(">{height}<")),
                    "{what}: the height of point {hidden}"
                );
                assert!(
                    !file.text().contains(&format!("lat=\"{}\"", lat_of(hidden))),
                    "{what}: the latitude of point {hidden}"
                );
            }
        }
        Seen::Cut { gpx: false, .. } => {
            assert_refused_forbidden(&file, "api.error.share_no_gpx", what);
        }
        Seen::Gone => {
            assert_gone_like_never_there(site, reader, &file, "/trips/{uuid}/gpx", what).await;
        }
    }
}

/// `403 { "message": key }`, `private, no-store`.
fn assert_refused_forbidden(response: &laravel::testing::TestResponse, key: &str, what: &str) {
    assert_eq!(response.status().as_u16(), 403, "{what}: {}", response.text());
    assert_private(response, "shared response");
    assert_eq!(response.json(), json!({ "message": key }), "{what}");
}

const VIEW: &str = "bbox=9.9,59.9,10.1,60.1";

async fn read_lines(site: &Site<'_>, reader: &Person, world: &World, who: Who) {
    let what = format!("{:?} lines of {who:?}", site.mount);
    // Without `friends=1` a reader's own trips only: a friend has none, so no share is ever drawn by accident.
    let own = site.get(reader, &format!("/trips/lines?{VIEW}")).await;
    own.assert_ok();
    assert_private(&own, "own trips");
    let features = own.json()["features"].as_array().expect("features").clone();
    assert_eq!(
        features.len(),
        if who == Who::Owner { 2 } else { 0 },
        "{what}: {}",
        own.text()
    );

    let with_friends = site.get(reader, &format!("/trips/lines?{VIEW}&friends=1")).await;
    with_friends.assert_ok();
    let json = with_friends.json();
    // Heat exposes the exact same summaries and cut geometry, even when several trips share the drawing.
    let response = site
        .get(reader, &format!("/trips/heat?{VIEW}&z=12&friends=1&lines=1"))
        .await;
    response.assert_ok();
    assert_private(&response, "heat lines");
    let mut heat = BTreeMap::new();
    for trail in response.json()["trails"].as_array().unwrap() {
        for walk in trail["walks"].as_array().unwrap() {
            heat.insert(
                walk["uuid"].as_str().unwrap().to_owned(),
                (walk.clone(), trail["parts"].clone()),
            );
        }
    }
    assert_eq!(heat.len(), json["features"].as_array().unwrap().len(), "{what}");
    for feature in json["features"].as_array().unwrap() {
        let (walk, parts) = &heat[feature["properties"]["uuid"].as_str().unwrap()];
        assert_eq!(walk, &feature["properties"], "{what}");
        let line = &feature["geometry"]["coordinates"][0];
        assert_eq!(parts[0]["line"][0], line[0], "{what}");
        assert_eq!(
            parts.as_array().unwrap().last().unwrap()["line"]
                .as_array()
                .unwrap()
                .last(),
            line.as_array().unwrap().last(),
            "{what}"
        );
    }
    let mut got: BTreeMap<String, Value> = BTreeMap::new();
    for feature in json["features"].as_array().expect("features") {
        got.insert(
            feature["properties"]["uuid"].as_str().expect("a uuid").to_owned(),
            feature.clone(),
        );
    }
    for which in [Which::A, Which::B] {
        let uuid = uuid_of(world, which);
        let feature = got.get(uuid);
        match seen(who, which) {
            Seen::Gone => assert!(feature.is_none(), "{what}: {which:?} must not be drawn: {json}"),
            seen => {
                let feature = feature.unwrap_or_else(|| panic!("{what}: {which:?} must be drawn: {json}"));
                let range = match seen {
                    Seen::Cut { hide, .. } => left_of(hide),
                    _ => 0..=POINTS - 1,
                };
                let (first, last) = (*range.start(), *range.end());
                // A straight walk simplifies to its two ends, rounded to five decimals as the contract says.
                let round = |value: f64| (value * 1e5).round() / 1e5;
                assert_eq!(
                    feature["geometry"],
                    json!({ "type": "MultiLineString", "coordinates": [[[10.0, round(lat_of(first))], [10.0, round(lat_of(last))]]] }),
                    "{what}: {which:?}"
                );
                let props = &feature["properties"];
                assert_eq!(
                    props["started_at_ms"],
                    t_of(first),
                    "{what}: {which:?} starts where the cut starts"
                );
                assert!(
                    (props["distance_m"].as_f64().unwrap() - LEG_M * (last - first) as f64).abs() < 0.5,
                    "{what}: {which:?}"
                );
                assert_eq!(
                    leaks(props, POINTS, Some(&range)),
                    Vec::<usize>::new(),
                    "{what}: {which:?}"
                );
                // Whose it is lives in `properties`, flat, because MapLibre keeps nothing beside them: there is no
                // `owner` on the feature, and for a friend's trip only there are the two owner properties.
                assert!(feature.get("owner").is_none(), "{what}: nothing beside properties");
                assert_eq!(
                    props.get("owner_username").is_some(),
                    who != Who::Owner,
                    "{what}: whose it is, for a friend's trip only"
                );
                assert_eq!(props.get("owner_name").is_some(), who != Who::Owner, "{what}");
                if who != Who::Owner {
                    assert_eq!(props["owner_username"], world.owner.username(), "{what}");
                    assert_eq!(props["owner_name"], world.owner.user.name, "{what}");
                }
            }
        }
    }
}

/// The cells and counts a reader must see: the cells of every trip they may read, cut as the share says.
fn expected_heat(who: Who, friends: bool) -> BTreeMap<Cell, u64> {
    let mut cells = BTreeMap::new();
    for which in [Which::A, Which::B] {
        let range = match (seen(who, which), who) {
            (Seen::Whole, _) => 0..=POINTS - 1,
            (Seen::Cut { hide, .. }, _) if friends => left_of(hide),
            _ => continue,
        };
        for cell in cells_of(&fixes_of(range)) {
            *cells.entry(cell).or_insert(0) += 1;
        }
    }

    cells
}

async fn read_heat(site: &Site<'_>, reader: &Person, world: &World, who: Who) {
    let _ = world;
    for friends in [false, true] {
        let what = format!("{:?} heat of {who:?} friends={friends}", site.mount);
        let flag = if friends { "&friends=1" } else { "" };
        let answer = site.get(reader, &format!("/trips/heat?{VIEW}&z=14{flag}")).await;
        answer.assert_ok();
        assert_private(&answer, "trip response");
        let json = answer.json();
        assert_eq!(json["cell_m"], 50, "{what}");

        let (lons, lats, counts) = (&json["cells"]["lon"], &json["cells"]["lat"], &json["cells"]["n"]);
        assert_eq!(lons.as_array().unwrap().len(), lats.as_array().unwrap().len(), "{what}");
        assert_eq!(
            lons.as_array().unwrap().len(),
            counts.as_array().unwrap().len(),
            "{what}"
        );
        let mut got = BTreeMap::new();
        for index in 0..lons.as_array().unwrap().len() {
            let cell = cell_of(lats[index].as_f64().unwrap(), lons[index].as_f64().unwrap());
            got.insert(cell, counts[index].as_u64().unwrap());
        }
        assert_eq!(
            got,
            expected_heat(who, friends),
            "{what}: the cells are the visible parts' and nothing else"
        );
    }
}

async fn read_shared_list(site: &Site<'_>, reader: &Person, world: &World, who: Who) {
    let what = format!("{:?} shared with {who:?}", site.mount);
    let answer = site.get(reader, "/trips/shared").await;
    answer.assert_ok();
    assert_private(&answer, "trip response");
    let json = answer.json();
    let listed: BTreeMap<String, &Value> = json["trips"]
        .as_array()
        .expect("trips")
        .iter()
        .map(|trip| (trip["uuid"].as_str().expect("a uuid").to_owned(), trip))
        .collect();

    // Your own trips are not "shared with you".
    for which in [Which::A, Which::B] {
        let uuid = uuid_of(world, which);
        match (who, seen(who, which)) {
            (Who::Owner, _) => assert!(!listed.contains_key(uuid), "{what}"),
            (_, Seen::Cut { hide, .. }) => {
                let trip = listed
                    .get(uuid)
                    .unwrap_or_else(|| panic!("{what}: {which:?} is listed: {json}"));
                let left = left_of(hide);
                assert_eq!(trip["access"], "friend", "{what}");
                assert_eq!(
                    trip["totals"]["point_count"],
                    left.clone().count(),
                    "{what}: numbers of the cut"
                );
                assert_eq!(trip["started_at_ms"], t_of(*left.start()), "{what}");
                assert_eq!(trip["ended_at_ms"], t_of(*left.end()), "{what}");
                assert!(trip.get("next_seq").is_none(), "{what}");
                assert_eq!(trip["owner"]["username"], world.owner.username(), "{what}");
                assert_eq!(leaks(trip, POINTS, Some(&left)), Vec::<usize>::new(), "{what}");
                // The web's finder draws the cut small: a straight walk is its two ends. The apps get none.
                match site.mount {
                    Mount::Account => assert_eq!(
                        trip["drawing"],
                        json!([[[10.0, five(lat_of(*left.start()))], [10.0, five(lat_of(*left.end()))]]]),
                        "{what}: the drawing is of the cut"
                    ),
                    Mount::Api => assert!(trip.get("drawing").is_none(), "{what}"),
                }
            }
            _ => assert!(
                !listed.contains_key(uuid),
                "{what}: {which:?} must not be listed: {json}"
            ),
        }
    }
}

// ---------------------------------------------------------------------------------------------
// The codes: a link, one that ran out or was withdrawn, one never made, and the ten-minute view code
// ---------------------------------------------------------------------------------------------

#[derive(Clone, Copy, Debug)]
enum Moment {
    Fresh,
    ElevenMinutesLater,
    TwoDaysLater,
}

/// What each code reads at each moment.
fn code_reads(code: &str, world: &World, moment: Moment) -> Seen {
    let live_day_link = !matches!(moment, Moment::TwoDaysLater);
    let live_view = matches!(moment, Moment::Fresh);

    if code == world.link {
        Seen::Cut { hide: 200.0, gpx: true }
    } else if code == world.day_link && live_day_link {
        Seen::Cut {
            hide: 500.0,
            gpx: false,
        }
    } else if code == world.view && live_view {
        Seen::Cut { hide: 0.0, gpx: false }
    } else {
        Seen::Gone
    }
}

async fn check_codes(site: &Site<'_>, world: &World, moment: Moment) {
    let unknown = "A".repeat(22);
    let codes = [
        world.link.clone(),
        world.day_link.clone(),
        world.withdrawn.clone(),
        world.view.clone(),
        unknown,
    ];
    let never = site
        .absolute(None, Method::Get, &format!("/api/shared/{}", "Z".repeat(22)), None)
        .await;

    for code in codes {
        let what = format!("{:?} {moment:?} code {}", site.mount, &code[..4]);
        let expected = code_reads(&code, world, moment);
        let answer = site
            .absolute(None, Method::Get, &format!("/api/shared/{code}"), None)
            .await;
        let preview = site
            .app
            .get(format!("/api/shared/{code}"))
            .header("accept", "application/json")
            .header("x-mark-preview", "1")
            .await;
        assert_private(&preview, "preview");
        preview.assert_header_missing("set-cookie");
        assert_eq!(preview.status(), answer.status(), "{what}");
        assert_eq!(preview.text(), answer.text(), "{what}");
        let file = site
            .absolute(None, Method::Get, &format!("/api/shared/{code}/gpx"), None)
            .await;
        let page = site.page(&format!("/t/{code}")).await;

        let status = site.absolute(None, Method::Get, &status_path(&code), None).await;

        // No cookie, no session, nothing a cache may keep: on the JSON, on the page and on the status.
        for response in [&answer, &file, &page, &status] {
            assert_private(response, "shared response");
            response.assert_header_missing("set-cookie");
        }
        for response in [&page, &status] {
            response.assert_header_contains("x-robots-tag", "noindex");
            response.assert_header("referrer-policy", "no-referrer");
        }
        // The status says what the read says, time that is left included (the clock stands still here), and no more.
        let left = status.header("x-share-remaining-ms");
        assert_eq!(left, answer.header("x-share-remaining-ms"), "{what}");

        match expected {
            Seen::Gone => {
                assert_eq!(answer.status().as_u16(), 404, "{what}");
                assert_eq!(
                    answer.text(),
                    never.text(),
                    "{what}: a dead code is no different from one never made"
                );
                assert_eq!(file.status().as_u16(), 404, "{what}");
                assert_eq!(status.status().as_u16(), 404, "{what}");
                assert_eq!(status.text(), never.text(), "{what}: the status is dead the same way");
                assert_eq!(
                    status.header("content-type"),
                    answer.header("content-type"),
                    "{what}: the status"
                );
                assert_eq!(page.status().as_u16(), 404, "{what}");
                assert!(page.text().contains("id=\"shared-unavailable\""), "{what}");
                assert!(!page.text().contains("id=\"shared-page\""), "{what}");
            }
            Seen::Cut { hide, gpx } => {
                answer.assert_ok();
                let json = answer.json();
                assert_cut_answer(&json, hide, "link", &what);
                assert_eq!(json["trip"]["gpx"], gpx, "{what}");
                // A code sees the name of the sharer and nothing else of them.
                assert_eq!(
                    json["trip"]["owner"],
                    json!({ "name": world.owner.user.name }),
                    "{what}"
                );
                assert!(json["trip"].get("next_seq").is_none() && json["trip"].get("owner").is_some());

                if gpx {
                    file.assert_ok();
                    file.assert_header("content-type", "application/gpx+xml");
                    let trip = parse_gpx(file.text().as_bytes()).expect("GPX");
                    let count: usize = trip.segments.iter().map(|s| s.points.len()).sum();
                    assert_eq!(count, left_of(hide).count(), "{what}");
                } else {
                    assert_refused_forbidden(&file, "api.error.share_no_gpx", &what);
                }

                assert_eq!(status.status().as_u16(), 204, "{what}");
                assert_eq!(status.text(), "", "{what}");
                assert!(
                    left.is_some_and(|ms| ms.parse::<i64>().is_ok_and(|ms| ms > 0)),
                    "{what}"
                );

                assert_eq!(page.status().as_u16(), 200, "{what}");
                assert!(!page.text().contains("id=\"shared-unavailable\""), "{what}");
                // The Vue page is handed what the server decides, from the same policy the JSON above used, and the
                // browser reads the cut track from the JSON: the name, the size of the cut and the GPX are the answer's.
                page.assert_inertia()
                    .component("SharedTrip")
                    .equals("code", code.as_str())
                    .equals("trip.owner", world.owner.user.name.as_str())
                    .equals("trip.hidden_m", hide as i64)
                    .equals("trip.gpx", gpx)
                    // Only the owner's view code may leave the trip on an open page after its end.
                    .equals("trip.own_view", code == world.view);
                // The page carries no point of the trip: not a hidden latitude, not a height.
                for hidden in 1..*left_of(hide).start() {
                    assert!(
                        !page.text().contains(&lat_of(hidden).to_string()),
                        "{what}: point {hidden}"
                    );
                    assert!(
                        !page.text().contains(&ele_of(hidden).to_string()),
                        "{what}: point {hidden}"
                    );
                }
            }
            Seen::Whole => unreachable!("a code never reads the sensors"),
        }
    }
}

#[laravel::test]
async fn a_code_reads_the_cut_trip_until_it_expires_is_withdrawn_or_is_a_view_code_past_ten_minutes(
    app: Application,
) -> laravel::Result<()> {
    // Only the travels below move the clock, however slow the machine is: the view code lives ten minutes.
    app.freeze_time();
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let world = World::build(&site).await?;

        check_codes(&site, &world, Moment::Fresh).await;
        // Just under ten minutes: the view code is still good.
        app.travel(9.minutes().checked_add(59.seconds()).expect("a span"));
        check_codes(&site, &world, Moment::Fresh).await;
        app.travel(2.seconds());
        check_codes(&site, &world, Moment::ElevenMinutesLater).await;
        app.travel(2.days());
        check_codes(&site, &world, Moment::TwoDaysLater).await;
        // The one account that made them is not needed to read them, and is not asked for.
        let _ = &world.owner;
    }

    Ok(())
}

#[laravel::test]
async fn a_code_is_read_without_an_account_and_a_stray_token_changes_nothing(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let world = World::build(&site).await?;

    let guest = site
        .absolute(None, Method::Get, &format!("/api/shared/{}", world.link), None)
        .await;
    let with_token = site
        .absolute(
            Some(&world.stranger),
            Method::Get,
            &format!("/api/shared/{}", world.link),
            None,
        )
        .await;
    let blocked_with_token = site
        .absolute(
            Some(&world.blocked),
            Method::Get,
            &format!("/api/shared/{}", world.link),
            None,
        )
        .await;

    guest.assert_ok();
    assert_eq!(guest.json(), with_token.json());
    // A block does not stop a link in the blocked hands, as any stranger can open it (`docs/app-api.md`, "Blocks").
    assert_eq!(guest.json(), blocked_with_token.json());

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Whether a code still reads: `GET shared/{code}/status`, which an open page asks once a minute
// ---------------------------------------------------------------------------------------------

/// What the status of `code` answers a guest: the status code, and the milliseconds that are left when it says so.
async fn status_of(site: &Site<'_>, code: &str) -> (u16, Option<i64>) {
    let answer = site.absolute(None, Method::Get, &status_path(code), None).await;
    let left = answer
        .header("x-share-remaining-ms")
        .map(|ms| ms.parse().expect("whole milliseconds"));

    (answer.status().as_u16(), left)
}

/// A friendship, a block and an account change nothing: the code is the whole right.
#[laravel::test]
async fn the_status_of_a_code_is_the_same_for_every_reader(app: Application) -> laravel::Result<()> {
    app.freeze_time();
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let world = World::build(&site).await?;
        let expected = status_of(&site, &world.link).await;
        assert_eq!(expected.0, 204);

        for who in READERS {
            let reader = Some(person(&world, who));
            let live = site
                .absolute(reader, Method::Get, &status_path(&world.link), None)
                .await;
            assert_eq!(live.status().as_u16(), 204, "{mount:?} {who:?}");
            assert_eq!(
                live.header("x-share-remaining-ms"),
                expected.1.map(|ms| ms.to_string()).as_deref(),
                "{mount:?} {who:?}"
            );
            live.assert_header_missing("set-cookie");
            let dead = site
                .absolute(reader, Method::Get, &status_path(&world.withdrawn), None)
                .await;
            assert_eq!(dead.status().as_u16(), 404, "{mount:?} {who:?}");
        }
        app.travel(2.minutes());
    }

    Ok(())
}

/// The policy's two statements and no other: not the track, not a cut, and of the sharer only whether the account is open.
#[laravel::test]
async fn the_status_of_a_code_reads_the_policy_and_nothing_of_the_trip(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let world = World::build(&site).await?;
    let statements = Arc::new(Mutex::new(Vec::new()));
    let heard = Arc::clone(&statements);
    db::listen(move |query| heard.lock().unwrap().push(query.sql.to_string()));

    assert_eq!(status_of(&site, &world.link).await.0, 204);
    let live = std::mem::take(&mut *statements.lock().unwrap());
    assert_eq!(status_of(&site, &world.withdrawn).await.0, 404);
    let dead = std::mem::take(&mut *statements.lock().unwrap());

    assert_eq!((live.len(), dead.len()), (2, 1), "{live:?} {dead:?}");
    for statement in live.iter().chain(&dead) {
        for table in [
            "trip_points",
            "trip_cut",
            "trip_lines",
            "trip_cells",
            "u.name",
            "u.username",
        ] {
            assert!(!statement.contains(table), "{table}: {statement}");
        }
        assert_eq!(
            statement.contains("users"),
            statement.contains("JOIN users u ON u.id = t.user_id AND u.banned_at IS NULL"),
            "{statement}"
        );
    }

    Ok(())
}

/// The owner shortens the link, lengthens it, lets it last for ever, and withdraws it: the next question hears each.
#[laravel::test]
async fn the_status_of_a_code_says_the_time_that_is_left_by_the_servers_clock(app: Application) -> laravel::Result<()> {
    const DAY: i64 = 24 * 60 * 60 * 1000;
    app.freeze_time();
    let site = Site::on(&app, Mount::Api);
    let world = World::build(&site).await?;
    let shares = format!("/trips/{}/shares", world.a);
    let listed = site.get(&world.owner, &shares).await.json()["shares"].clone();
    let link = listed
        .as_array()
        .unwrap()
        .iter()
        .find(|share| share["code"] == world.link.as_str())
        .expect("the link is listed")["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let route = format!("{shares}/{link}");

    // To the millisecond, but for what the database rounds away.
    let about = |left: Option<i64>, expected: i64| left.is_some_and(|left| (expected - left).abs() <= 1);
    let (status, left) = status_of(&site, &world.link).await;
    assert!(status == 204 && about(left, 30 * DAY), "{left:?}");
    for (days, expected) in [(json!(1), Some(DAY)), (json!(7), Some(7 * DAY)), (json!(null), None)] {
        site.patch(&world.owner, &route, json!({ "expires_in_days": days }))
            .await
            .assert_ok();
        let (status, left) = status_of(&site, &world.link).await;
        assert_eq!(status, 204, "{days}");
        match expected {
            Some(expected) => assert!(about(left, expected), "{days}: {left:?}"),
            None => assert_eq!(left, None, "a link that never expires says no time"),
        }
    }

    // Time passes on the server, whatever a phone's own clock says.
    let (_, before) = status_of(&site, &world.day_link).await;
    app.travel(3.hours());
    let (_, after) = status_of(&site, &world.day_link).await;
    assert_eq!(before.unwrap() - after.unwrap(), DAY / 8);
    // The last moment, and the first after it.
    app.travel(after.unwrap().checked_sub(1).unwrap().milliseconds());
    let (status, left) = status_of(&site, &world.day_link).await;
    assert!(
        status == 204 && left.is_some_and(|ms| (0..=1).contains(&ms)),
        "{status} {left:?}"
    );
    app.travel(2.milliseconds());
    assert_eq!(status_of(&site, &world.day_link).await, (404, None));

    site.delete(&world.owner, &route).await.assert_status(204);
    assert_eq!(status_of(&site, &world.link).await, (404, None));

    Ok(())
}

/// A text that is no code is a dead code: one answer, that of the trip's own read.
#[laravel::test]
async fn the_status_of_a_text_that_is_no_code_is_the_404_of_every_dead_code(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let world = World::build(&site).await?;
    let never = site
        .absolute(None, Method::Get, &read_path(&"Z".repeat(22)), None)
        .await;
    let long = "x".repeat(2_000);
    let with_more = format!("{}x", world.link);
    let turned = world.link.chars().rev().collect::<String>();

    for text in [
        "x",
        &long,
        &with_more,
        &turned,
        "%20",
        "%27%20OR%201%3D1",
        "%C3%A6",
        "%2E%2E%2Fme",
        "%25",
        "%00",
        "%FF",
    ] {
        let status = site.absolute(None, Method::Get, &status_path(text), None).await;
        assert_eq!(status.status().as_u16(), 404);
        assert_eq!(status.text(), never.text());
        assert_private(&status, "a text that is no code");
        status.assert_header_missing("set-cookie");
        status.assert_header_missing("x-share-remaining-ms");
        // The other routes of a code answer it as they answer a dead code too.
        let read = site.absolute(None, Method::Get, &read_path(text), None).await;
        assert_eq!((read.status().as_u16(), read.text()), (404, never.text()));
        assert_eq!(site.page(&format!("/t/{text}")).await.status().as_u16(), 404);
    }

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// A share's life: made, listed, changed, withdrawn
// ---------------------------------------------------------------------------------------------

async fn count_of(sql: laravel::Result<Option<i64>>) -> i64 {
    sql.expect("the rows can be counted").unwrap_or_default()
}

fn is_code(code: &str) -> bool {
    code.len() == 22 && code.chars().all(|c| c.is_ascii_alphanumeric())
}

#[laravel::test]
async fn a_link_is_made_with_the_accounts_defaults_a_code_of_its_own_and_listed_to_its_owner(
    app: Application,
) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let owner = site.person("mari").await?;
        let trip = site.ended_walk(&owner, POINTS).await;
        let route = format!("/trips/{trip}/shares");

        let made = site.post(&owner, &route, json!({ "kind": "link" })).await;
        made.assert_status(201);
        assert_private(&made, "a share");
        if mount == Mount::Api {
            made.assert_header_missing("set-cookie");
        }
        let share = made.json()["shares"][0].clone();
        assert_eq!(made.json()["shares"].as_array().unwrap().len(), 1);
        let code = share["code"].as_str().expect("a code");
        assert!(is_code(code), "22 letters and digits: {code}");
        assert!(share["id"].as_str().is_some_and(|id| id.len() == 36));
        assert_eq!(share["kind"], "link");
        assert_eq!(
            share["url"].as_str().unwrap().rsplit_once("/t/").map(|(_, tail)| tail),
            Some(code)
        );
        assert_eq!(share["hide_ends_m"], 200, "the account's default");
        assert_eq!(share["gpx"], false, "the account's default");
        assert!(share.get("friend").is_none(), "{share}");
        let expires = share["expires_at"].as_str().expect("30 days by default");
        assert!(expires.ends_with('Z') && expires.len() == 24, "{expires}");
        assert!(share["created_at"].is_string());

        // A second link is a second code.
        let again = site.post(&owner, &route, json!({ "kind": "link", "gpx": true })).await;
        again.assert_status(201);
        assert_ne!(again.json()["shares"][0]["code"], share["code"]);

        // The account's own defaults decide when the request says nothing.
        site.patch(
            &owner,
            "/me",
            json!({ "settings": { "share_hide_ends_m": 500, "share_gpx": true, "share_link_days": null } }),
        )
        .await
        .assert_ok();
        let changed = site.post(&owner, &route, json!({ "kind": "link" })).await.json()["shares"][0].clone();
        assert_eq!(
            (changed["hide_ends_m"].clone(), changed["gpx"].clone()),
            (json!(500), json!(true))
        );
        assert!(
            changed.get("expires_at").is_none(),
            "never expires: no key, not null: {changed}"
        );
        let never = site
            .post(&owner, &route, json!({ "kind": "link", "expires_in_days": null }))
            .await
            .json()["shares"][0]
            .clone();
        assert!(never.get("expires_at").is_none());

        // The list: the live ones, newest first, with every code its owner needs to copy.
        let listed = site.get(&owner, &route).await;
        listed.assert_ok();
        assert_private(&listed, "the list of shares");
        let shares = listed.json()["shares"].as_array().unwrap().clone();
        assert_eq!(shares.len(), 4, "{}", listed.text());
        assert!(shares.iter().all(|share| share["code"].as_str().is_some_and(is_code)));
        let order: Vec<&str> = shares.iter().map(|s| s["created_at"].as_str().unwrap()).collect();
        assert!(
            order.windows(2).all(|pair| pair[0] >= pair[1]),
            "newest first: {order:?}"
        );
    }

    Ok(())
}

#[laravel::test]
async fn a_share_with_friends_is_one_share_for_each_and_sharing_again_replaces_it(
    app: Application,
) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let owner = site.person("mari").await?;
        let (fred, frida) = (site.person("fred").await?, site.person("frida").await?);
        let (first, second) = (site.befriend(&owner, &fred).await, site.befriend(&owner, &frida).await);
        let trip = site.ended_walk(&owner, POINTS).await;
        let route = format!("/trips/{trip}/shares");

        let made = site
            .post(
                &owner,
                &route,
                json!({ "kind": "friend", "friends": [first, second], "hide_ends_m": 500, "gpx": true }),
            )
            .await;
        made.assert_status(201);
        let shares = made.json()["shares"].as_array().unwrap().clone();
        assert_eq!(shares.len(), 2, "one for each friend");
        for share in &shares {
            assert_eq!(share["kind"], "friend");
            assert!(
                share.get("code").is_none() && share.get("url").is_none(),
                "a friend share has no address: {share}"
            );
            assert!(share.get("expires_at").is_none(), "{share}");
            assert_eq!(
                (share["hide_ends_m"].clone(), share["gpx"].clone()),
                (json!(500), json!(true))
            );
        }
        let by_friend = |id: u64| {
            shares
                .iter()
                .find(|share| share["friend"]["id"] == id)
                .expect("the friend's share")
                .clone()
        };
        assert_eq!(
            by_friend(first)["friend"],
            json!({ "id": first, "name": fred.user.name, "username": fred.username() })
        );

        // Again with one of them: the same share, the new settings.
        let again = site
            .post(
                &owner,
                &route,
                json!({ "kind": "friend", "friends": [first], "hide_ends_m": 0, "gpx": false }),
            )
            .await;
        again.assert_status(201);
        assert_eq!(
            again.json()["shares"][0]["id"],
            by_friend(first)["id"],
            "replaced, not added"
        );
        assert_eq!(again.json()["shares"][0]["hide_ends_m"], 0);
        assert_eq!(
            site.get(&owner, &route).await.json()["shares"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        // The friend reads it with the new settings at once: nothing hidden, no GPX.
        let read = site.get(&fred, &format!("/trips/{trip}")).await;
        read.assert_ok();
        assert_eq!(read.json()["trip"]["totals"]["point_count"], POINTS);
        assert_eq!(
            read.json()["trip"]["cut"],
            json!({ "start_m": 0, "end_m": 0, "empty": false })
        );
        assert_eq!(
            site.get(&fred, &format!("/trips/{trip}/gpx")).await.status().as_u16(),
            403
        );
        assert_eq!(
            site.get(&frida, &format!("/trips/{trip}")).await.json()["trip"]["totals"]["point_count"],
            left_of(500.0).count()
        );

        // `all_friends` too: one for the trip, replaced by the next.
        let all = site
            .post(&owner, &route, json!({ "kind": "all_friends", "hide_ends_m": 200 }))
            .await;
        all.assert_status(201);
        let all_id = all.json()["shares"][0]["id"].clone();
        assert!(all.json()["shares"][0].get("friend").is_none() && all.json()["shares"][0].get("code").is_none());
        let all_again = site
            .post(&owner, &route, json!({ "kind": "all_friends", "hide_ends_m": 1000 }))
            .await;
        assert_eq!(all_again.json()["shares"][0]["id"], all_id);
        assert_eq!(all_again.json()["shares"][0]["hide_ends_m"], 1000);
        assert_eq!(
            site.get(&owner, &route).await.json()["shares"]
                .as_array()
                .unwrap()
                .len(),
            3
        );

        // A friend made later reads it too.
        let late = site.person("sven").await?;
        site.befriend(&owner, &late).await;
        let read = site.get(&late, &format!("/trips/{trip}")).await;
        read.assert_ok();
        assert_eq!(read.json()["trip"]["cut"]["start_m"], 1000);
    }

    Ok(())
}

/// The most friends one request names, in the order it names them: the answer, the age of the shares (which orders the
/// owner's list) and the friends' activity all follow it, and it takes the statements two friends take.
#[laravel::test]
async fn fifty_friends_are_shared_with_in_the_order_asked_by_as_many_statements_as_two(
    app: Application,
) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let owner = site.person("mari").await?;
        let owner_id = owner.id();
        let trip = site.ended_walk(&owner, 30).await;
        let route = format!("/trips/{trip}/shares");
        let mut friendships = Vec::new();
        for at in 0..49 {
            let friend = site.person(&format!("venn{at}")).await?.id();
            let id = db::query!(
                "INSERT INTO friendships (requester_id, addressee_id, state, accepted_at, created_at, updated_at)
                 VALUES ({owner_id}, {friend}, 'accepted', now(), now(), now()) RETURNING id"
            )
            .insert_returning_id()
            .await?
            .expect("an id");
            friendships.push(id);
        }
        // Neither ascending nor descending.
        let order: Vec<i64> = (0..49).map(|at| friendships[at * 20 % 49]).collect();
        let statements = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&statements);
        db::listen(move |_| {
            counter.fetch_add(1, Ordering::Relaxed);
        });
        let share = async |friends: &[i64]| {
            statements.store(0, Ordering::Relaxed);
            let answer = site
                .post(&owner, &route, json!({ "kind": "friend", "friends": friends }))
                .await;
            answer.assert_status(201);
            (
                answer.json()["shares"].as_array().unwrap().clone(),
                statements.load(Ordering::Relaxed),
            )
        };
        let asked = |shares: &[Value]| -> Vec<i64> {
            shares
                .iter()
                .map(|share| share["friend"]["id"].as_i64().expect("a friendship id"))
                .collect()
        };

        // The first makes the cut, so that the two that are counted do the same work.
        share(&order[..1]).await;
        let (_, for_two) = share(&order[..2]).await;
        db::query!("DELETE FROM trip_shares WHERE owner_id = {owner_id}")
            .delete()
            .await?;
        db::query!("DELETE FROM social_activity WHERE actor = {owner_id}")
            .delete()
            .await?;

        // One is named twice, as a fiftieth: it is one share, in its first place.
        let twice: Vec<i64> = order.iter().copied().chain([order[7]]).collect();
        db::query!("SET CONSTRAINTS grant_change IMMEDIATE").statement().await?;
        let (made, for_fifty) = share(&twice).await;
        assert_eq!(for_fifty, for_two, "{mount:?}: statements");
        assert_eq!(asked(&made), order, "{mount:?}: the answer");
        let mut listed = asked(site.get(&owner, &route).await.json()["shares"].as_array().unwrap());
        listed.reverse();
        assert_eq!(listed, order, "{mount:?}: the list is newest first");
        let told =
            db::query!("SELECT pairs[1] FROM social_activity WHERE actor = {owner_id} AND kind = 'share' ORDER BY id")
                .select_as::<i64>()
                .await?;
        assert_eq!(told, order, "{mount:?}: the friends' activity");

        // Again, the other way round, when one of the grants has run out: only that one is a new share.
        let expired = order[30];
        db::query!(
            "UPDATE trip_shares SET expires_at = statement_timestamp() - interval '1 second' WHERE friendship_id = {expired}"
        )
        .update()
        .await?;
        let reversed: Vec<i64> = order.iter().rev().copied().collect();
        let (again, _) = share(&reversed).await;
        assert_eq!(asked(&again), reversed, "{mount:?}: the answer again");
        for (before, after) in made.iter().zip(again.iter().rev()) {
            let kept = before["friend"]["id"] != expired;
            assert_eq!(before["id"] == after["id"], kept, "{mount:?}: {before} {after}");
            assert_eq!(before["created_at"] == after["created_at"], kept, "{mount:?}: {after}");
            assert!(after.get("expires_at").is_none(), "{mount:?}: {after}");
        }
        db::query!("SET CONSTRAINTS grant_change DEFERRED").statement().await?;
    }

    Ok(())
}

#[laravel::test]
async fn a_share_that_cannot_be_made_is_refused_with_a_key_and_makes_nothing(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let owner = site.person("mari").await?;
        let (fred, pending, stranger) = (
            site.person("fred").await?,
            site.person("pia").await?,
            site.person("sigrid").await?,
        );
        let friendship = site.befriend(&owner, &fred).await;
        let asked = site
            .post(&owner, "/friends", json!({ "username": pending.username() }))
            .await;
        let pending_id = asked.json()["friendship"]["id"].as_u64().unwrap();
        let strangers_friendship = site.befriend(&stranger, &fred).await;
        let trip = site.ended_walk(&owner, POINTS).await;
        let running = site.running_walk(&owner, 10).await;
        let route = format!("/trips/{trip}/shares");

        let cases = [
            (json!({}), "kind", "api.error.required"),
            (json!({ "kind": null }), "kind", "api.error.required"),
            (json!({ "kind": "view" }), "kind", "api.error.invalid"),
            (json!({ "kind": "everyone" }), "kind", "api.error.invalid"),
            (json!({ "kind": "Link" }), "kind", "api.error.invalid"),
            (
                json!({ "kind": "link", "hide_ends_m": -1 }),
                "hide_ends_m",
                "api.error.out_of_range",
            ),
            (
                json!({ "kind": "link", "hide_ends_m": 2001 }),
                "hide_ends_m",
                "api.error.out_of_range",
            ),
            (
                json!({ "kind": "link", "hide_ends_m": "far" }),
                "hide_ends_m",
                "api.error.invalid",
            ),
            (json!({ "kind": "link", "gpx": "maybe" }), "gpx", "api.error.invalid"),
            (
                json!({ "kind": "link", "expires_in_days": 0 }),
                "expires_in_days",
                "api.error.out_of_range",
            ),
            (
                json!({ "kind": "link", "expires_in_days": 366 }),
                "expires_in_days",
                "api.error.out_of_range",
            ),
            (json!({ "kind": "friend" }), "friends", "api.error.required"),
            (
                json!({ "kind": "friend", "friends": [] }),
                "friends",
                "api.error.required",
            ),
            (
                json!({ "kind": "friend", "friends": "all" }),
                "friends",
                "api.error.invalid",
            ),
            (
                json!({ "kind": "friend", "friends": (1..=51).collect::<Vec<u32>>() }),
                "friends",
                "api.error.out_of_range",
            ),
            (
                json!({ "kind": "friend", "friends": ["x"] }),
                "friends.0",
                "api.error.invalid",
            ),
            (
                json!({ "kind": "friend", "friends": [friendship, 987_654_321] }),
                "friends.1",
                "api.error.not_friends",
            ),
            (
                json!({ "kind": "friend", "friends": [pending_id] }),
                "friends.0",
                "api.error.not_friends",
            ),
            (
                json!({ "kind": "friend", "friends": [strangers_friendship] }),
                "friends.0",
                "api.error.not_friends",
            ),
        ];
        for (body, field, key) in cases {
            let refused = site.post(&owner, &route, body.clone()).await;
            assert_refused(&refused, field, key, "invalid share");
        }
        assert_eq!(
            site.get(&owner, &route).await.json()["shares"],
            json!([]),
            "nothing was made"
        );

        // A trip that is still being recorded is not shared.
        let refused = site
            .post(&owner, &format!("/trips/{running}/shares"), json!({ "kind": "link" }))
            .await;
        assert_refused(&refused, "trip", "api.error.trip_running", "running");
        let refused = site.post(&owner, &format!("/trips/{running}/view"), json!({})).await;
        assert_refused(&refused, "trip", "api.error.trip_running", "running view code");

        // The input is judged before the trip is looked up, and then another account's trip is a 404.
        let foreign = site.post(&stranger, &route, json!({ "kind": "link" })).await;
        assert_eq!(foreign.status().as_u16(), 404);
        assert_refused(
            &site.post(&stranger, &route, json!({ "kind": "view" })).await,
            "kind",
            "api.error.invalid",
            "422 first",
        );
        assert_eq!(site.get(&stranger, &route).await.status().as_u16(), 404);
        let missing = site
            .post(
                &owner,
                &format!("/trips/{}/shares", laravel::str::uuid()),
                json!({ "kind": "link" }),
            )
            .await;
        assert_eq!(missing.status().as_u16(), 404);
        assert_eq!(
            site.post(&owner, "/trips/not-a-uuid/shares", json!({ "kind": "link" }))
                .await
                .status()
                .as_u16(),
            404
        );
        // A friend, even one the trip is shared with, never makes or lists shares of it.
        site.post(&owner, &route, json!({ "kind": "friend", "friends": [friendship] }))
            .await
            .assert_status(201);
        assert_eq!(
            site.post(&fred, &route, json!({ "kind": "link" }))
                .await
                .status()
                .as_u16(),
            404
        );
        assert_eq!(site.get(&fred, &route).await.status().as_u16(), 404);
    }

    Ok(())
}

#[laravel::test]
async fn a_share_is_changed_in_place_and_the_code_stays(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let world = World::build(&site).await?;
        let owner = &world.owner;
        let listed = site.get(owner, &format!("/trips/{}/shares", world.a)).await.json()["shares"].clone();
        let link = listed
            .as_array()
            .unwrap()
            .iter()
            .find(|share| share["code"] == world.link.as_str())
            .expect("the link is listed")
            .clone();
        let route = format!("/trips/{}/shares/{}", world.a, link["id"].as_str().unwrap());

        let changed = site
            .patch(
                owner,
                &route,
                json!({ "hide_ends_m": 500, "gpx": false, "expires_in_days": null }),
            )
            .await;
        changed.assert_ok();
        assert_private(&changed, "a changed share");
        let share = changed.json()["share"].clone();
        assert_eq!(share["code"], world.link.as_str(), "the code stays the same");
        assert_eq!(share["id"], link["id"]);
        assert_eq!(
            (share["hide_ends_m"].clone(), share["gpx"].clone()),
            (json!(500), json!(false))
        );
        assert!(share.get("expires_at").is_none(), "never: no key");
        // At once: the next read of the code is cut at 500 and has no GPX.
        let read = site
            .absolute(None, Method::Get, &format!("/api/shared/{}", world.link), None)
            .await;
        assert_cut_answer(&read.json(), 500.0, "link", "after the change");
        let file = site
            .absolute(None, Method::Get, &format!("/api/shared/{}/gpx", world.link), None)
            .await;
        assert_eq!(file.status().as_u16(), 403);

        // `expires_in_days` counts from now.
        let later = site.patch(owner, &route, json!({ "expires_in_days": 2 })).await.json()["share"].clone();
        assert!(later["expires_at"].is_string());
        app.travel(3.days());
        assert_eq!(
            site.absolute(None, Method::Get, &format!("/api/shared/{}", world.link), None)
                .await
                .status()
                .as_u16(),
            404
        );

        // Nothing sent is nothing changed; a key it does not know is ignored.
        let same = site.patch(owner, &route, json!({ "colour": "red" })).await;
        same.assert_ok();
        assert_eq!(same.json()["share"]["hide_ends_m"], 500);

        let bad = [
            (json!({ "hide_ends_m": 2001 }), "hide_ends_m", "api.error.out_of_range"),
            (json!({ "hide_ends_m": null }), "hide_ends_m", "api.error.required"),
            (json!({ "gpx": null }), "gpx", "api.error.required"),
            (
                json!({ "expires_in_days": 0 }),
                "expires_in_days",
                "api.error.out_of_range",
            ),
            (json!({ "gpx": "perhaps" }), "gpx", "api.error.invalid"),
        ];
        for (body, field, key) in bad {
            assert_refused(
                &site.patch(owner, &route, body.clone()).await,
                field,
                key,
                "invalid share update",
            );
        }

        // Only the owner, only a share of that trip, and never a view code.
        assert_eq!(
            site.patch(&world.stranger, &route, json!({ "gpx": true }))
                .await
                .status()
                .as_u16(),
            404
        );
        assert_eq!(
            site.patch(&world.f1, &route, json!({ "gpx": true }))
                .await
                .status()
                .as_u16(),
            404
        );
        assert_eq!(site.delete(&world.f1, &route).await.status().as_u16(), 404);
        let other_trip = format!("/trips/{}/shares/{}", world.b, link["id"].as_str().unwrap());
        assert_eq!(
            site.patch(owner, &other_trip, json!({ "gpx": true }))
                .await
                .status()
                .as_u16(),
            404
        );
        let view = &world.view;
        let view_id: String = db::query!("SELECT id::text FROM trip_shares WHERE kind = 'view' AND code = {view}")
            .select_one_as::<String>()
            .await?
            .expect("the view code's row");
        let on_view = format!("/trips/{}/shares/{view_id}", world.a);
        assert_eq!(
            site.patch(owner, &on_view, json!({ "gpx": true }))
                .await
                .status()
                .as_u16(),
            404
        );
        assert_eq!(site.delete(owner, &on_view).await.status().as_u16(), 404);
        assert_eq!(
            site.patch(owner, &format!("/trips/{}/shares/not-an-id", world.a), json!({}))
                .await
                .status()
                .as_u16(),
            404
        );
        assert_refused(
            &site
                .patch(&world.stranger, &route, json!({ "hide_ends_m": 2001 }))
                .await,
            "hide_ends_m",
            "api.error.out_of_range",
            "422 before 404",
        );
    }

    Ok(())
}

#[laravel::test]
async fn a_withdrawn_share_stops_at_once_and_the_view_code_is_never_listed(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let world = World::build(&site).await?;
        let owner = &world.owner;
        let route = format!("/trips/{}/shares", world.a);
        let listed = site.get(owner, &route).await.json()["shares"].clone();
        let shares = listed.as_array().unwrap();

        // The live ones: the link, the day link, and four friend shares of trip a (two of them ended with the
        // friendship, so one of the four is left). Not the withdrawn one, not the view code.
        let kinds: Vec<(&str, bool)> = shares
            .iter()
            .map(|s| (s["kind"].as_str().unwrap(), s.get("code").is_some()))
            .collect();
        assert_eq!(kinds.iter().filter(|(kind, _)| *kind == "link").count(), 2, "{listed}");
        assert!(
            shares
                .iter()
                .all(|share| share["code"] != world.withdrawn.as_str() && share["code"] != world.view.as_str())
        );
        assert!(kinds.iter().all(|(kind, _)| *kind != "view" && *kind != "all_friends"));
        let friend = shares
            .iter()
            .find(|share| share["kind"] == "friend")
            .expect("f1's share");
        assert_eq!(friend["friend"]["username"], world.f1.username());

        // Withdrawing: the very next read of the code is a 404, the friend's trip too.
        let link = shares
            .iter()
            .find(|share| share["code"] == world.link.as_str())
            .unwrap();
        assert_eq!(
            site.absolute(None, Method::Get, &format!("/api/shared/{}", world.link), None)
                .await
                .status()
                .as_u16(),
            200
        );
        let gone = site
            .delete(owner, &format!("{route}/{}", link["id"].as_str().unwrap()))
            .await;
        gone.assert_status(204);
        assert_private(&gone, "a withdrawn share");
        for path in [
            format!("/api/shared/{}", world.link),
            format!("/api/shared/{}/gpx", world.link),
            status_path(&world.link),
        ] {
            assert_eq!(
                site.absolute(None, Method::Get, &path, None).await.status().as_u16(),
                404,
                "{path}"
            );
        }
        assert_eq!(site.page(&format!("/t/{}", world.link)).await.status().as_u16(), 404);
        // Again: it is not there.
        site.delete(owner, &format!("{route}/{}", link["id"].as_str().unwrap()))
            .await
            .assert_status(404);

        let friend_route = format!("{route}/{}", friend["id"].as_str().unwrap());
        assert_eq!(
            site.get(&world.f1, &format!("/trips/{}", world.a))
                .await
                .status()
                .as_u16(),
            200
        );
        site.delete(owner, &friend_route).await.assert_status(204);
        assert_eq!(
            site.get(&world.f1, &format!("/trips/{}", world.a))
                .await
                .status()
                .as_u16(),
            404
        );
        // ...and what f1 drew or counted of it goes with it.
        let lines = site
            .get(&world.f1, &format!("/trips/lines?{VIEW}&friends=1"))
            .await
            .json();
        assert_eq!(
            lines["features"].as_array().unwrap().len(),
            1,
            "only trip b is left: {lines}"
        );
        let list = site.get(&world.f1, "/trips/shared").await.json();
        assert_eq!(list["trips"].as_array().unwrap().len(), 1);
    }

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// What ends a share
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn a_share_ends_with_the_trip_the_account_or_the_friends_account(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let world = World::build(&site).await?;
        // The trip is deleted: its codes, its friends' reads and its cuts and cells go in the same request.
        site.delete(&world.owner, &format!("/trips/{}", world.a))
            .await
            .assert_status(204);
        for code in [&world.link, &world.day_link, &world.view] {
            assert_eq!(
                site.absolute(None, Method::Get, &read_path(code), None)
                    .await
                    .status()
                    .as_u16(),
                404
            );
            assert_eq!(status_of(&site, code).await, (404, None));
        }
        assert_eq!(
            site.get(&world.f1, &format!("/trips/{}", world.a))
                .await
                .status()
                .as_u16(),
            404
        );
        let a = &world.a;
        let rows = count_of(
            db::query!("SELECT (SELECT count(*) FROM trip_shares s JOIN trips t ON t.id = s.trip_id WHERE t.uuid::text = {a}) + (SELECT count(*) FROM trip_cuts c JOIN trips t ON t.id = c.trip_id WHERE t.uuid::text = {a})")
                .select_one_as::<i64>()
                .await,
        )
        .await;
        assert_eq!(rows, 0);
        let orphans = count_of(
            db::query!("SELECT (SELECT count(*) FROM trip_cells c WHERE NOT EXISTS (SELECT 1 FROM trips t WHERE t.id = c.trip_id)) + (SELECT count(*) FROM trip_cut_cells c WHERE NOT EXISTS (SELECT 1 FROM trips t WHERE t.id = c.trip_id))")
                .select_one_as::<i64>()
                .await,
        )
        .await;
        assert_eq!(orphans, 0, "no cell outlives its trip");

        // The friend's account is deleted: the friendship, and the shares addressed to it, go with it.
        let f2_friendship = world.friendships[1];
        let before = site.get(&world.owner, "/friends").await.json()["friendships"]
            .as_array()
            .unwrap()
            .len();
        world.f2.user.clone().erase().await?;
        let friends = site.get(&world.owner, "/friends").await.json()["friendships"].clone();
        assert_eq!(friends.as_array().unwrap().len(), before - 1);
        assert!(
            friends
                .as_array()
                .unwrap()
                .iter()
                .all(|friendship| friendship["id"] != f2_friendship)
        );

        // The owner's account is deleted: every code of it is a 404 and every friend's list is empty.
        let on_b = site
            .post(
                &world.owner,
                &format!("/trips/{}/shares", world.b),
                json!({ "kind": "link" }),
            )
            .await
            .json()["shares"][0]["code"]
            .as_str()
            .expect("a code")
            .to_owned();
        assert_eq!(status_of(&site, &on_b).await.0, 204);
        world.owner.user.clone().erase().await?;
        assert_eq!(status_of(&site, &on_b).await, (404, None));
        assert_eq!(
            site.absolute(None, Method::Get, &read_path(&world.view), None)
                .await
                .status()
                .as_u16(),
            404
        );
        assert_eq!(site.page(&format!("/t/{}", world.link)).await.status().as_u16(), 404);
        assert_eq!(site.get(&world.f1, "/trips/shared").await.json()["trips"], json!([]));
        assert_eq!(
            site.get(&world.f3, &format!("/trips/{}", world.b))
                .await
                .status()
                .as_u16(),
            404
        );
        let id = world.owner.id();
        let left = count_of(
            db::query!("SELECT (SELECT count(*) FROM trip_shares s JOIN trips t ON t.id = s.trip_id WHERE t.user_id = {id}) + (SELECT count(*) FROM trip_cuts c JOIN trips t ON t.id = c.trip_id WHERE t.user_id = {id}) + (SELECT count(*) FROM trip_cells WHERE user_id = {id}) + (SELECT count(*) FROM friendships WHERE requester_id = {id} OR addressee_id = {id}) + (SELECT count(*) FROM blocks WHERE blocker_id = {id} OR blocked_id = {id})")
                .select_one_as::<i64>()
                .await,
        )
        .await;
        assert_eq!(
            left, 0,
            "the account's shares, cuts, cells, friendships and blocks go with it"
        );
    }

    Ok(())
}

fn read_path(code: &str) -> String {
    format!("/api/shared/{code}")
}

fn status_path(code: &str) -> String {
    format!("/api/shared/{code}/status")
}

#[laravel::test]
async fn a_trip_that_runs_again_is_read_by_nobody_but_its_owner(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let world = World::build(&site).await?;
        let a = &world.a;
        db::query!("UPDATE trips SET ended_at = NULL WHERE uuid::text = {a}")
            .update()
            .await?;

        for code in [&world.link, &world.day_link, &world.view] {
            assert_eq!(
                site.absolute(None, Method::Get, &read_path(code), None)
                    .await
                    .status()
                    .as_u16(),
                404
            );
            assert_eq!(
                site.absolute(None, Method::Get, &format!("{}/gpx", read_path(code)), None)
                    .await
                    .status()
                    .as_u16(),
                404
            );
            assert_eq!(site.page(&format!("/t/{code}")).await.status().as_u16(), 404);
            assert_eq!(status_of(&site, code).await, (404, None));
        }
        assert_eq!(
            site.get(&world.f1, &format!("/trips/{}", world.a))
                .await
                .status()
                .as_u16(),
            404
        );
        assert_eq!(
            site.get(&world.f1, &format!("/trips/{}/gpx", world.a))
                .await
                .status()
                .as_u16(),
            404
        );
        let listed: Vec<String> = site.get(&world.f1, "/trips/shared").await.json()["trips"]
            .as_array()
            .unwrap()
            .iter()
            .map(|trip| trip["uuid"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(listed, vec![world.b.clone()]);
        let lines = site
            .get(&world.f1, &format!("/trips/lines?{VIEW}&friends=1"))
            .await
            .json();
        assert_eq!(lines["features"].as_array().unwrap().len(), 1);
        // The owner still reads it, and a share of it is refused until it ends again.
        site.get(&world.owner, &format!("/trips/{}", world.a)).await.assert_ok();
        assert_refused(
            &site
                .post(
                    &world.owner,
                    &format!("/trips/{}/shares", world.a),
                    json!({ "kind": "link" }),
                )
                .await,
            "trip",
            "api.error.trip_running",
            "a trip running again",
        );
    }

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// What changes under a share: late points and a deleted stretch (the cut is made again)
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn late_points_and_a_deleted_stretch_move_the_cut_and_never_show_a_hidden_end(
    app: Application,
) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let owner = site.person("mari").await?;
        let fred = site.person("fred").await?;
        let friendship = site.befriend(&owner, &fred).await;
        let trip = site.ended_walk(&owner, 100).await;
        site.post(
            &owner,
            &format!("/trips/{trip}/shares"),
            json!({ "kind": "friend", "friends": [friendship], "hide_ends_m": 200 }),
        )
        .await
        .assert_status(201);
        let read = || async { site.get(&fred, &format!("/trips/{trip}")).await.json() };

        let before = read().await;
        let left = visible(100, 200.0).unwrap();
        assert_eq!(before["track"]["t"], json!(left.clone().map(t_of).collect::<Vec<_>>()));

        // Late points: the trip is longer, so the end that was hidden is now inside, and the new end is hidden.
        site.post(
            &owner,
            &format!("/trips/{trip}/points"),
            json!({ "points": walk(100, 100) }),
        )
        .await
        .assert_ok();
        let after = read().await;
        assert_cut_answer(&after, 200.0, "friend", &format!("{mount:?} after late points"));
        let line = site.get(&fred, &format!("/trips/lines?{VIEW}&friends=1")).await.json();
        assert_eq!(
            line["features"][0]["properties"]["started_at_ms"],
            t_of(*left_of(200.0).start()),
            "the line follows the trip"
        );
        let cells = site
            .get(&fred, &format!("/trips/heat?{VIEW}&z=14&friends=1"))
            .await
            .json();
        let expected = expected_cells_of(left_of(200.0));
        assert_eq!(cells["cells"]["n"].as_array().unwrap().len(), expected);

        // A stretch of the visible middle is deleted: a break, fewer points, and the same two hidden ends.
        site.delete(&owner, &format!("/trips/{trip}/points?ranges=100-119"))
            .await
            .assert_ok();
        let broken = read().await;
        let left = left_of(200.0);
        let kept: Vec<usize> = left.clone().filter(|index| !(100..=119).contains(index)).collect();
        assert_eq!(
            broken["track"]["t"],
            json!(kept.iter().map(|i| t_of(*i)).collect::<Vec<_>>())
        );
        assert_eq!(
            broken["track"]["starts"],
            json!([kept.iter().position(|i| *i == 120).unwrap()])
        );
        assert_eq!(leaks(&broken, 200, Some(&left)), Vec::<usize>::new());
        // The deleted stretch is in no cell either: the heat has a hole.
        let cells = site
            .get(&fred, &format!("/trips/heat?{VIEW}&z=14&friends=1"))
            .await
            .json();
        let hole = cell_of(lat_of(110), 10.0);
        let has_hole_cell = (0..cells["cells"]["lat"].as_array().unwrap().len()).any(|i| {
            cell_of(
                cells["cells"]["lat"][i].as_f64().unwrap(),
                cells["cells"]["lon"][i].as_f64().unwrap(),
            ) == hole
        });
        assert!(!has_hole_cell, "no cell where the deleted stretch was");

        // Deleting the hidden start itself changes what is visible: the friend still sees nothing of it.
        site.delete(&owner, &format!("/trips/{trip}/points?ranges=0-9"))
            .await
            .assert_ok();
        let trimmed = read().await;
        let t: Vec<i64> = trimmed["track"]["t"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_i64().unwrap())
            .collect();
        assert!(
            t.iter().all(|t| *t >= t_of(10)),
            "nothing from before the new start's 200 m: {t:?}"
        );
        assert!(t.first().copied().unwrap() >= t_of(10 + 17), "{t:?}");
    }

    Ok(())
}

/// A cut of the trip's ends by its owner moves what every share shows: the hidden metres are counted from the new
/// ends, in the track, the line, the heat, the list and a link alike, and nothing of the old ends is left anywhere.
#[laravel::test]
async fn friends_and_links_follow_a_trip_whose_ends_were_cut(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let owner = site.person("mari").await?;
        let fred = site.person("fred").await?;
        let friendship = site.befriend(&owner, &fred).await;
        let trip = site.ended_walk(&owner, POINTS).await;
        let shares = format!("/trips/{trip}/shares");
        site.post(
            &owner,
            &shares,
            json!({ "kind": "friend", "friends": [friendship], "hide_ends_m": 200 }),
        )
        .await
        .assert_status(201);
        let link = site
            .post(&owner, &shares, json!({ "kind": "link", "hide_ends_m": 200 }))
            .await;
        link.assert_status(201);
        let code = link.json()["shares"][0]["code"].as_str().expect("a code").to_owned();

        site.post(
            &owner,
            &format!("/trips/{trip}/trim"),
            json!({ "from_seq": 40, "to_seq": 159 }),
        )
        .await
        .assert_ok();

        // What a share hides is counted from the ends of the hundred and twenty points that are left.
        let within = visible(120, 200.0).expect("long enough");
        let left = within.start() + 40..=within.end() + 40;
        let times = json!(left.clone().map(t_of).collect::<Vec<_>>());
        let by_friend = site.get(&fred, &format!("/trips/{trip}")).await.json();
        let by_code = site.absolute(None, Method::Get, &read_path(&code), None).await.json();
        for (who, answer) in [("friend", &by_friend), ("link", &by_code)] {
            let what = format!("{mount:?} {who}");
            assert_eq!(answer["track"]["t"], times, "{what}");
            assert_eq!(answer["trip"]["started_at_ms"], t_of(*left.start()), "{what}");
            assert_eq!(answer["trip"]["ended_at_ms"], t_of(*left.end()), "{what}");
            assert_eq!(leaks(answer, POINTS, Some(&left)), Vec::<usize>::new(), "{what}");
        }
        let line = site.get(&fred, &format!("/trips/lines?{VIEW}&friends=1")).await.json();
        assert_eq!(
            line["features"][0]["properties"]["started_at_ms"],
            t_of(*left.start()),
            "{mount:?}"
        );
        let cells = site
            .get(&fred, &format!("/trips/heat?{VIEW}&z=14&friends=1"))
            .await
            .json();
        assert_eq!(
            cells["cells"]["n"].as_array().expect("cells").len(),
            expected_cells_of(left.clone()),
            "{mount:?}"
        );
        let mine = site.get(&owner, &format!("/trips/heat?{VIEW}&z=14")).await.json();
        assert_eq!(
            mine["cells"]["n"].as_array().expect("cells").len(),
            expected_cells_of(40..=159),
            "{mount:?}: the owner's own heat"
        );
        let shared = site.get(&fred, "/trips/shared").await.json();
        assert_eq!(shared["trips"][0]["started_at_ms"], t_of(*left.start()), "{mount:?}");
        assert_eq!(shared["trips"][0]["totals"]["point_count"], left.count(), "{mount:?}");
        assert_cuts_are_fresh(&trip, &[200], &format!("{mount:?} cut ends")).await?;
    }

    Ok(())
}

/// One stored cut, everything a friend's list can read of it: whether it is empty, its first and last time, its numbers,
/// its box and line, and every cell.
type StoredCut = (
    bool,
    Option<i64>,
    Option<i64>,
    Value,
    Option<String>,
    Option<String>,
    Option<String>,
);

/// Every stored cut of `trip` by its `hide_ends_m`, and where each row lies in its table: a row that was made again
/// lies somewhere else, one that was kept does not.
async fn stored_cuts(trip: &Trip) -> laravel::Result<(BTreeMap<i16, StoredCut>, BTreeMap<i16, String>)> {
    #[derive(db::FromRow)]
    struct Row {
        hide_ends_m: i16,
        place: String,
        empty: bool,
        started_at_ms: Option<i64>,
        ended_at_ms: Option<i64>,
        #[db(json)]
        totals: Value,
        bbox: Option<String>,
        line: Option<String>,
        cells: Option<String>,
    }

    let id = trip.id;
    let rows = db::query!(
        "SELECT hide_ends_m, ctid::text AS place, empty, started_at_ms, ended_at_ms, totals,
                west || ' ' || south || ' ' || east || ' ' || north AS bbox, ST_AsText(line) AS line,
                (SELECT string_agg(ROW(level, x, y, owner_id)::text, ' ' ORDER BY level, x, y) FROM trip_cut_cells cell
                  WHERE cell.trip_id = c.trip_id AND cell.hide_ends_m = c.hide_ends_m) AS cells
           FROM trip_cuts c WHERE trip_id = {id}"
    )
    .select_as::<Row>()
    .await?;

    Ok(rows
        .into_iter()
        .map(|row| {
            let cut = (
                row.empty,
                row.started_at_ms,
                row.ended_at_ms,
                row.totals,
                row.bbox,
                row.line,
                row.cells,
            );
            ((row.hide_ends_m, cut), (row.hide_ends_m, row.place))
        })
        .unzip())
}

/// The trip `uuid` as it is stored now.
async fn stored_trip(uuid: &str) -> laravel::Result<Trip> {
    let uuid = laravel::str::Uuid::parse_str(uuid).expect("a uuid");

    Ok(Trip::with_uuid(uuid).await?.expect("the trip"))
}

/// The stored cuts are for exactly `lengths`, and each is what the trip's points give when it is made from nothing.
async fn assert_cuts_are_fresh(uuid: &str, lengths: &[i16], what: &str) -> laravel::Result<()> {
    let trip = stored_trip(uuid).await?;
    let fixes = trip.fixes().await?;
    let (stored, _) = stored_cuts(&trip).await?;
    assert_eq!(stored.keys().copied().collect::<Vec<_>>(), lengths, "{what}");
    for (hide, (empty, started, ended, totals, ..)) in &stored {
        let cut = Cut::of(&fixes, *hide);
        assert_eq!(
            (*empty, *started, *ended),
            (cut.is_empty(), cut.started_at_ms, cut.ended_at_ms),
            "{what}: {hide} m"
        );
        assert_eq!(totals["point_count"], cut.totals.point_count, "{what}: {hide} m");
    }

    refresh_cuts(trip.id, &fixes).await?;
    assert_eq!(stored, stored_cuts(&trip).await?.0, "{what}: made from nothing");

    Ok(())
}

/// **No stored cut outlives the points it was made from.** Every cut is spoiled before each change of the points, so a
/// cut the change leaves alone is seen, whichever length it has.
#[laravel::test]
async fn every_way_the_points_of_a_shared_trip_change_makes_every_cut_again(app: Application) -> laravel::Result<()> {
    const LENGTHS: [i16; 5] = [0, 100, 200, 500, 2000];

    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let owner = site.person("mari").await?;
        let trip = site.ended_walk(&owner, POINTS).await;
        let shares = format!("/trips/{trip}/shares");
        for (at, hide) in [0, 100, 500, 2000].into_iter().enumerate() {
            let friend = site.person(&format!("venn{at}")).await?;
            let friendship = site.befriend(&owner, &friend).await;
            site.post(
                &owner,
                &shares,
                json!({ "kind": "friend", "friends": [friendship], "hide_ends_m": hide }),
            )
            .await
            .assert_status(201);
        }
        site.post(&owner, &shares, json!({ "kind": "all_friends", "hide_ends_m": 200 }))
            .await
            .assert_status(201);
        assert_cuts_are_fresh(&trip, &LENGTHS, "shared").await?;

        let points = format!("/trips/{trip}/points");
        let ended = json!({ "ended_at_ms": T0 + 7_200_000 });
        for (what, method, route, body) in [
            (
                "a late batch",
                Method::Post,
                points.clone(),
                Some(json!({ "points": walk(POINTS, 40) })),
            ),
            (
                "a deleted stretch in the middle",
                Method::Delete,
                format!("{points}?ranges=100-119"),
                None,
            ),
            ("a deleted start", Method::Delete, format!("{points}?ranges=0-9"), None),
            (
                "a deleted end",
                Method::Delete,
                format!("{points}?ranges=230-239"),
                None,
            ),
            ("ended again", Method::Patch, format!("/trips/{trip}"), Some(ended)),
            (
                "cut ends",
                Method::Post,
                format!("/trips/{trip}/trim"),
                Some(json!({ "from_seq": 30, "to_seq": 200 })),
            ),
        ] {
            let what = format!("{mount:?} {what}");
            let id = stored_trip(&trip).await?.id;
            db::query!(
                "UPDATE trip_cuts SET empty = false, started_at_ms = 1, ended_at_ms = 1, line = NULL WHERE trip_id = {id}"
            )
            .update()
            .await?;
            db::query!("UPDATE trip_cut_cells SET x = x + 1000000 WHERE trip_id = {id}")
                .update()
                .await?;

            site.send(Some(&owner), method, &route, body).await.assert_ok();
            assert_cuts_are_fresh(&trip, &LENGTHS, &what).await?;
        }
    }

    Ok(())
}

/// A change of the shares alone makes only the cut that is missing. What it keeps is the cut the points give, and what
/// no share uses any more is gone, with its cells.
#[laravel::test]
async fn a_change_of_the_shares_keeps_the_cuts_that_are_still_right(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let owner = site.person("mari").await?;
        let (fred, frida) = (site.person("fred").await?, site.person("frida").await?);
        let (first, second) = (site.befriend(&owner, &fred).await, site.befriend(&owner, &frida).await);
        let uuid = site.ended_walk(&owner, POINTS).await;
        let trip = stored_trip(&uuid).await?;
        let shares = format!("/trips/{uuid}/shares");
        let mut ids = BTreeMap::new();
        let mut places = BTreeMap::new();

        // The step, the share it is on, the request, and the lengths in force after it.
        let friend = |id: u64, hide: u32| json!({ "kind": "friend", "friends": [id], "hide_ends_m": hide });
        let steps: [(&str, &str, Method, Value, &[i16]); 9] = [
            ("a first share", "fred", Method::Post, friend(first, 200), &[200]),
            (
                "a second at the same length",
                "frida",
                Method::Post,
                friend(second, 200),
                &[200],
            ),
            (
                "one for everyone at another",
                "all",
                Method::Post,
                json!({ "kind": "all_friends", "hide_ends_m": 500 }),
                &[200, 500],
            ),
            (
                "only the GPX right",
                "fred",
                Method::Patch,
                json!({ "gpx": true }),
                &[200, 500],
            ),
            (
                "a new length",
                "all",
                Method::Patch,
                json!({ "hide_ends_m": 100 }),
                &[100, 200],
            ),
            (
                "a length another share has",
                "all",
                Method::Patch,
                json!({ "hide_ends_m": 200 }),
                &[200],
            ),
            (
                "the same friend again, nothing hidden",
                "fred",
                Method::Post,
                friend(first, 0),
                &[0, 200],
            ),
            (
                "one withdrawn, its length still used",
                "frida",
                Method::Delete,
                Value::Null,
                &[0, 200],
            ),
            ("the last at its length", "all", Method::Delete, Value::Null, &[0]),
        ];
        for (what, share, method, body, lengths) in steps {
            let what = format!("{mount:?} {what}");
            let answer = match method {
                Method::Post => site.post(&owner, &shares, body).await,
                _ => {
                    let id = &ids[share];
                    let body = (!body.is_null()).then_some(body);
                    site.send(Some(&owner), method, &format!("{shares}/{id}"), body).await
                }
            };
            assert!(answer.status().is_success(), "{what}: {}", answer.text());
            if matches!(method, Method::Post) {
                ids.insert(
                    share,
                    answer.json()["shares"][0]["id"].as_str().expect("an id").to_owned(),
                );
            }

            let (_, now) = stored_cuts(&trip).await?;
            for (hide, place) in &now {
                if let Some(before) = places.get(hide) {
                    assert_eq!(place, before, "{what}: the cut at {hide} m was right and is kept");
                }
            }
            assert_cuts_are_fresh(&uuid, lengths, &what).await?;
            places = stored_cuts(&trip).await?.1;
        }

        // A trip that is being recorded again keeps no cut to be believed later: its end makes them.
        let id = trip.id;
        db::query!("UPDATE trips SET ended_at = NULL WHERE id = {id}")
            .update()
            .await?;
        site.patch(&owner, &format!("{shares}/{}", ids["fred"]), json!({ "gpx": false }))
            .await
            .assert_ok();
        assert_eq!(stored_cuts(&trip).await?.0.len(), 0, "{mount:?} running again");
    }

    Ok(())
}

/// How many cells the visible part of the walk is in.
fn expected_cells_of(range: RangeInclusive<usize>) -> usize {
    cells_of(&fixes_of(range)).len()
}

#[laravel::test]
async fn a_trip_too_short_to_show_anything_after_the_cut_answers_an_empty_track(
    app: Application,
) -> laravel::Result<()> {
    let now: laravel::time::Timestamp = "2026-12-29T12:00:00Z".parse().unwrap();
    app.travel_to(now.in_tz("UTC").unwrap());
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let owner = site.person("mari").await?;
        let fred = site.person("fred").await?;
        let friendship = site.befriend(&owner, &fred).await;
        let trip = site.ended_walk(&owner, 30).await;
        let share = site
            .post(
                &owner,
                &format!("/trips/{trip}/shares"),
                json!({ "kind": "friend", "friends": [friendship], "hide_ends_m": 200 }),
            )
            .await;
        share.assert_status(201);

        let read = site.get(&fred, &format!("/trips/{trip}")).await;
        read.assert_ok();
        let preview = site.preview(&fred, &trip).await;
        preview.assert_ok();
        assert_private(&preview, "empty friend cut");
        assert_eq!(preview.text(), read.text());
        let json = read.json();
        assert_eq!(
            json["trip"]["cut"],
            json!({ "start_m": 200, "end_m": 200, "empty": true })
        );
        assert_eq!(json["track"]["count"], 0);
        assert_eq!(json["track"]["t"], json!([]));
        assert_eq!(json["trip"]["totals"]["point_count"], 0);
        for absent in ["bbox", "started_at_ms", "ended_at_ms"] {
            assert!(
                json["trip"].get(absent).is_none(),
                "{absent} has no value: {}",
                json["trip"]
            );
        }
        assert_eq!(leaks(&json, 30, None), Vec::<usize>::new());

        if mount == Mount::Api {
            // Use the very same walk for the two mobile reads. The grant code never enters a fixture.
            let list = site.get(&fred, "/trips/shared").await;
            list.assert_ok();
            let link = site
                .post(
                    &owner,
                    &format!("/trips/{trip}/shares"),
                    json!({"kind":"link", "hide_ends_m":200, "expires_in_days":null}),
                )
                .await;
            link.assert_status(201);
            let link = link.json();
            let code = link["shares"][0]["code"].as_str().unwrap();
            let public = app.get(format!("/api/shared/{code}")).await;
            public.assert_ok();
            let mut list = list.json();
            let mut public = public.json();
            assert_eq!(list["trips"][0]["new"], true);
            for summary in [&mut list["trips"][0], &mut public["trip"]] {
                assert_eq!(summary["uuid"], trip);
                summary["uuid"] = json!("10000000-0000-4000-8000-000000000001");
            }
            support::answers::check("shared-list-empty", list);
            support::answers::check("shared-link-empty", public);
        }
        // It draws nothing and heats nothing.
        let lines = site.get(&fred, &format!("/trips/lines?{VIEW}&friends=1")).await.json();
        assert_eq!(lines["features"], json!([]));
        let heat = site
            .get(&fred, &format!("/trips/heat?{VIEW}&z=14&friends=1"))
            .await
            .json();
        assert_eq!(heat["cells"]["n"], json!([]));
    }

    Ok(())
}

/// A coordinate as a line or a drawing says it: five decimals.
fn five(value: f64) -> f64 {
    (value * 1e5).round() / 1e5
}

/// A walk that turns sharply every 10th point, so that its drawing has more turns than the server sends vertices.
fn zigzag(count: usize) -> Vec<Value> {
    (0..count)
        .map(|index| {
            let across = (index % 20).abs_diff(10) as f64;
            json!({ "seq": index, "t": t_of(index), "lat": lat_of(index), "lon": 10.0 + 0.0006 * across })
        })
        .collect()
}

#[laravel::test]
async fn the_drawing_of_a_shared_trip_is_a_few_points_of_its_cut_and_none_of_a_hidden_end(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("mari").await?;
    let fred = site.person("fred").await?;
    let friendship = site.befriend(&owner, &fred).await;
    let share = json!({ "kind": "friend", "friends": [friendship], "hide_ends_m": 500 });

    let trip = laravel::str::uuid().to_string();
    site.put(&owner, &format!("/trips/{trip}"), json!({ "started_at_ms": T0 }))
        .await
        .assert_status(201);
    for batch in zigzag(1000).chunks(500) {
        site.post(&owner, &format!("/trips/{trip}/points"), json!({ "points": batch }))
            .await
            .assert_ok();
    }
    site.patch(
        &owner,
        &format!("/trips/{trip}"),
        json!({ "ended_at_ms": T0 + 6_000_000 }),
    )
    .await
    .assert_ok();
    site.post(&owner, &format!("/trips/{trip}/shares"), share)
        .await
        .assert_status(201);

    let places = |track: &Value| -> Vec<(f64, f64)> {
        let (lon, lat) = (track["lon"].as_array().unwrap(), track["lat"].as_array().unwrap());
        lon.iter()
            .zip(lat)
            .map(|(lon, lat)| (five(lon.as_f64().unwrap()), five(lat.as_f64().unwrap())))
            .collect()
    };
    let whole = places(&site.get(&owner, &format!("/trips/{trip}")).await.json()["track"]);
    let cut = places(&site.get(&fred, &format!("/trips/{trip}")).await.json()["track"]);
    assert_eq!(whole.len(), 1000);
    let hidden: Vec<&(f64, f64)> = whole.iter().filter(|place| !cut.contains(place)).collect();
    assert!(hidden.len() > 10, "the cut hides something: {}", hidden.len());

    let list = site.get(&fred, "/trips/shared?unseen_first=1").await;
    list.assert_ok();
    let row = list.json()["trips"][0].clone();
    let drawn: Vec<(f64, f64)> = row["drawing"]
        .as_array()
        .expect("a drawing")
        .iter()
        .flat_map(|line| line.as_array().expect("a line"))
        .map(|place| (place[0].as_f64().unwrap(), place[1].as_f64().unwrap()))
        .collect();
    assert!((20..=64).contains(&drawn.len()), "a few points: {}", drawn.len());
    for place in &drawn {
        assert!(cut.contains(place), "{place:?} is not a point of the cut");
        assert!(!hidden.contains(&place), "{place:?} is of a hidden end");
    }
    assert_eq!(drawn.first(), cut.first(), "it starts where the cut starts");
    assert_eq!(drawn.last(), cut.last(), "and ends where it ends");

    // A trip with nothing left after the cut has nothing to draw.
    let short = site.ended_walk(&owner, 30).await;
    site.post(
        &owner,
        &format!("/trips/{short}/shares"),
        json!({ "kind": "friend", "friends": [friendship], "hide_ends_m": 500 }),
    )
    .await
    .assert_status(201);
    let list = site.get(&fred, "/trips/shared").await.json();
    let row = list["trips"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["uuid"] == json!(short))
        .expect("the short trip is listed");
    assert!(row.get("drawing").is_none(), "{row}");

    Ok(())
}

#[laravel::test]
async fn the_drawing_of_a_trip_in_very_many_parts_stays_a_few_points_of_its_longest_ones(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("mari").await?;
    let fred = site.person("fred").await?;
    let friendship = site.befriend(&owner, &fred).await;

    let trip = laravel::str::uuid().to_string();
    site.put(&owner, &format!("/trips/{trip}"), json!({ "started_at_ms": T0 }))
        .await
        .assert_status(201);
    // One part of 400 points, then a new one at every fourth: 150 short ones.
    let mut points = zigzag(1000);
    for index in (400..1000).step_by(4) {
        points[index]["new_segment"] = json!(true);
    }
    for batch in points.chunks(500) {
        site.post(&owner, &format!("/trips/{trip}/points"), json!({ "points": batch }))
            .await
            .assert_ok();
    }
    site.patch(
        &owner,
        &format!("/trips/{trip}"),
        json!({ "ended_at_ms": T0 + 6_000_000 }),
    )
    .await
    .assert_ok();
    site.post(
        &owner,
        &format!("/trips/{trip}/shares"),
        json!({ "kind": "friend", "friends": [friendship], "hide_ends_m": 500 }),
    )
    .await
    .assert_status(201);

    let places = |track: &Value| -> Vec<(f64, f64)> {
        let (lon, lat) = (track["lon"].as_array().unwrap(), track["lat"].as_array().unwrap());
        lon.iter()
            .zip(lat)
            .map(|(lon, lat)| (five(lon.as_f64().unwrap()), five(lat.as_f64().unwrap())))
            .collect()
    };
    let whole = places(&site.get(&owner, &format!("/trips/{trip}")).await.json()["track"]);
    let track = site.get(&fred, &format!("/trips/{trip}")).await.json()["track"].clone();
    assert!(track["starts"].as_array().unwrap().len() > 100, "many parts: {track}");
    let cut = places(&track);

    let list = site.get(&fred, "/trips/shared").await;
    list.assert_ok();
    let row = list.json()["trips"][0].clone();
    let parts = row["drawing"].as_array().expect("a drawing");
    let drawn: Vec<(f64, f64)> = parts
        .iter()
        .flat_map(|line| line.as_array().expect("a line"))
        .map(|place| (place[0].as_f64().unwrap(), place[1].as_f64().unwrap()))
        .collect();
    assert!(drawn.len() <= 64, "{} points in {} parts", drawn.len(), parts.len());
    assert!(parts.iter().all(|line| line.as_array().unwrap().len() >= 2), "{row}");
    let hidden: Vec<&(f64, f64)> = whole.iter().filter(|place| !cut.contains(place)).collect();
    assert!(hidden.len() > 10, "the cut hides something: {}", hidden.len());
    for place in &drawn {
        assert!(cut.contains(place), "{place:?} is not a point of the cut");
        assert!(!hidden.contains(&place), "{place:?} is of a hidden end");
    }
    // The longest part, which is the first, is one of those kept, from where the cut starts.
    assert_eq!(drawn.first(), cut.first());

    Ok(())
}

/// What `who` is shown of the one trip `uuid` in the three lists at once: its line, its heat cells and its row of
/// "shared with me", as `(line, cells, row)`.
async fn the_three_lists(site: &Site<'_>, who: &Person, uuid: &str) -> (Value, BTreeMap<Cell, u64>, Value) {
    let lines = site.get(who, &format!("/trips/lines?{VIEW}&friends=1")).await.json();
    let line = lines["features"]
        .as_array()
        .unwrap()
        .iter()
        .find(|feature| feature["properties"]["uuid"] == uuid)
        .map_or(Value::Null, |feature| feature["geometry"]["coordinates"].clone());
    let heat = site
        .get(who, &format!("/trips/heat?{VIEW}&z=14&friends=1"))
        .await
        .json();
    let cells = (0..heat["cells"]["n"].as_array().unwrap().len())
        .map(|at| {
            (
                cell_of(
                    heat["cells"]["lat"][at].as_f64().unwrap(),
                    heat["cells"]["lon"][at].as_f64().unwrap(),
                ),
                heat["cells"]["n"][at].as_u64().unwrap(),
            )
        })
        .collect();
    let shared = site.get(who, "/trips/shared").await.json();
    let row = shared["trips"]
        .as_array()
        .unwrap()
        .iter()
        .find(|trip| trip["uuid"] == uuid)
        .cloned()
        .unwrap_or(Value::Null);

    (line, cells, row)
}

#[laravel::test]
async fn changing_how_much_a_share_hides_changes_the_line_the_heat_and_the_list_at_once_in_both_directions(
    app: Application,
) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let owner = site.person("mari").await?;
        let (fred, frida) = (site.person("fred").await?, site.person("frida").await?);
        let with_fred = site.befriend(&owner, &fred).await;
        site.befriend(&owner, &frida).await;

        // One trip for each kind of share, so that each list holds exactly one trip of the owner's.
        let named = site.ended_walk(&owner, POINTS).await;
        let everyone = site.ended_walk(&owner, POINTS).await;
        let made = site
            .post(
                &owner,
                &format!("/trips/{named}/shares"),
                json!({ "kind": "friend", "friends": [with_fred], "hide_ends_m": 200 }),
            )
            .await;
        made.assert_status(201);
        let named_share = made.json()["shares"][0]["id"].as_str().unwrap().to_owned();
        let made = site
            .post(
                &owner,
                &format!("/trips/{everyone}/shares"),
                json!({ "kind": "all_friends", "hide_ends_m": 200 }),
            )
            .await;
        made.assert_status(201);
        let everyone_share = made.json()["shares"][0]["id"].as_str().unwrap().to_owned();

        let round = |value: f64| (value * 1e5).round() / 1e5;
        let expect = |hide: f64| {
            let range = visible(POINTS, hide).expect("a walk long enough");
            let (first, last) = (*range.start(), *range.end());
            let cells: BTreeMap<Cell, u64> = cells_of(&fixes_of(range.clone()))
                .into_iter()
                .map(|cell| (cell, 1))
                .collect();
            (
                json!([[[10.0, round(lat_of(first))], [10.0, round(lat_of(last))]]]),
                cells,
                (range.count(), t_of(first), t_of(last)),
            )
        };

        // 200 → 500 (more hidden) → 100 (less) → 0 (nothing) → 1000 → 200, each seen at once. Fred is also a
        // friend of the `all_friends` trip, so his heat is the two trips' cells, each cut as its share says (the
        // walks are the same, so a cell they share is `2`).
        let mut hidden_of_everyone = 200_u32;
        let add = |into: &mut BTreeMap<Cell, u64>, from: BTreeMap<Cell, u64>| {
            for (cell, n) in from {
                *into.entry(cell).or_insert(0) += n;
            }
        };
        for hide in [500_u32, 100, 0, 1000, 200] {
            for (reader, trip, share) in [(&fred, &named, &named_share), (&frida, &everyone, &everyone_share)] {
                let changed = site
                    .patch(
                        &owner,
                        &format!("/trips/{trip}/shares/{share}"),
                        json!({ "hide_ends_m": hide }),
                    )
                    .await;
                changed.assert_ok();
                if trip == &everyone {
                    hidden_of_everyone = hide;
                }

                let (line, cells, row) = the_three_lists(&site, reader, trip).await;
                let (want_line, mut want_cells, (count, started, ended)) = expect(f64::from(hide));
                if reader.username() == fred.username() {
                    add(&mut want_cells, expect(f64::from(hidden_of_everyone)).1);
                }
                let audience = if trip == &everyone {
                    "all friends"
                } else {
                    "named friend"
                };
                let what = format!("{mount:?} {audience} hides {hide}");
                assert_eq!(line, want_line, "{what}: the line");
                assert_eq!(cells, want_cells, "{what}: the heat");
                assert_eq!(row["totals"]["point_count"], count, "{what}: the row's numbers");
                assert_eq!(row["started_at_ms"], started, "{what}");
                assert_eq!(row["ended_at_ms"], ended, "{what}");
                assert_eq!(row["cut"]["start_m"], hide, "{what}");
                assert_eq!(row["cut"]["end_m"], hide, "{what}");
            }
        }
    }

    Ok(())
}

#[laravel::test]
async fn a_friends_heat_at_a_coarse_zoom_counts_trips_in_each_cell_cut_as_the_shares_say(
    app: Application,
) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let owner = site.person("mari").await?;
        let fred = site.person("fred").await?;
        let with_fred = site.befriend(&owner, &fred).await;

        // The same 2.5 km walk three times, cut 200 m, 500 m and 1000 m: in a coarse cell they are three trips,
        // never the sum of the fine cells they cross.
        let hides = [200.0, 500.0, 1000.0];
        for hide in hides {
            let trip = site.ended_walk(&owner, POINTS).await;
            site.post(
                &owner,
                &format!("/trips/{trip}/shares"),
                json!({ "kind": "friend", "friends": [with_fred], "hide_ends_m": hide as u32 }),
            )
            .await
            .assert_status(201);
        }

        for zoom in [14_u32, 12, 11, 10, 9, 8, 6] {
            let answer = site.get(&fred, &format!("/trips/heat?{VIEW}&z={zoom}&friends=1")).await;
            answer.assert_ok();
            let json = answer.json();
            let exponent = turlink_core::cells::exponent_for_zoom(zoom);
            let mut expected: BTreeMap<Cell, u64> = BTreeMap::new();
            for hide in hides {
                let mut cells: Vec<Cell> = cells_of(&fixes_of(left_of(hide)))
                    .into_iter()
                    .map(|cell| cell.at(exponent))
                    .collect();
                cells.sort_unstable();
                cells.dedup();
                for cell in cells {
                    *expected.entry(cell).or_insert(0) += 1;
                }
            }
            let got: BTreeMap<Cell, u64> = (0..json["cells"]["n"].as_array().unwrap().len())
                .map(|at| {
                    (
                        cell_of(
                            json["cells"]["lat"][at].as_f64().unwrap(),
                            json["cells"]["lon"][at].as_f64().unwrap(),
                        )
                        .at(exponent),
                        json["cells"]["n"][at].as_u64().unwrap(),
                    )
                })
                .collect();
            assert_eq!(json["cell_m"], 50 * (1_u64 << exponent), "{mount:?} z={zoom}");
            assert_eq!(got, expected, "{mount:?} z={zoom}: distinct trips, cut by each share");
            assert!(
                got.values().all(|n| *n <= 3),
                "{mount:?} z={zoom}: never more than the three trips"
            );
            if zoom <= 10 {
                // A coarse cell holds many fine ones of every trip: the count is the trips, not their sum.
                assert!(got.values().any(|n| *n == 3), "{mount:?} z={zoom}");
            }
        }
        // The cell of a hidden start is counted for the shorter cuts only where a trip's visible part reaches it:
        // at the finest size the first 200 m (16 cells of the walk's 12.5 m legs) are in no cell at all.
        let finest = site
            .get(&fred, &format!("/trips/heat?{VIEW}&z=14&friends=1"))
            .await
            .json();
        let start = cell_of(lat_of(0), 10.0);
        let hidden_start = cells_of(&fixes_of(0..=*left_of(200.0).start() - 1));
        for cell in hidden_start
            .into_iter()
            .filter(|cell| *cell != cell_of(lat_of(*left_of(200.0).start()), 10.0))
        {
            let found = (0..finest["cells"]["n"].as_array().unwrap().len()).any(|at| {
                cell_of(
                    finest["cells"]["lat"][at].as_f64().unwrap(),
                    finest["cells"]["lon"][at].as_f64().unwrap(),
                ) == cell
            });
            assert!(!found, "{mount:?}: the cell {cell:?} is of the hidden start {start:?}");
        }
    }

    Ok(())
}

/// The friends' heat is read from the friends' own cut cells (`trip_cut_cells_by_owner`) and then kept only where
/// a share covers the viewer. So a cut cell must name its trip's owner, and a friend's trip that is shared with
/// somebody else, or cut for somebody else, must not reach a viewer's heat.
#[laravel::test]
async fn a_cut_cell_names_the_owner_of_its_trip_and_a_friends_trip_shared_with_someone_else_is_not_in_my_heat(
    app: Application,
) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let owner = site.person("mari").await?;
        let fred = site.person("fred").await?;
        let pia = site.person("pia").await?;
        let with_fred = site.befriend(&owner, &fred).await;
        let with_pia = site.befriend(&owner, &pia).await;
        // Fred is also a friend of Pia's, so that the viewer has friends whose cells are in the same view.
        site.befriend(&fred, &pia).await;

        // One walk, shared with Pia only, 500 m cut; a second, shared with both, cut 200 m for Fred and 500 m for the rest.
        let for_pia = site.ended_walk(&owner, POINTS).await;
        site.post(
            &owner,
            &format!("/trips/{for_pia}/shares"),
            json!({ "kind": "friend", "friends": [with_pia], "hide_ends_m": 500 }),
        )
        .await
        .assert_status(201);
        let for_both = site.ended_walk(&owner, POINTS).await;
        for (friendship, hide) in [(with_fred, 200), (with_pia, 500)] {
            site.post(
                &owner,
                &format!("/trips/{for_both}/shares"),
                json!({ "kind": "friend", "friends": [friendship], "hide_ends_m": hide }),
            )
            .await
            .assert_status(201);
        }

        let wrong_owner = db::query!(
            "SELECT count(*) FROM trip_cut_cells c JOIN trips t ON t.id = c.trip_id WHERE c.owner_id <> t.user_id"
        )
        .select_one_as::<i64>()
        .await?
        .unwrap_or_default();
        let cells = db::query!("SELECT count(*) FROM trip_cut_cells")
            .select_one_as::<i64>()
            .await?
            .unwrap_or_default();
        assert_eq!(wrong_owner, 0, "{mount:?}: every cut cell names its trip's owner");
        assert!(cells > 0, "{mount:?}");

        // Fred reads the trip shared with him cut 200 m, once, and nothing of the trip shared with Pia alone.
        let heat = site
            .get(&fred, &format!("/trips/heat?{VIEW}&z=14&friends=1"))
            .await
            .json();
        let cuts: BTreeMap<Cell, u64> = (0..heat["cells"]["n"].as_array().unwrap().len())
            .map(|at| {
                (
                    cell_of(
                        heat["cells"]["lat"][at].as_f64().unwrap(),
                        heat["cells"]["lon"][at].as_f64().unwrap(),
                    )
                    .at(0),
                    heat["cells"]["n"][at].as_u64().unwrap(),
                )
            })
            .collect();
        let mut expected: Vec<Cell> = cells_of(&fixes_of(left_of(200.0)))
            .into_iter()
            .map(|cell| cell.at(0))
            .collect();
        expected.sort_unstable();
        expected.dedup();
        assert_eq!(
            cuts.keys().copied().collect::<Vec<_>>(),
            expected,
            "{mount:?}: the 200 m cut of one trip"
        );
        assert!(
            cuts.values().all(|n| *n == 1),
            "{mount:?}: one trip, never the one shared with Pia"
        );
    }

    Ok(())
}

/// The friends' heat by every path of the model (`heat_within`), each against cells worked out here from the walk:
/// the answer held at 0, 1, 2 (the fetch), 3 and 4 doublings (the database counts) and with no room for the fetch at
/// all. In the world: Fred's own walk, Mari's walk shared with Fred cut 300 m **and** with Pia cut 0 m (a decoy cut of
/// the same trip that Fred must not be shown), and a walk of Mari's shared with Pia alone.
#[laravel::test]
async fn the_friends_heat_is_the_same_by_the_fetch_and_by_the_database_with_decoys_that_must_not_count(
    app: Application,
) -> laravel::Result<()> {
    use app::models::{Limits, heat_within};

    let site = Site::on(&app, Mount::Api);
    let mari = site.person("mari").await?;
    let fred = site.person("fred").await?;
    let pia = site.person("pia").await?;
    let with_fred = site.befriend(&mari, &fred).await;
    let with_pia = site.befriend(&mari, &pia).await;

    site.ended_walk(&fred, POINTS).await;
    let shared = site.ended_walk(&mari, POINTS).await;
    let for_pia_only = site.ended_walk(&mari, POINTS).await;
    for (trip, friendship, hide) in [
        (&shared, with_fred, 300),
        (&shared, with_pia, 0),
        (&for_pia_only, with_pia, 100),
    ] {
        site.post(
            &mari,
            &format!("/trips/{trip}/shares"),
            json!({ "kind": "friend", "friends": [friendship], "hide_ends_m": hide }),
        )
        .await
        .assert_status(201);
    }

    // What Fred may see: his own whole walk and the 300 m cut of Mari's; never her 0 m cut or her other walk.
    let walks = [fixes_of(0..=POINTS - 1), fixes_of(left_of(300.0))];
    let bbox = [9.9995, 59.9, 10.0005, 60.1];
    let expected_at = |exponent: u32| {
        let (south_west, north_east) = turlink_core::cells::span(bbox, exponent);
        let mut counts: BTreeMap<Cell, u64> = BTreeMap::new();
        for walk in &walks {
            let mut cells: Vec<Cell> = cells_of(walk).into_iter().map(|cell| cell.at(exponent)).collect();
            cells.sort_unstable();
            cells.dedup();
            for cell in cells.into_iter().filter(|cell| {
                (south_west.x..=north_east.x).contains(&cell.x) && (south_west.y..=north_east.y).contains(&cell.y)
            }) {
                *counts.entry(cell).or_insert(0) += 1;
            }
        }
        counts
    };

    for doublings in 0..=4_u32 {
        let max_cells = expected_at(doublings).len();
        let first_fit = (0..=13)
            .find(|exponent| expected_at(*exponent).len() <= max_cells)
            .unwrap();
        assert_eq!(
            first_fit, doublings,
            "the cap must make the answer {doublings} doublings up"
        );
        let expected = expected_at(doublings);
        assert!(expected.values().any(|n| *n == 2), "a cell of both walks");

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
            let heat = heat_within(fred.id(), bbox, 13, true, limits).await?;
            assert_eq!(heat.cell_m, 50 << doublings, "{what}, {doublings} doublings up");
            let got: BTreeMap<Cell, u64> = (0..heat.n.len())
                .map(|at| (cell_of(heat.lat[at], heat.lon[at]).at(doublings), heat.n[at] as u64))
                .collect();
            assert_eq!(got, expected, "{what}, {doublings} doublings up");
        }
    }

    Ok(())
}

#[laravel::test]
async fn a_friend_removed_and_added_again_reads_the_shares_with_everyone_again_and_never_the_old_one_by_name(
    app: Application,
) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let owner = site.person("mari").await?;
        let fred = site.person("fred").await?;
        let first = site.befriend(&owner, &fred).await;
        let (by_name, for_all) = (
            site.ended_walk(&owner, POINTS).await,
            site.ended_walk(&owner, POINTS).await,
        );
        site.post(
            &owner,
            &format!("/trips/{by_name}/shares"),
            json!({ "kind": "friend", "friends": [first], "hide_ends_m": 200 }),
        )
        .await
        .assert_status(201);
        site.post(
            &owner,
            &format!("/trips/{for_all}/shares"),
            json!({ "kind": "all_friends", "hide_ends_m": 500 }),
        )
        .await
        .assert_status(201);
        site.get(&fred, &format!("/trips/{by_name}")).await.assert_ok();

        // Removed: both are gone to him at once, and no share is addressed to the ended friendship any more.
        site.delete(&owner, &format!("/friends/{first}"))
            .await
            .assert_status(204);
        for trip in [&by_name, &for_all] {
            assert_eq!(
                site.get(&fred, &format!("/trips/{trip}")).await.status().as_u16(),
                404,
                "{mount:?}"
            );
        }
        assert_eq!(site.get(&fred, "/trips/shared").await.json()["trips"], json!([]));

        // Added again, by the other one this time: a new friendship.
        let second = site.befriend(&fred, &owner).await;
        assert_ne!(first, second, "{mount:?}: a friendship of its own");

        // The share with everyone reaches him again, at its own cut; the one by name does not come back.
        let read = site.get(&fred, &format!("/trips/{for_all}")).await;
        read.assert_ok();
        assert_cut_answer(
            &read.json(),
            500.0,
            "friend",
            &format!("{mount:?} the share with everyone"),
        );
        assert_eq!(
            site.get(&fred, &format!("/trips/{by_name}")).await.status().as_u16(),
            404,
            "{mount:?}"
        );
        let listed = site.get(&fred, "/trips/shared").await.json();
        let uuids: Vec<&str> = listed["trips"]
            .as_array()
            .unwrap()
            .iter()
            .map(|trip| trip["uuid"].as_str().unwrap())
            .collect();
        assert_eq!(
            uuids,
            [for_all.as_str()],
            "{mount:?}: only what is shared with everyone"
        );
        let shares = site.get(&owner, &format!("/trips/{by_name}/shares")).await.json();
        assert_eq!(
            shares["shares"],
            json!([]),
            "{mount:?}: the share by name ended with the friendship"
        );
        // The owner can share by name with the new friendship, and then he reads it.
        site.post(
            &owner,
            &format!("/trips/{by_name}/shares"),
            json!({ "kind": "friend", "friends": [second], "hide_ends_m": 200 }),
        )
        .await
        .assert_status(201);
        site.get(&fred, &format!("/trips/{by_name}")).await.assert_ok();
    }

    Ok(())
}

#[laravel::test]
async fn a_share_is_a_right_to_read_and_every_write_route_of_the_trip_and_its_shares_stays_the_owners(
    app: Application,
) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let world = World::build(&site).await?;
        let (a, b) = (&world.a, &world.b);
        // f1 has a `friend` share on `a` and the `all_friends` share on `b`; the share id of `a` is in the owner's list.
        let shares = site.get(&world.owner, &format!("/trips/{a}/shares")).await.json();
        let share_id = shares["shares"]
            .as_array()
            .unwrap()
            .iter()
            .find(|share| share["kind"] == "friend")
            .expect("a friend share")["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let before_a = site.get(&world.owner, &format!("/trips/{a}")).await.text();
        let before_shares = shares.to_string();

        for (who, trip) in [(&world.f1, a), (&world.f1, b), (&world.f2, b), (&world.f3, b)] {
            let writes = [
                (Method::Put, format!("/trips/{trip}"), json!({ "started_at_ms": T0 })),
                (Method::Patch, format!("/trips/{trip}"), json!({ "name": "Taken" })),
                (Method::Delete, format!("/trips/{trip}"), json!({})),
                (
                    Method::Post,
                    format!("/trips/{trip}/points"),
                    json!({ "points": [{ "seq": 500, "t": T0, "lat": 60.0, "lon": 10.0 }] }),
                ),
                (Method::Delete, format!("/trips/{trip}/points?ranges=0-10"), json!({})),
                (Method::Post, format!("/trips/{trip}/trim"), json!({ "from_seq": 10 })),
                // The ten-minute code is the owner's whole trip: a friend with a share gets no such code.
                (Method::Post, format!("/trips/{trip}/view"), json!({})),
                (Method::Get, format!("/trips/{trip}/shares"), json!({})),
                (Method::Post, format!("/trips/{trip}/shares"), json!({ "kind": "link" })),
                (
                    Method::Post,
                    format!("/trips/{trip}/shares"),
                    json!({ "kind": "all_friends", "hide_ends_m": 0 }),
                ),
                (
                    Method::Patch,
                    format!("/trips/{trip}/shares/{share_id}"),
                    json!({ "hide_ends_m": 0, "gpx": true }),
                ),
                (Method::Delete, format!("/trips/{trip}/shares/{share_id}"), json!({})),
            ];
            for (method, route, body) in writes {
                let answer = site.send(Some(who), method, &route, Some(body)).await;
                assert_eq!(
                    answer.status().as_u16(),
                    404,
                    "{mount:?} {method:?}: a reader cannot modify the trip"
                );
                assert_private(&answer, "trip response");
            }
        }

        // Nothing changed: the trip, its points, its shares and the codes are as the owner left them.
        assert_eq!(
            site.get(&world.owner, &format!("/trips/{a}")).await.text(),
            before_a,
            "{mount:?}"
        );
        assert_eq!(
            site.get(&world.owner, &format!("/trips/{a}/shares"))
                .await
                .json()
                .to_string(),
            before_shares,
            "{mount:?}"
        );
        site.get(&world.owner, &format!("/trips/{b}")).await.assert_ok();
        // And the friend still reads what the share gave and no more.
        site.get(&world.f1, &format!("/trips/{a}")).await.assert_ok();
        assert_eq!(
            db::query!("SELECT count(*) FROM trip_shares WHERE kind = 'view' AND trip_id = (SELECT id FROM trips WHERE uuid::text = {a})")
                .select_one_as::<i64>()
                .await?
                .unwrap_or_default(),
            1,
            "only the owner's view code of the world exists"
        );
    }

    Ok(())
}

#[laravel::test]
async fn what_is_shared_with_me_is_read_a_page_at_a_time_by_a_cursor_and_no_trip_is_on_two_pages(
    app: Application,
) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let owner = site.person("mari").await?;
        let fred = site.person("fred").await?;
        site.befriend(&owner, &fred).await;

        // Five trips shared one second apart, and two shared in the same instant: the `uuid` breaks that tie.
        for index in 0..7 {
            let trip = site.ended_walk(&owner, 30).await;
            site.post(
                &owner,
                &format!("/trips/{trip}/shares"),
                json!({ "kind": "all_friends" }),
            )
            .await
            .assert_status(201);
            if index < 5 {
                app.travel(1.seconds());
            }
        }
        let everything = site.get(&fred, "/trips/shared?limit=100").await.json();
        let order: Vec<String> = everything["trips"]
            .as_array()
            .unwrap()
            .iter()
            .map(|trip| trip["uuid"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(order.len(), 7, "{mount:?}");
        assert!(everything.get("next_cursor").is_none(), "no more: no cursor");

        for limit in [1, 2, 3, 7, 8] {
            let mut seen: Vec<String> = Vec::new();
            let mut cursor: Option<String> = None;
            let mut pages = 0;
            loop {
                let route = match &cursor {
                    Some(cursor) => format!("/trips/shared?limit={limit}&cursor={cursor}"),
                    None => format!("/trips/shared?limit={limit}"),
                };
                let page = site.get(&fred, &route).await;
                page.assert_ok();
                assert_private(&page, "a page of the shared trips");
                let json = page.json();
                let trips = json["trips"].as_array().unwrap();
                assert!(trips.len() <= limit, "{mount:?} limit {limit}");
                seen.extend(trips.iter().map(|trip| trip["uuid"].as_str().unwrap().to_owned()));
                pages += 1;
                match json.get("next_cursor") {
                    Some(next) => {
                        assert_eq!(trips.len(), limit, "a cursor only after a full page");
                        cursor = Some(next.as_str().unwrap().to_owned());
                    }
                    None => break,
                }
                assert!(pages < 20, "the pages must end");
            }
            assert_eq!(
                seen, order,
                "{mount:?} limit {limit}: every trip once, in the order of the whole list"
            );
            assert_eq!(pages, 7_usize.div_ceil(limit), "{mount:?} limit {limit}");
        }

        // A cursor that this server did not make is refused, with the other mistakes beside it.
        for bad in ["zz", "abc", "00", "3a3a", "6e6f742d612d637572736f72", &"f".repeat(400)] {
            let refused = site.get(&fred, &format!("/trips/shared?cursor={bad}")).await;
            assert_refused(&refused, "cursor", "api.error.invalid", "invalid cursor");
        }
        let both = site.get(&fred, "/trips/shared?limit=0&cursor=zz").await;
        assert_eq!(both.status().as_u16(), 422);
        assert_eq!(both.json()["errors"].as_object().unwrap().len(), 2);
        // An empty cursor is no cursor, as everywhere in the framework's query.
        site.get(&fred, "/trips/shared?cursor=").await.assert_ok();
    }

    Ok(())
}

#[laravel::test]
async fn the_page_says_too_short_exactly_when_the_cut_the_api_answers_with_is_empty(
    app: Application,
) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let owner = site.person("mari").await?;
        // Walks of 2 to 200 points (0.01 to 2.5 km) and hidden ends from nothing to a kilometre: the boundary
        // is crossed both ways, and a trip with a break in it is one of them.
        for count in [2, 15, 30, 61, 62, 100, 200] {
            let trip = site.ended_walk(&owner, count).await;
            for hide in [0, 200, 500, 1000] {
                let made = site
                    .post(
                        &owner,
                        &format!("/trips/{trip}/shares"),
                        json!({ "kind": "link", "hide_ends_m": hide }),
                    )
                    .await;
                made.assert_status(201);
                let code = made.json()["shares"][0]["code"].as_str().unwrap().to_owned();

                let api = site
                    .absolute(None, Method::Get, &format!("/api/shared/{code}"), None)
                    .await;
                api.assert_ok();
                let empty = api.json()["trip"]["cut"]["empty"].as_bool().unwrap();
                let page = site.page(&format!("/t/{code}")).await;
                assert_eq!(page.status().as_u16(), 200);
                page.assert_inertia().equals("trip.too_short", empty);
                // And it is what the contract's words say, worked out here: nothing is left when the two ends
                // are longer than the walk.
                assert_eq!(
                    empty,
                    visible(count, f64::from(hide)).is_none(),
                    "{count} points, hide {hide}"
                );
            }
        }
    }

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Limits, cookies, headers
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn making_shares_is_limited_to_thirty_a_minute_with_a_counter_for_each_mount(
    app: Application,
) -> laravel::Result<()> {
    // The clock stands still, so a slow machine cannot refill the limit during the burst.
    app.freeze_time();
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let owner = site.person("mari").await?;
        let trip = site.ended_walk(&owner, 30).await;
        let route = format!("/trips/{trip}/shares");

        for attempt in 1..=30 {
            let made = site.post(&owner, &route, json!({ "kind": "link" })).await;
            assert_eq!(made.status().as_u16(), 201, "{mount:?} attempt {attempt}");
        }
        let refused = site.post(&owner, &route, json!({ "kind": "link" })).await;
        assert_eq!(refused.status().as_u16(), 429, "{mount:?}");
        assert_eq!(refused.json(), json!({ "message": "account.error.throttled" }));
        assert_private(&refused, "throttled");
        assert!(refused.header("retry-after").is_some());
        // Listing is not a make: only the mount's ceiling of 120 a minute counts it.
        site.get(&owner, &route).await.assert_ok();
    }

    Ok(())
}

#[laravel::test]
async fn a_code_is_read_60_times_a_minute_from_one_address_and_the_gpx_has_its_own_count(
    app: Application,
) -> laravel::Result<()> {
    // A counter gives one back every second: a slow machine would never fill it.
    app.freeze_time();
    let site = Site::on(&app, Mount::Api);
    let world = World::build(&site).await?;

    for attempt in 1..=60 {
        let read = site.absolute(None, Method::Get, &read_path(&world.link), None).await;
        assert_eq!(read.status().as_u16(), 200, "attempt {attempt}");
    }
    let refused = site.absolute(None, Method::Get, &read_path(&world.link), None).await;
    refused.assert_status(429);
    assert_eq!(refused.json(), json!({ "message": "account.error.throttled" }));
    assert!(refused.header("retry-after").is_some());
    assert_private(&refused, "throttled");
    // The GPX is counted on its own.
    let file = site
        .absolute(None, Method::Get, &format!("{}/gpx", read_path(&world.link)), None)
        .await;
    file.assert_ok();
    // A minute later the code is readable again.
    app.travel(61.seconds());
    site.absolute(None, Method::Get, &read_path(&world.link), None)
        .await
        .assert_ok();

    Ok(())
}

/// Three hundred pages open behind one address may each ask once a minute, and nobody there loses a read for it.
#[laravel::test]
async fn the_status_of_a_live_code_is_asked_300_times_a_minute_from_one_address_and_takes_no_read(
    app: Application,
) -> laravel::Result<()> {
    // A counter gives one back every fifth of a second: a slow machine would never fill it.
    app.freeze_time();
    let site = Site::on(&app, Mount::Api);
    let world = World::build(&site).await?;

    for attempt in 1..=300 {
        assert_eq!(status_of(&site, &world.link).await.0, 204, "attempt {attempt}");
    }
    let refused = site.absolute(None, Method::Get, &status_path(&world.link), None).await;
    assert_eq!(refused.status().as_u16(), 429);
    assert_eq!(refused.json(), json!({ "message": "account.error.throttled" }));
    assert_eq!(refused.header("x-ratelimit-limit"), Some("300"));
    assert!(refused.header("retry-after").is_some());
    assert_private(&refused, "throttled");
    refused.assert_header_contains("x-robots-tag", "noindex");
    refused.assert_header("referrer-policy", "no-referrer");
    refused.assert_header_missing("set-cookie");
    refused.assert_header_missing("x-share-remaining-ms");

    // The reads have their own count, all sixty of it, and reading leaves the status alone.
    for _ in 0..60 {
        site.absolute(None, Method::Get, &read_path(&world.link), None)
            .await
            .assert_ok();
    }
    app.travel(1.seconds());
    assert_eq!(status_of(&site, &world.link).await.0, 204);

    Ok(())
}

/// Guessing is no cheaper for the status being there: a dead code counts the same wherever it is tried.
#[laravel::test]
async fn dead_codes_are_counted_together_for_the_read_the_status_and_the_file(app: Application) -> laravel::Result<()> {
    app.freeze_time();
    let site = Site::on(&app, Mount::Api);
    let world = World::build(&site).await?;
    let unknown = "D".repeat(22);
    let ask = async |path: String| site.absolute(None, Method::Get, &path, None).await.status().as_u16();

    for attempt in 0..60 {
        if attempt == 59 {
            // A working code gives back its own reservation and leaves all previous failures in place.
            assert_eq!(ask(status_path(&world.link)).await, 204);
        }
        let path = match attempt % 3 {
            0 => read_path(&unknown),
            1 => status_path(&unknown),
            _ => format!("{}/gpx", read_path(&unknown)),
        };
        assert_eq!(ask(path).await, 404, "attempt {attempt}");
    }
    // A live code is refused like a dead one, or the refusal would tell the two apart.
    for code in [&unknown, &world.link] {
        assert_eq!(ask(read_path(code)).await, 429);
        assert_eq!(ask(status_path(code)).await, 429);
        let file = app.get(format!("{}/gpx", read_path(code))).await;
        file.assert_status(429)
            .assert_header("x-robots-tag", "noindex")
            .assert_header("referrer-policy", "no-referrer")
            .assert_header("retry-after", "1");
        assert_private(&file, "throttled file");
    }
    app.get("/api/public-walk").token(&unknown).await.assert_status(429);
    // One guess a second comes back across all routes.
    app.travel(1.seconds());
    assert_eq!(ask(status_path(&unknown)).await, 404);
    assert_eq!(ask(read_path(&unknown)).await, 429);
    // Another address has its own count.
    let elsewhere = app
        .get(status_path(&world.link))
        .header("accept", "application/json")
        .with_ip([203, 0, 113, 7])
        .await;
    assert_eq!(elsewhere.status().as_u16(), 204);
    app.travel(61.seconds());
    assert_eq!(ask(status_path(&world.link)).await, 204);

    Ok(())
}

/// Many readers can reach the same last slot before the first database lookup is complete.
#[laravel::test]
async fn only_one_dead_code_can_use_the_last_slot(app: Application) {
    app.freeze_time();
    let unknown = "D".repeat(22);
    let ask = || app.get(status_path(&unknown)).header("accept", "application/json");
    for _ in 0..59 {
        ask().await.assert_status(404);
    }
    let (a, b, c, d) = tokio::join!(ask(), ask(), ask(), ask());
    let mut statuses = [a, b, c, d].map(|reply| reply.status().as_u16());
    statuses.sort_unstable();
    assert_eq!(statuses, [404, 429, 429, 429]);

    app.travel(1.seconds());
    ask().await.assert_status(404);
    ask().await.assert_status(429);
}

/// One subscriber has a whole IPv6 /64: another address in it is the same guesser.
#[laravel::test]
async fn dead_codes_from_one_ipv6_network_are_counted_together(app: Application) -> laravel::Result<()> {
    app.freeze_time();
    let unknown = "D".repeat(22);
    let ask = async |ip: [u16; 8]| {
        app.get(status_path(&unknown))
            .header("accept", "application/json")
            .with_ip(ip)
            .await
            .status()
            .as_u16()
    };

    for host in 0..60 {
        assert_eq!(ask([0x2001, 0xdb8, 0, 1, 0, 0, 0, host]).await, 404, "host {host}");
    }
    assert_eq!(ask([0x2001, 0xdb8, 0, 1, 9, 9, 9, 9]).await, 429);
    assert_eq!(ask([0x2001, 0xdb8, 0, 2, 0, 0, 0, 1]).await, 404);

    Ok(())
}

#[laravel::test]
async fn the_page_of_a_code_speaks_the_language_of_its_address_and_is_never_cached_or_given_a_cookie(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let world = World::build(&site).await?;
    let dead = "Y".repeat(22);

    for (prefix, lang, by, unavailable) in [
        ("", "nb", "Delt av", "Ikke lenger tilgjengelig"),
        ("/nn", "nn", "Delt av", "Ikkje lenger tilgjengeleg"),
        ("/en", "en", "Shared by", "No longer available"),
        ("/es", "es", "Compartida por", "Ya no está disponible"),
    ] {
        let live = site.page(&format!("{prefix}/t/{}", world.link)).await;
        assert_eq!(live.status().as_u16(), 200, "{prefix}");
        assert!(
            live.text().contains(&format!("lang=\"{lang}\"")),
            "{prefix}: {}",
            live.text()
        );
        // The page is the Vue page, which is handed its texts in the page's language and the sharer's name; the hidden-ends
        // note and the rest are drawn in the browser from them (`tests/trip_pages.rs`, `tests/browser/sharing.spec.ts`).
        assert!(live.text().contains(by), "{prefix}: the sharer's line is translated");
        live.assert_inertia()
            .component("SharedTrip")
            .equals("locale", lang)
            .equals("trip.owner", world.owner.user.name.as_str())
            .equals("trip.hidden_m", 200);

        // A shared link has a card with a picture, which the services keep after the share is gone. So nothing of this trip is in
        // the head: not whose it is, not what it is called, not its code.
        let html = live.text();
        let head = html.split("<body").next().unwrap_or_default();
        assert!(
            head.contains(r#"content="https://turlink.no/images/share.jpg""#),
            "{prefix}: the card has its picture"
        );
        let page = live.assert_inertia();
        let name = page.page().props["trip"]["name"]
            .as_str()
            .unwrap_or_default()
            .to_owned();
        for told in [world.owner.user.name.as_str(), name.as_str(), world.link.as_str()] {
            assert!(
                told.is_empty() || !head.contains(told),
                "{prefix}: the head says {told}"
            );
        }

        let gone = site.page(&format!("{prefix}/t/{dead}")).await;
        assert_eq!(gone.status().as_u16(), 404, "{prefix}");
        assert!(
            gone.text().contains(unavailable),
            "{prefix}: the dead page is translated"
        );
        assert!(gone.text().contains("id=\"shared-unavailable\""), "{prefix}");
        // The same page for a withdrawn code: nothing says why it is gone.
        let withdrawn = site.page(&format!("{prefix}/t/{}", world.withdrawn)).await;
        assert_eq!(
            withdrawn.text(),
            gone.text(),
            "{prefix}: withdrawn is no different from never made"
        );

        for response in [&live, &gone] {
            assert_private(response, prefix);
            response.assert_header_missing("set-cookie");
            response.assert_header_contains("x-robots-tag", "noindex");
        }
    }

    Ok(())
}

#[laravel::test]
async fn the_page_of_a_code_is_read_60_times_a_minute_from_one_address_with_a_counter_of_its_own(
    app: Application,
) -> laravel::Result<()> {
    // A counter gives one back every second: a slow machine would never fill it.
    app.freeze_time();
    let site = Site::on(&app, Mount::Api);
    let world = World::build(&site).await?;
    let unknown = "C".repeat(22);

    // The clock stands still, so a slow machine cannot refill the limit during the burst.
    app.freeze_time();
    // The four languages count together: one address, one bucket.
    let prefixes = ["", "/nn", "/en", "/es"];
    for attempt in 0..60 {
        let page = site.page(&format!("{}/t/{unknown}", prefixes[attempt % 4])).await;
        assert_eq!(page.status().as_u16(), 404, "attempt {attempt}");
    }
    let refused = site.page(&format!("/t/{}", world.link)).await;
    assert_eq!(
        refused.status().as_u16(),
        429,
        "a live code counts the same as a dead one"
    );
    assert!(refused.header("retry-after").is_some());
    // The refusal of every language is as private as the page: never stored, never indexed, and no cookie.
    for prefix in prefixes {
        let refused = site.page(&format!("{prefix}/t/{}", world.link)).await;
        assert_eq!(refused.status().as_u16(), 429, "{prefix}");
        assert_private(&refused, prefix);
        refused.assert_header_contains("x-robots-tag", "noindex");
        refused.assert_header_missing("set-cookie");
    }
    // The JSON a code reads has a counter of its own, and the page's does not count against it.
    site.absolute(None, Method::Get, &read_path(&world.link), None)
        .await
        .assert_ok();
    // A minute later the page is readable again.
    app.travel(61.seconds());
    assert_eq!(site.page(&format!("/t/{}", world.link)).await.status().as_u16(), 200);

    Ok(())
}

#[laravel::test]
async fn the_shared_routes_are_the_apps_only_and_every_route_wants_a_token_but_the_codes(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let world = World::build(&site).await?;

    // There is no `/account/shared/{code}`: it wants no session.
    let on_account = app
        .get(format!("/account/shared/{}", world.link))
        .header("accept", "application/json")
        .await;
    assert_eq!(on_account.status().as_u16(), 404);
    // The other routes are for an account: a guest gets the `401` key.
    let routes = [
        (Method::Get, format!("/trips/{}/shares", world.a)),
        (Method::Post, format!("/trips/{}/shares", world.a)),
        (Method::Get, "/trips/lines?bbox=9,59,11,61".to_owned()),
        (Method::Get, "/trips/heat?bbox=9,59,11,61&z=10".to_owned()),
        (Method::Get, "/trips/shared".to_owned()),
        (Method::Post, "/trips/shared/seen".to_owned()),
        (Method::Get, "/friends".to_owned()),
        (Method::Post, "/friends".to_owned()),
        (Method::Get, "/blocks".to_owned()),
        (Method::Post, "/blocks".to_owned()),
    ];
    for (method, route) in routes {
        let answer = site.send(None, method, &route, Some(json!({}))).await;
        assert_eq!(answer.status().as_u16(), 401, "{route}");
        assert_eq!(
            answer.json(),
            json!({ "message": "api.error.unauthenticated" }),
            "{route}"
        );
        assert_private(&answer, "trip response");
    }

    Ok(())
}

#[laravel::test]
async fn activity_survives_overlapping_grants_once_and_expiry_rechecks_the_effective_cut(
    app: Application,
) -> laravel::Result<()> {
    // Laravel rolls the outer test transaction back. Run the commit trigger for each write here.
    db::query!("SET CONSTRAINTS grant_change IMMEDIATE").statement().await?;
    let site = Site::on(&app, Mount::Account);
    let a = site.person("anna").await?;
    let b = site.person("bjorn").await?;
    let c = site.person("cato").await?;
    let id = site.befriend(&a, &b).await;
    site.befriend(&a, &c).await;
    let uuid = site.ended_walk(&a, POINTS).await;
    let path = format!("/trips/{uuid}");
    for grant in [
        json!({"kind":"friend","friends":[id],"hide_ends_m":100}),
        json!({"kind":"all_friends","hide_ends_m":300}),
        json!({"kind":"friend","friends":[id],"hide_ends_m":200}),
    ] {
        site.post(&a, &format!("{path}/shares"), grant).await.assert_status(201);
    }
    let feed = site.get(&b, "/activity").await.json();
    assert_eq!(feed["items"].as_array().unwrap().len(), 1);
    let read = format!("/activity/{}/read", feed["items"][0]["id"]);
    site.post(&b, &read, json!({})).await.assert_status(204);
    site.post(&c, &read, json!({})).await.assert_status(404);
    assert_eq!(site.get(&b, "/me").await.json()["badges"]["shared_trips"], 1);
    let owner = a.id();
    db::query!(
        "UPDATE trip_shares SET expires_at = now() + interval '1 minute' WHERE kind='friend' AND owner_id={owner}"
    )
    .update()
    .await?;
    let remaining = site
        .get(&b, &path)
        .await
        .header("X-Share-Remaining-Ms")
        .unwrap()
        .parse::<i64>()
        .unwrap();
    assert!((1..=60_000).contains(&remaining));
    let list = site.get(&b, "/trips/shared").await.json();
    assert!(list["expires_in_ms"][&uuid].as_i64().is_some_and(|ms| ms > 0));
    let api = Site::on(&app, Mount::Api);
    let legacy = api.get(&b, "/trips/shared").await.json();
    assert!(legacy.get("expires_in_ms").is_none() && legacy.get("seen_through").is_none());
    db::query!(
        "UPDATE trip_shares SET expires_at = now() - interval '1 minute' WHERE kind='friend' AND owner_id={owner}"
    )
    .update()
    .await?;
    assert_eq!(site.get(&b, &path).await.json()["trip"]["cut"]["start_m"], 300);
    assert_eq!(site.get(&b, "/activity").await.json()["items"][0]["read"], true);
    db::query!(
        "UPDATE trip_shares SET expires_at = now() - interval '1 minute' WHERE kind='all_friends' AND owner_id={owner}"
    )
    .update()
    .await?;
    site.get(&b, &path).await.assert_status(404);
    assert_eq!(site.get(&b, "/activity").await.json()["items"], json!([]));
    assert_eq!(site.get(&b, "/me").await.json()["badges"]["shared_trips"], 0);
    Ok(())
}

#[laravel::test]
async fn a_stale_share_edit_cannot_reopen_ends_or_gpx_after_another_tab_tightens_them(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("owner").await?;
    let uuid = site.ended_walk(&owner, POINTS).await;
    let path = format!("/trips/{uuid}/shares");
    let made = site
        .post(&owner, &path, json!({"kind":"all_friends","hide_ends_m":0,"gpx":true}))
        .await
        .json();
    let edit = format!("{path}/{}", made["shares"][0]["id"].as_str().unwrap());
    site.patch(
        &owner,
        &edit,
        json!({"expected_hide_ends_m":0,"expected_gpx":true,"hide_ends_m":500,"gpx":false}),
    )
    .await
    .assert_ok();
    for stale in [
        json!({"expected_hide_ends_m":0,"expected_gpx":true,"hide_ends_m":100,"gpx":true}),
        json!({"expected_hide_ends_m":500,"expected_gpx":true,"gpx":true}),
    ] {
        site.patch(&owner, &edit, stale).await.assert_status(412);
    }
    let share = made["shares"][0]["id"].as_str().unwrap();
    for expected in ["none".to_owned(), format!("{share}:0:true")] {
        site.post(
            &owner,
            &path,
            json!({"kind":"all_friends","hide_ends_m":0,"gpx":true,"expected_grants":expected}),
        )
        .await
        .assert_status(412);
    }
    let current = site.get(&owner, &path).await.json();
    assert_eq!(current["shares"][0]["hide_ends_m"], 500);
    assert_eq!(current["shares"][0]["gpx"], false);
    Ok(())
}

#[laravel::test]
async fn erasing_a_recipient_removes_their_share_history_and_keeps_the_other_recipients_paired(
    app: Application,
) -> laravel::Result<()> {
    // Laravel rolls the outer test transaction back. Run the commit trigger for each write here.
    db::query!("SET CONSTRAINTS grant_change IMMEDIATE").statement().await?;
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("owner").await?;
    let gone = site.person("gone").await?;
    let kept = site.person("kept").await?;
    let gone_pair = site.befriend(&owner, &gone).await;
    let kept_pair = site.befriend(&owner, &kept).await;
    for data in [
        json!({"kind":"all_friends"}),
        json!({"kind":"friend","friends":[gone_pair]}),
    ] {
        let uuid = site.ended_walk(&owner, POINTS).await;
        site.post(&owner, &format!("/trips/{uuid}/shares"), data)
            .await
            .assert_status(201);
    }
    let actor = owner.id();
    let recipient = kept.id();
    gone.user.clone().erase().await?;
    assert_eq!(
        db::query!("SELECT count(*) FROM social_activity WHERE actor={actor} AND kind='share'")
            .scalar::<i64>()
            .await?,
        Some(1)
    );
    assert_eq!(
        db::query!(
            "SELECT count(*) FROM social_activity WHERE actor={actor} AND kind='share'
                       AND recipients=ARRAY[{recipient}]::bigint[] AND pairs=ARRAY[{kept_pair}]::bigint[]"
        )
        .scalar::<i64>()
        .await?,
        Some(1)
    );
    Ok(())
}

#[laravel::test]
async fn a_stale_direct_group_submission_cannot_replace_even_one_newer_grant(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("owner").await?;
    let a = site.person("first").await?;
    let b = site.person("second").await?;
    let first = site.befriend(&owner, &a).await;
    let second = site.befriend(&owner, &b).await;
    let trip = site.ended_walk(&owner, POINTS).await;
    let path = format!("/trips/{trip}/shares");
    let grant = site
        .post(
            &owner,
            &path,
            json!({"kind":"friend","friends":[first],"hide_ends_m":500,"gpx":false,"expected_grants":"none"}),
        )
        .await
        .json();
    let id = grant["shares"][0]["id"].as_str().unwrap();
    for (expected, status) in [(format!("{id}:0:true"), 412), (format!("{id}:500:false"), 201)] {
        site.post(
            &owner,
            &path,
            json!({"kind":"friend","friends":[second,first],"hide_ends_m":200,"gpx":true,"expected_grants":expected}),
        )
        .await
        .assert_status(status);
        let current = site.get(&owner, &path).await.json();
        assert_eq!(
            current["shares"].as_array().unwrap().len(),
            if status == 412 { 1 } else { 2 }
        );
        assert_eq!(current["shares"][0]["gpx"], status == 201);
    }
    Ok(())
}

#[laravel::test]
async fn web_grant_preconditions_are_inert_even_when_malformed_on_the_bearer_mount(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let owner = site.person("owner").await?;
    let uuid = site.ended_walk(&owner, POINTS).await;
    let path = format!("/trips/{uuid}/shares");
    for expected in [json!("not-the-share"), json!({"wrong":"type"})] {
        let made = site
            .post(&owner, &path, json!({"kind":"all_friends","expected_grants":expected}))
            .await;
        made.assert_status(201);
        let body = made.json();
        let edit = format!("{path}/{}", body["shares"][0]["id"].as_str().unwrap());
        site.patch(
            &owner,
            &edit,
            json!({"gpx":true,"expected_gpx":expected,"expected_hide_ends_m":expected}),
        )
        .await
        .assert_ok();
        site.patch(
            &owner,
            &edit,
            json!({"gpx":false,"expected_gpx":false,"expected_hide_ends_m":1234}),
        )
        .await
        .assert_ok();
    }
    Ok(())
}

#[laravel::test]
async fn an_expired_direct_or_group_grant_starts_a_new_interval_only_after_a_real_gap(
    app: Application,
) -> laravel::Result<()> {
    // Laravel rolls the outer test transaction back. Run the commit trigger for each write here.
    db::query!("SET CONSTRAINTS grant_change IMMEDIATE").statement().await?;
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("owner").await?;
    let viewer = site.person("viewer").await?;
    let pair = site.befriend(&owner, &viewer).await;
    let direct = json!({"kind":"friend","friends":[pair],"hide_ends_m":0});
    let group = json!({"kind":"all_friends","hide_ends_m":100});
    for (chosen, other) in [(&direct, &group), (&group, &direct)] {
        for overlap in [false, true] {
            let uuid = site.ended_walk(&owner, POINTS).await;
            let path = format!("/trips/{uuid}/shares");
            let first = site.post(&owner, &path, chosen.clone()).await.json();
            let old = first["shares"][0]["id"].as_str().unwrap();
            if overlap {
                site.post(&owner, &path, other.clone()).await.assert_status(201);
            }
            let initial = site.get(&viewer, "/activity").await.json()["items"][0]["id"].clone();
            site.post(&viewer, &format!("/activity/{initial}/read"), json!({}))
                .await
                .assert_status(204);
            site.post(&viewer, "/trips/shared/seen", json!({}))
                .await
                .assert_status(204);
            app.travel(2.seconds());
            db::query!("UPDATE trip_shares SET expires_at=statement_timestamp()-interval '1 second', granted_by=NULL WHERE id={old}::uuid").update().await?;
            let renewed = site.post(&owner, &path, chosen.clone()).await.json();
            let row = &renewed["shares"][0];
            assert_ne!(row["id"], old);
            assert_ne!(row["created_at"], first["shares"][0]["created_at"]);
            let id = row["id"].as_str().unwrap();
            assert_eq!(
                db::query!(
                    "SELECT expires_at IS NULL AND granted_by=pg_current_xact_id() FROM trip_shares WHERE id={id}::uuid"
                )
                .scalar::<bool>()
                .await?,
                Some(true)
            );
            let detail = site.get(&viewer, &format!("/trips/{uuid}")).await;
            detail.assert_ok();
            let active = site.get(&viewer, "/activity").await.json();
            assert_eq!(active["items"][0]["id"] == initial, overlap);
            assert_eq!(active["items"][0]["read"], overlap);
            assert_eq!(
                site.get(&viewer, "/me").await.json()["badges"]["shared_trips"],
                if overlap { 0 } else { 1 }
            );
            site.delete(&owner, &format!("/trips/{uuid}")).await.assert_status(204);
        }
    }
    Ok(())
}

/// The viewer looks at the list: the app says so as it is, the web map with the list's own receipt.
async fn look(app: &Application, site: &Site<'_>, viewer: &Person, web: bool) {
    let request = app.post("/account/trips/shared/seen").acting_as(&viewer.user);
    let response = if web {
        let through = site.get(viewer, "/trips/shared").await.json()["seen_through"].to_string();
        request.header("X-Seen-Through", through).await
    } else {
        request.await
    };
    response.assert_status(204);
}

async fn waiting(site: &Site<'_>, viewer: &Person) -> Value {
    site.get(viewer, "/me").await.json()["badges"]["shared_trips"].clone()
}

#[laravel::test]
async fn a_seen_trip_stays_seen_for_as_long_as_access_is_unbroken(app: Application) -> laravel::Result<()> {
    // Laravel rolls the outer test transaction back. Run the commit trigger for each write here.
    db::query!("SET CONSTRAINTS grant_change IMMEDIATE").statement().await?;
    app.freeze_time();
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("owner").await?;
    let viewer = site.person("viewer").await?;
    let pair = site.befriend(&owner, &viewer).await;
    let direct = json!({"kind":"friend","friends":[pair]});
    let group = json!({"kind":"all_friends"});

    for (first, second) in [(&direct, &group), (&group, &direct)] {
        for web in [false, true] {
            let what = format!("{} first, web receipt {web}", first["kind"]);
            let uuid = site.ended_walk(&owner, POINTS).await;
            let path = format!("/trips/{uuid}/shares");
            let made = site.post(&owner, &path, first.clone()).await.json();
            let old = made["shares"][0]["id"].as_str().unwrap().to_owned();
            app.travel(2.seconds());
            look(&app, &site, &viewer, web).await;
            app.travel(2.seconds());
            site.post(&owner, &path, second.clone()).await.assert_status(201);
            assert_eq!(waiting(&site, &viewer).await, 0, "{what}: both in force");
            site.delete(&owner, &format!("{path}/{old}")).await.assert_status(204);
            assert_eq!(waiting(&site, &viewer).await, 0, "{what}: the first withdrawn");
            let listed = site.get(&viewer, "/trips/shared").await.json();
            assert_eq!(listed["trips"][0]["new"], false, "{what}");
            site.delete(&owner, &format!("/trips/{uuid}")).await.assert_status(204);
        }
    }

    // A real gap: what comes after it is new, and stays new when the grants change hands again.
    let uuid = site.ended_walk(&owner, POINTS).await;
    let path = format!("/trips/{uuid}/shares");
    let made = site.post(&owner, &path, direct.clone()).await.json();
    let old = made["shares"][0]["id"].as_str().unwrap().to_owned();
    app.travel(2.seconds());
    look(&app, &site, &viewer, false).await;
    site.delete(&owner, &format!("{path}/{old}")).await.assert_status(204);
    app.travel(2.seconds());
    let made = site.post(&owner, &path, group.clone()).await.json();
    let old = made["shares"][0]["id"].as_str().unwrap().to_owned();
    assert_eq!(waiting(&site, &viewer).await, 1, "after a gap");
    site.post(&owner, &path, direct.clone()).await.assert_status(201);
    site.delete(&owner, &format!("{path}/{old}")).await.assert_status(204);
    assert_eq!(waiting(&site, &viewer).await, 1, "after a gap, the group withdrawn");
    site.delete(&owner, &format!("/trips/{uuid}")).await.assert_status(204);

    // What was seen through a friendship that ended says nothing about the next one.
    let uuid = site.ended_walk(&owner, POINTS).await;
    let path = format!("/trips/{uuid}/shares");
    site.post(&owner, &path, direct.clone()).await.assert_status(201);
    app.travel(2.seconds());
    look(&app, &site, &viewer, false).await;
    site.delete(&owner, &format!("/friends/{pair}"))
        .await
        .assert_status(204);
    app.travel(2.seconds());
    site.post(&owner, &path, group.clone()).await.assert_status(201);
    site.befriend(&owner, &viewer).await;
    assert_eq!(waiting(&site, &viewer).await, 1, "friends again");

    // A web receipt knows which transactions it saw. The test is one transaction, so others are written in: the
    // grant in force is one the receipt did not see, the start of the access one it did, then one it did not.
    look(&app, &site, &viewer, false).await;
    let uuid = site.ended_walk(&owner, POINTS).await;
    let path = format!("/trips/{uuid}/shares");
    site.post(&owner, &path, group.clone()).await.assert_status(201);
    look(&app, &site, &viewer, true).await;
    let account = viewer.id();
    db::query!("UPDATE users SET shared_seen_snapshot='3:3:'::pg_snapshot WHERE id={account}")
        .update()
        .await?;
    db::query!(
        "UPDATE trip_shares SET granted_by='3'::xid8 WHERE trip_id=(SELECT id FROM trips WHERE uuid={uuid}::uuid)"
    )
    .update()
    .await?;
    for (start, count) in [("2", 0), ("3", 1)] {
        db::query!(
            "UPDATE social_activity SET open_by={start}::xid8
              WHERE trip_id=(SELECT id FROM trips WHERE uuid={uuid}::uuid)"
        )
        .update()
        .await?;
        assert_eq!(
            waiting(&site, &viewer).await,
            count,
            "access begun in transaction {start}"
        );
    }

    Ok(())
}

#[laravel::test]
async fn an_expired_conditional_patch_cannot_edit_the_retired_interval(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let user = site.person("owner").await?;
    let uuid = site.ended_walk(&user, POINTS).await;
    let path = format!("/trips/{uuid}/shares");
    let share = site
        .post(
            &user,
            &path,
            json!({"kind":"all_friends","hide_ends_m":500,"gpx":false}),
        )
        .await
        .json();
    let id = share["shares"][0]["id"].as_str().unwrap();
    db::query!("UPDATE trip_shares SET expires_at=clock_timestamp()-interval '1 second' WHERE id={id}::uuid")
        .update()
        .await?;
    site.patch(
        &user,
        &format!("{path}/{id}"),
        json!({"expected_hide_ends_m":500,"expected_gpx":false,"hide_ends_m":0,"gpx":true}),
    )
    .await
    .assert_status(412);
    assert_eq!(
        db::query!("SELECT hide_ends_m=500 AND NOT gpx FROM trip_shares WHERE id={id}::uuid")
            .scalar::<bool>()
            .await?,
        Some(true)
    );
    Ok(())
}

/// Bind a synthetic recorder at the initial PUT. Only the device keeps the secret.
async fn recorder(site: &Site<'_>, owner: &Person) -> (String, Value) {
    let uuid = laravel::str::uuid().to_string();
    let secret = laravel::str::random(43);
    let answer = site
        .put(
            owner,
            &format!("/trips/{uuid}?revision=1"),
            json!({
                "started_at_ms": T0, "live_secret": secret
            }),
        )
        .await;
    answer.assert_status(201);
    assert!(!answer.text().contains(&secret));
    let status = site.get(owner, &format!("/trips/{uuid}/live")).await;
    status.assert_ok();
    assert_private(&status, "initial audience");
    assert!(!status.text().contains(&secret));
    assert_eq!(status.json()["audience"], json!([]));
    (
        uuid,
        json!({
            "live_secret": secret, "generation": answer.json()["generation"], "revision": answer.json()["revision"],
            "next_seq": 0, "epoch": 0, "version":status.json()["version"], "share_from_start": true
        }),
    )
}

#[laravel::test]
async fn a_live_link_reads_only_one_display_until_its_recorder_lapses(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let world = World::build(&site).await?;
    let (uuid, mut consent) = recorder(&site, &world.owner).await;
    consent["public_mask"] = json!(15);
    consent["confirmation"] = json!(laravel::str::uuid());
    let path = format!("/trips/{uuid}/live/public");
    // A visitor may open the link, but even a valid recorder payload cannot publish it without an account.
    for mount in [Mount::Account, Mount::Api] {
        Site::on(&app, mount)
            .send(None, Method::Put, &path, Some(consent.clone()))
            .await
            .assert_status(401);
    }
    site.put(&world.f1, &path, consent.clone()).await.assert_status(404);
    let grant = site.put(&world.owner, &path, consent).await;
    grant.assert_ok();
    let state = grant.json();
    let code = state["public_code"].as_str().unwrap();
    let short = state["public_short_code"].as_str().unwrap();
    let view = "/api/public-walk";
    app.get(view).token(code).await.assert_ok();
    app.get(view).token(short).await.assert_ok();
    app.get("/api/me").token(code).await.assert_status(401);
    app.get("/api/me").token(short).await.assert_status(401);
    for who in READERS {
        let reader = person(&world, who);
        site.get(reader, &format!("/live/{uuid}")).await.assert_status(404);
        assert!(!site.get(reader, "/live").await.text().contains(&uuid));
    }
    db::query!("UPDATE live_sources SET source_until=statement_timestamp()")
        .update()
        .await?;
    app.get(view).token(code).await.assert_status(404);
    app.get(view).token(short).await.assert_status(404);
    Ok(())
}

#[laravel::test]
async fn live_reader_matrix_requires_a_current_grant_and_never_opens_history(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let world = World::build(&site).await?;
    let (uuid, mut consent) = recorder(&site, &world.owner).await;
    let control = format!("/trips/{uuid}/live");
    consent["friends"] = json!([world.friendships[0]]);
    consent["mode"] = json!("selected");
    let grant = site.put(&world.owner, &control, consent).await;
    grant.assert_ok();
    assert_private(&grant, "consent");
    for who in READERS {
        let reader = person(&world, who);
        let visible = who == Who::F1;
        let list = site.get(reader, "/live").await;
        list.assert_ok();
        assert_private(&list, "list");
        assert_eq!(
            list.json()["walks"].as_array().unwrap().len(),
            usize::from(visible),
            "{who:?}"
        );
        for path in [format!("/live/{uuid}"), format!("/live/{uuid}/changes")] {
            let snapshot = site.get(reader, &path).await;
            snapshot.assert_status(if visible { 200 } else { 404 });
            assert_private(&snapshot, "live read");
            if visible {
                assert_eq!(snapshot.json()["username"], world.owner.username());
                assert_eq!(snapshot.json()["friendship_id"], world.friendships[0]);
                assert_eq!(list.json()["walks"][0]["friendship_id"], world.friendships[0]);
                assert!(snapshot.json().get("trip").is_none());
                assert!(snapshot.json().get("live_secret").is_none());
            }
        }
        if who != Who::Owner {
            site.get(reader, &control).await.assert_status(404);
            for mount in MOUNTS {
                let other = Site::on(&app, mount);
                for suffix in ["", "/gpx"] {
                    other
                        .get(reader, &format!("/trips/{uuid}{suffix}"))
                        .await
                        .assert_status(404);
                }
            }
        }
    }
    site.send(None, Method::Get, "/live", None).await.assert_status(401);
    // The app's mount reads under the same rules (`tests/api_live.rs`).
    let api = Site::on(&app, Mount::Api);
    api.send(None, Method::Get, "/live", None).await.assert_status(401);
    api.get(&world.f1, &format!("/live/{uuid}")).await.assert_ok();
    api.get(&world.f2, &format!("/live/{uuid}")).await.assert_status(404);
    Ok(())
}

fn offer(proof: &Value, peer: &Person) -> Value {
    let mut ask = proof.clone();
    ask["username"] = json!(peer.username());
    ask["operation"] = json!(laravel::str::uuid());
    ask
}

fn observe(proof: &mut Value, state: &Value) {
    for key in ["epoch", "version", "pulse"] {
        proof[key] = state[key].clone();
    }
}

#[laravel::test]
async fn live_offer_activates_on_crossed_acceptance_and_a_receipt_never_reattaches(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("walker").await?;
    let peer = site.person("peer").await?;
    let (uuid, proof) = recorder(&site, &owner).await;
    let path = format!("/trips/{uuid}/live");
    let requests = format!("{path}/requests");
    let get = format!("/live/{uuid}");
    let mut ask = offer(&proof, &peer);
    ask["username"] = json!(peer.username().to_uppercase());
    let mismatched = app
        .post(format!("/account{requests}"))
        .acting_as(&owner.user)
        .header("X-Expected-Account", peer.id().to_string().as_str())
        .json(ask.clone())
        .await;
    mismatched.assert_status(412);
    mismatched.assert_header("x-account-mismatch", "1");
    assert_private(&mismatched, "account changed");
    let mut bad = ask.clone();
    bad["live_secret"] = json!(laravel::str::random(43));
    bad["operation"] = json!(laravel::str::uuid());
    site.post(&owner, &requests, bad).await.assert_status(412);
    assert_eq!(site.get(&peer, "/friends").await.json()["friendships"], json!([]));
    let sent = site.post(&owner, &requests, ask.clone()).await;
    sent.assert_status(201);
    assert_private(&sent, "atomic request");
    let id = sent.json()["friendship_id"].as_i64().unwrap();
    let pending = site.get(&peer, "/friends").await;
    assert!(!pending.text().contains(&uuid));
    assert!(!pending.text().contains("live"));
    site.get(&peer, &get).await.assert_status(404);
    site.get(&peer, &path).await.assert_status(404);
    site.post(&owner, &requests, offer(&proof, &peer))
        .await
        .assert_status(412);
    let accepted = site
        .post(
            &peer,
            "/friends/conditional",
            json!({"username":owner.username(),"incoming_id":id}),
        )
        .await;
    accepted.assert_status(201);
    let current_walk = site.get(&peer, &get).await.json();
    assert_eq!(
        accepted.json()["live_offer"],
        json!({
            "friendship_id":id,"uuid":uuid,"source":current_walk["source"],"epoch":current_walk["epoch"]
        })
    );
    let prior = site.get(&owner, &path).await.json();
    site.delete(&peer, &format!("/friends/{id}")).await.assert_status(204);
    let current = site.get(&owner, &path).await.json();
    assert_ne!(prior["version"], current["version"]);
    assert_eq!(current["audience"], json!([]));
    let peer_id = peer.id();
    db::query!("UPDATE users SET username='renamed_web',email='renamed@example.invalid' WHERE id={peer_id}")
        .update()
        .await?;
    let replacement = site.person("peer").await?;
    let reply = site.post(&owner, &requests, ask.clone()).await;
    reply.assert_status(201);
    assert_eq!(sent.json(), reply.json());
    assert_eq!(
        site.get(&replacement, "/friends").await.json()["friendships"],
        json!([])
    );
    let mut changed = ask.clone();
    changed["username"] = json!("renamed_web");
    site.post(&owner, &requests, changed).await.assert_status(412);
    let (other, _) = recorder(&site, &owner).await;
    site.post(&owner, &format!("/trips/{other}/live/requests"), ask)
        .await
        .assert_status(412);
    site.befriend(&owner, &replacement).await;
    site.get(&replacement, &get).await.assert_status(404);
    Ok(())
}

#[laravel::test]
async fn live_offers_keep_the_refusal_lookup_budget_and_never_cross_a_request(app: Application) -> laravel::Result<()> {
    // The clock stands still, so a slow machine cannot refill the limit during the burst.
    app.freeze_time();
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("walker").await?;
    let peer = site.person("peer").await?;
    let other = site.person("other").await?;
    let (uuid, proof) = recorder(&site, &owner).await;
    let path = format!("/trips/{uuid}/live/requests");
    site.post(&peer, "/friends", json!({"username":owner.username()}))
        .await
        .assert_status(201);
    site.post(&owner, &path, offer(&proof, &peer)).await.assert_status(412);
    assert_eq!(
        site.get(&peer, "/friends").await.json()["friendships"][0]["state"],
        "pending"
    );
    let id = other.id();
    db::query!("UPDATE users SET accept_friend_requests=false WHERE id={id}")
        .update()
        .await?;
    for name in [other.username(), owner.username(), "unavailable"] {
        let mut ask = offer(&proof, &peer);
        ask["username"] = json!(name);
        assert_refused(
            &site.post(&owner, &path, ask).await,
            "username",
            "api.error.friend_unavailable",
            "unavailable friend",
        );
    }
    for _ in 0..16 {
        site.post(&owner, "/blocks", json!({"username":"unavailable"}))
            .await
            .assert_status(422);
    }
    let limited = site.post(&owner, &path, offer(&proof, &peer)).await;
    limited.assert_status(429);
    assert_private(&limited, "lookup limit");
    Ok(())
}

#[laravel::test]
async fn live_consent_checks_the_device_prefix_and_exact_snapshot_and_stop_fences_late_writes(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("walker").await?;
    let first = site.person("first").await?;
    let next = site.person("next").await?;
    let id = site.befriend(&owner, &first).await;
    let (uuid, mut proof) = recorder(&site, &owner).await;
    let path = format!("/trips/{uuid}/live");
    let read = format!("/live/{uuid}");
    let renew = format!("{path}/lease");
    proof["mode"] = json!("all");
    proof["friends"] = json!([id]);
    let second = laravel::str::random(43);
    let replay = site
        .put(
            &owner,
            &format!("/trips/{uuid}?revision=1"),
            json!({"started_at_ms":T0,"live_secret":second}),
        )
        .await;
    replay.assert_ok();
    assert_eq!(replay.json()["revision"], proof["revision"]);
    assert!(!replay.text().contains("secret"));
    for (field, value) in [
        ("live_secret", json!(second)),
        ("next_seq", json!(1)),
        ("revision", proof["generation"].clone()),
        ("generation", proof["revision"].clone()),
        ("epoch", json!(1)),
        ("version", proof["revision"].clone()),
    ] {
        let mut bad = proof.clone();
        bad[field] = value;
        let refused = site.put(&owner, &path, bad).await;
        refused.assert_status(412);
        assert_private(&refused, field);
    }
    let mut unset = proof.clone();
    unset["share_from_start"] = json!(false);
    site.put(&owner, &path, unset).await.assert_status(422);
    site.put(&first, &path, proof.clone()).await.assert_status(404);
    let grant = site.put(&owner, &path, proof.clone()).await;
    grant.assert_ok();
    for body in [grant.json(), site.get(&owner, &path).await.json()] {
        let remaining = body["source_until_ms"].as_i64().unwrap() - body["server_ms"].as_i64().unwrap();
        assert!((1..=60_000).contains(&remaining));
    }
    site.put(&owner, &path, proof.clone()).await.assert_status(412);
    observe(&mut proof, &grant.json());
    let added = site.befriend(&next, &owner).await;
    site.get(&next, &read).await.assert_status(404);
    site.put(&owner, &path, proof.clone()).await.assert_status(412);
    proof["friends"] = json!([id, added]);
    let mut wrong = proof.clone();
    wrong["live_secret"] = json!(second);
    site.put(&owner, &path, wrong.clone()).await.assert_status(412);
    site.post(&owner, &renew, wrong).await.assert_status(412);
    let renewed = site.post(&owner, &renew, proof.clone()).await;
    renewed.assert_ok();
    assert_eq!(renewed.json()["grant_until_ms"], grant.json()["grant_until_ms"]);
    site.post(&owner, &renew, proof.clone()).await.assert_status(412);
    observe(&mut proof, &renewed.json());
    let stop = json!({"epoch":proof["epoch"],"generation":proof["generation"]});
    for _ in 0..2 {
        site.send(Some(&owner), Method::Delete, &path, Some(stop.clone()))
            .await
            .assert_status(204);
    }
    site.get(&first, &read).await.assert_status(404);
    site.post(&owner, &renew, proof.clone()).await.assert_status(412);
    site.put(&owner, &path, proof.clone()).await.assert_status(412);
    observe(&mut proof, &site.get(&owner, &path).await.json());
    let changed = site.put(&owner, &path, proof.clone()).await;
    changed.assert_ok();
    site.send(Some(&owner), Method::Delete, &path, Some(stop))
        .await
        .assert_status(412);
    site.get(&next, &read).await.assert_ok();
    let rev = &proof["revision"];
    let guarded = format!("/trips/{uuid}/unshared");
    assert_eq!(site.get(&owner, &guarded).await.json()["revision"], *rev);
    site.send(Some(&owner), Method::Delete, &guarded, Some(json!({"revision":rev})))
        .await
        .assert_status(412);
    let appended = site
        .post(
            &owner,
            &format!("{guarded}/points?revision={}", rev.as_str().unwrap()),
            json!({"points":walk(0,2)}),
        )
        .await;
    appended.assert_ok();
    site.get(&next, &read).await.assert_status(404);
    observe(&mut proof, &changed.json());
    proof["revision"] = appended.json()["revision"].clone();
    proof["next_seq"] = json!(2);
    site.put(&owner, &path, proof.clone()).await.assert_status(412);
    site.patch(
        &owner,
        &format!("{guarded}?revision={}&next_seq=2", proof["revision"].as_str().unwrap()),
        json!({"name":"Walk","ended_at_ms":t_of(3)}),
    )
    .await
    .assert_ok();
    app.assert_database_count("live_sources", 0).await;
    app.assert_database_count("live_grants", 0).await;
    Ok(())
}

#[laravel::test]
async fn live_terminal_transitions_cut_pending_and_accepted_access(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let api = Site::on(&app, Mount::Api);
    for action in [
        "withdraw", "cancel", "decline", "source", "grant", "finish", "delete", "block", "blocker", "owner", "peer",
    ] {
        let owner = site.person(&format!("w_{action}")).await?;
        let peer = site.person(&format!("p_{action}")).await?;
        let (uuid, mut proof) = recorder(&site, &owner).await;
        let trip = format!("/trips/{uuid}");
        let path = format!("{trip}/live");
        let get = format!("/live/{uuid}");
        let ask = offer(&proof, &peer);
        let requests = format!("{path}/requests");
        let request = site.post(&owner, &requests, ask.clone()).await;
        request.assert_status(201);
        let id = request.json()["friendship_id"].as_i64().unwrap();
        let friend = format!("/friends/{id}");
        let accept = format!("{friend}/accept");
        let state = site.get(&owner, &path).await.json();
        observe(&mut proof, &state);
        site.send(
            Some(&owner),
            Method::Delete,
            &format!("{trip}/unshared"),
            Some(json!({"revision":proof["revision"]})),
        )
        .await
        .assert_status(412);
        let before = matches!(action, "delete" | "block" | "blocker" | "owner" | "peer");
        if before {
            api.post(&peer, &accept, json!({})).await.assert_ok();
            site.get(&peer, &get).await.assert_ok();
        }
        let walk = laravel::str::Uuid::parse_str(&uuid).unwrap();
        match action {
            "withdraw" => {
                let remove = format!("{path}/{id}");
                site.send(Some(&peer), Method::Delete, &remove, Some(state.clone()))
                    .await
                    .assert_status(404);
                site.send(Some(&owner), Method::Delete, &remove, Some(state))
                    .await
                    .assert_status(204);
            }
            "cancel" | "decline" => {
                site.delete(if action == "cancel" { &owner } else { &peer }, &friend)
                    .await
                    .assert_status(204);
                assert_eq!(site.post(&owner, &requests, ask).await.json(), request.json());
                assert_eq!(site.get(&peer, "/friends").await.json()["friendships"], json!([]));
                site.befriend(&owner, &peer).await;
            }
            "source" | "grant" => {
                let source = action == "source";
                db::query!(
                    "UPDATE live_sources s SET
                    source_until=CASE WHEN {source} THEN statement_timestamp() ELSE source_until END,
                    grant_until=CASE WHEN {source} THEN grant_until ELSE statement_timestamp() END
                    FROM trips t WHERE t.uuid={walk} AND t.id=s.trip_id"
                )
                .update()
                .await?;
                site.post(&owner, &format!("{path}/lease"), proof)
                    .await
                    .assert_status(412);
            }
            "finish" => {
                api.patch(&owner, &trip, json!({"ended_at_ms":t_of(5)}))
                    .await
                    .assert_ok();
                db::query!("UPDATE trips SET ended_at=NULL WHERE uuid={walk}")
                    .update()
                    .await?;
                site.get(&owner, &path).await.assert_status(412);
            }
            "delete" => {
                site.delete(&owner, &trip).await.assert_status(204);
            }
            "block" | "blocker" => {
                let (a, b) = if action == "block" {
                    (&owner, &peer)
                } else {
                    (&peer, &owner)
                };
                site.post(a, "/blocks", json!({"username":b.username()}))
                    .await
                    .assert_status(201);
            }
            "owner" => owner.user.clone().erase().await?,
            "peer" => peer.user.clone().erase().await?,
            _ => unreachable!(),
        }
        if !before && !matches!(action, "cancel" | "decline") {
            site.post(&peer, &accept, json!({})).await.assert_ok();
        }
        if action != "peer" {
            site.get(&peer, &get).await.assert_status(404);
        }
        if !matches!(action, "source" | "grant") {
            let remaining = db::query!("SELECT count(*) FROM live_grants WHERE friendship_id={id}")
                .scalar::<i64>()
                .await?;
            assert_eq!(remaining, Some(0), "{action}");
        }
    }
    Ok(())
}

#[laravel::test]
async fn live_hints_and_deadlines_only_cover_the_current_authorized_audience(app: Application) -> laravel::Result<()> {
    db::query!("SET LOCAL turlink.updates='on'").statement().await?;
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("walker").await?;
    let peer = site.person("peer").await?;
    let waiting = site.person("waiting").await?;
    let id = site.befriend(&owner, &peer).await;
    let (uuid, mut proof) = recorder(&site, &owner).await;
    let path = format!("/trips/{uuid}/live");
    proof["mode"] = json!("selected");
    proof["friends"] = json!([id]);
    let answer = site.put(&owner, &path, proof.clone()).await;
    answer.assert_ok();
    observe(&mut proof, &answer.json());
    let viewer = peer.id();
    let pending = waiting.id();
    db::query!("DELETE FROM update_outbox").delete().await?;
    site.post(&owner, &format!("{path}/requests"), offer(&proof, &waiting))
        .await
        .assert_status(201);
    assert_eq!(
        db::query!("SELECT count(*) FROM update_outbox WHERE {pending}=ANY(recipients)")
            .scalar::<i64>()
            .await?,
        Some(1),
        "the request hint alone"
    );
    let state = site.get(&owner, &path).await.json();
    db::query!("DELETE FROM update_outbox").delete().await?;
    let deadline = db::query!(
        "UPDATE live_sources SET grant_until=statement_timestamp()+interval '5 seconds'
            RETURNING floor(extract(epoch FROM grant_until)*1000)::bigint"
    )
    .select_one_as::<i64>()
    .await?
    .unwrap();
    let read = site.get(&peer, &format!("/live/{uuid}")).await;
    read.assert_ok();
    assert_eq!(read.json()["valid_until_ms"], deadline);
    let source = db::query!(
        "UPDATE live_sources SET source_until=statement_timestamp()+interval '3 seconds'
            RETURNING floor(extract(epoch FROM source_until)*1000)::bigint"
    )
    .select_one_as::<i64>()
    .await?
    .unwrap();
    assert_eq!(
        site.get(&peer, &format!("/live/{uuid}")).await.json()["valid_until_ms"],
        source
    );
    site.send(Some(&owner), Method::Delete, &path, Some(state))
        .await
        .assert_status(204);
    assert_eq!(
        db::query!("SELECT count(*) FROM update_outbox WHERE {viewer}=ANY(recipients)")
            .scalar::<i64>()
            .await?,
        Some(1)
    );
    assert_eq!(
        db::query!("SELECT count(*) FROM update_outbox WHERE {pending}=ANY(recipients)")
            .scalar::<i64>()
            .await?,
        Some(0)
    );
    site.get(&peer, &format!("/live/{uuid}")).await.assert_status(404);
    Ok(())
}

#[laravel::test]
async fn live_proof_cannot_be_added_later_on_either_mount(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("walker").await?;
    for mount in MOUNTS {
        let path = format!("/trips/{}", laravel::str::uuid());
        let secret = laravel::str::random(43);
        Site::on(&app, mount)
            .put(&owner, &path, json!({"started_at_ms":T0}))
            .await
            .assert_status(201);
        for later in MOUNTS {
            Site::on(&app, later)
                .put(&owner, &path, json!({"started_at_ms":T0,"live_secret":secret}))
                .await
                .assert_ok();
        }
        site.get(&owner, &format!("{path}/live")).await.assert_status(412);
    }
    app.assert_database_count("live_sources", 0).await;
    Ok(())
}

#[laravel::test]
async fn live_expiry_requires_new_confirmation_even_if_the_audience_is_unchanged(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("walker").await?;
    let reader = site.person("reader").await?;
    let pair = site.befriend(&owner, &reader).await;
    let (uuid, mut proof) = recorder(&site, &owner).await;
    let path = format!("/trips/{uuid}/live");
    proof["mode"] = json!("selected");
    proof["friends"] = json!([pair]);
    for source in [true, false] {
        let grant = site.put(&owner, &path, proof.clone()).await;
        grant.assert_ok();
        observe(&mut proof, &grant.json());
        db::query!(
            "UPDATE live_sources SET
                source_until=CASE WHEN {source} THEN statement_timestamp() ELSE source_until END,
                grant_until=CASE WHEN {source} THEN grant_until ELSE statement_timestamp() END"
        )
        .update()
        .await?;
        site.put(&owner, &path, proof.clone()).await.assert_status(412);
        site.get(&reader, &format!("/live/{uuid}")).await.assert_status(404);
        let state = site.get(&owner, &path).await.json();
        assert_ne!(proof["version"], state["version"]);
        observe(&mut proof, &state);
    }
    site.put(&owner, &path, proof).await.assert_ok();
    Ok(())
}

#[laravel::test]
async fn live_offer_checks_the_walk_before_any_name_dependent_refusal(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("walker").await?;
    let peer = site.person("peer").await?;
    let disabled = site.person("disabled").await?;
    let id = disabled.id();
    db::query!("UPDATE users SET accept_friend_requests=false WHERE id={id}")
        .update()
        .await?;
    site.post(&peer, "/blocks", json!({"username":owner.username()}))
        .await
        .assert_status(201);
    let (uuid, proof) = recorder(&site, &owner).await;
    let trip = format!("/trips/{uuid}");
    let path = format!("{trip}/live/requests");
    for name in ["unknown", peer.username(), disabled.username(), owner.username()] {
        let mut ask = offer(&proof, &peer);
        ask["username"] = json!(name);
        ask["eligible"] = json!("0-1");
        site.post(&owner, &path, ask).await.assert_status(412);
    }
    for ended in [false, true] {
        if ended {
            site.patch(&owner, &trip, json!({"ended_at_ms":t_of(2)}))
                .await
                .assert_ok();
        }
        for name in ["unknown", peer.username(), disabled.username(), owner.username()] {
            let mut ask = offer(&proof, &peer);
            ask["username"] = json!(name);
            if !ended {
                ask["live_secret"] = json!(laravel::str::random(43));
            }
            let refused = site.post(&owner, &path, ask).await;
            refused.assert_status(412);
            assert_private(&refused, "invalid live offer");
        }
    }
    Ok(())
}

#[laravel::test]
async fn live_refused_operations_cannot_grant_after_cancellation_or_name_reassignment(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("walker").await?;
    let peer = site.person("peer").await?;
    let (uuid, proof) = recorder(&site, &owner).await;
    let path = format!("/trips/{uuid}/live/requests");
    let incoming = site
        .post(&peer, "/friends", json!({"username":owner.username()}))
        .await
        .json();
    let id = incoming["friendship"]["id"].as_i64().unwrap();
    let crossed = offer(&proof, &peer);
    site.post(&owner, &path, crossed.clone()).await.assert_status(412);
    site.delete(&peer, &format!("/friends/{id}")).await.assert_status(204);
    site.post(&owner, &path, crossed).await.assert_status(412);
    let mut absent = offer(&proof, &peer);
    absent["username"] = json!("new_web");
    site.post(&owner, &path, absent.clone()).await.assert_status(422);
    let new = site.person("new").await?;
    assert_refused(
        &site.post(&owner, &path, absent).await,
        "username",
        "api.error.friend_unavailable",
        "retry",
    );
    app.assert_database_count("friendships", 0).await;
    app.assert_database_count("live_grants", 0).await;
    app.assert_database_count("social_activity", 0).await;
    site.post(&owner, &path, offer(&proof, &new)).await.assert_status(201);
    Ok(())
}

#[laravel::test]
async fn live_withdrawing_one_friend_keeps_the_other_and_acceptance_rejects_stale_withdrawal(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("walker").await?;
    let first = site.person("first").await?;
    let next = site.person("next").await?;
    let id = site.befriend(&owner, &first).await;
    let foreign = site.befriend(&first, &next).await;
    let (uuid, mut proof) = recorder(&site, &owner).await;
    let path = format!("/trips/{uuid}/live");
    let read = format!("/live/{uuid}");
    proof["mode"] = json!("selected");
    proof["friends"] = json!([id, foreign]);
    site.put(&owner, &path, proof.clone()).await.assert_status(412);
    proof["friends"] = json!([id]);
    let selected = site.put(&owner, &path, proof.clone()).await.json();
    observe(&mut proof, &selected);
    let pending = site
        .post(&owner, &format!("{path}/requests"), offer(&proof, &next))
        .await
        .json();
    let pair = pending["friendship_id"].as_i64().unwrap();
    let before = site.get(&owner, &path).await.json();
    site.post(&next, &format!("/friends/{pair}/accept"), json!({}))
        .await
        .assert_ok();
    db::query!("UPDATE friendships SET accepted_at=statement_timestamp()+interval '1 minute' WHERE id={pair}")
        .update()
        .await?;
    site.get(&next, &read).await.assert_ok();
    let remove = format!("{path}/{id}");
    site.send(Some(&owner), Method::Delete, &remove, Some(before.clone()))
        .await
        .assert_status(412);
    site.get(&first, &read).await.assert_ok();
    let state = site.get(&owner, &path).await.json();
    site.send(Some(&owner), Method::Delete, &remove, Some(state))
        .await
        .assert_status(204);
    site.get(&first, &read).await.assert_status(404);
    site.get(&next, &read).await.assert_ok();
    let partial = site.get(&owner, &path).await.json();
    assert_eq!(partial["consent_epoch"], before["epoch"]);
    assert_ne!(partial["epoch"], before["epoch"]);
    observe(&mut proof, &before);
    upload_live(&site, &owner, &uuid, &mut proof, walk(0, 2), false).await;
    site.get(&next, &read).await.assert_ok();
    site.get(&first, &read).await.assert_status(404);
    assert_eq!(
        site.get(&owner, &path).await.json()["audience"],
        json!([{"id":pair,"state":"accepted"}])
    );
    Ok(())
}

/// Stall the write after its initial version check. A new deadline cannot hide the expired one.
#[laravel::test]
async fn live_replacement_waiting_past_the_old_deadline_rolls_back(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("walker").await?;
    let first = site.person("first").await?;
    let next = site.person("next").await?;
    let id = site.befriend(&owner, &first).await;
    let added = site.befriend(&owner, &next).await;
    let (uuid, mut proof) = recorder(&site, &owner).await;
    let path = format!("/trips/{uuid}/live");
    proof["mode"] = json!("selected");
    proof["friends"] = json!([id]);
    let grant = site.put(&owner, &path, proof.clone()).await;
    grant.assert_ok();
    observe(&mut proof, &grant.json());
    proof["friends"] = json!([added]);
    db::query!(
        "CREATE FUNCTION delay_live_grant() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
            PERFORM pg_sleep(0.4);
            RETURN NEW;
         END $$"
    )
    .statement()
    .await?;
    db::query!(
        "CREATE TRIGGER delay_grant AFTER INSERT ON live_grants
        FOR EACH ROW EXECUTE FUNCTION delay_live_grant()"
    )
    .statement()
    .await?;
    db::query!("UPDATE live_sources SET source_until=statement_timestamp()+interval '250 milliseconds'")
        .update()
        .await?;
    site.put(&owner, &path, proof.clone()).await.assert_status(412);
    let after = site.get(&owner, &path).await.json();
    assert_eq!(after["epoch"], proof["epoch"]);
    assert_eq!(after["audience"], grant.json()["audience"]);
    assert_eq!(after["active"], false);
    site.get(&next, &format!("/live/{uuid}")).await.assert_status(404);
    Ok(())
}

/// A recorder acknowledges precisely the prefix it sent, independently of the live audience.
async fn upload_live(
    site: &Site<'_>,
    owner: &Person,
    uuid: &str,
    proof: &mut Value,
    points: Vec<Value>,
    guarded: bool,
) {
    let path = if guarded {
        format!(
            "/trips/{uuid}/unshared/points?revision={}",
            proof["revision"].as_str().unwrap()
        )
    } else {
        format!("/trips/{uuid}/points")
    };
    let answer = site
        .post(
            owner,
            &path,
            json!({"points":points,"live_secret":proof["live_secret"],
      "live_revision":proof["revision"],"live_epoch":proof["epoch"]}),
        )
        .await;
    answer.assert_ok();
    let body = answer.json();
    assert!(body["revision"].is_string());
    proof["revision"] = body["revision"].clone();
    proof["next_seq"] = body["next_seq"].clone();
}

#[laravel::test]
async fn live_history_is_filtered_before_acceptance_and_only_confirmed_suffixes_advance(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("walker").await?;
    let peer = site.person("peer").await?;
    let (uuid, mut proof) = recorder(&site, &owner).await;
    let control = format!("/trips/{uuid}/live");
    let get = format!("/live/{uuid}");
    let mut points = walk(0, 9);
    points[6]["new_segment"] = json!(true);
    points[7]["t"] = json!(t_of(4));
    points[8]["t"] = json!(laravel::now().timestamp().as_millisecond() + 30_000);
    upload_live(&site, &owner, &uuid, &mut proof, points, false).await;
    for invalid in [
        Value::Null,
        json!("1-9"),
        json!("0-5,4-7"),
        json!("3-2"),
        json!("0--0"),
        json!("foo"),
    ] {
        let mut bad = offer(&proof, &peer);
        bad["eligible"] = invalid;
        site.post(&owner, &format!("{control}/requests"), bad)
            .await
            .assert_status(412);
    }
    proof["eligible"] = json!("1-2,4-8");
    let request = site
        .post(&owner, &format!("{control}/requests"), offer(&proof, &peer))
        .await;
    request.assert_status(201);
    let id = request.json()["friendship_id"].as_i64().unwrap();
    site.get(&peer, &get).await.assert_status(404);
    site.post(&peer, &format!("/friends/{id}/accept"), json!({}))
        .await
        .assert_ok();
    observe(&mut proof, &site.get(&owner, &control).await.json());
    let first = site.get(&peer, &get).await;
    first.assert_ok();
    let first = first.json();
    assert_eq!(first["friendship_id"], id);
    assert_eq!(first["position"], json!({"lon":10.0,"lat":lat_of(6),"t":t_of(6)}));
    let source = first["source"].as_str().expect("opaque display generation");
    let xy = |i| json!([10.0, lat_of(i)]);
    assert_eq!(
        first["chunks"],
        json!([{"join":false,"segments":[[xy(1),xy(2)],[xy(4),xy(5)],[xy(6),xy(7)]]}])
    );
    let list = site.get(&peer, "/live").await.json();
    assert_eq!(list["walks"][0]["position"], first["position"]);
    assert!(list["walks"][0].get("chunks").is_none());
    let mut next = walk(9, 2);
    next[0]["t"] = json!(t_of(6));
    next[1]["t"] = json!(t_of(1));
    upload_live(&site, &owner, &uuid, &mut proof, next, true).await;
    let changed = site
        .get(&peer, &format!("{get}/changes?source={source}&epoch=1&since=1"))
        .await
        .json();
    assert_eq!(changed["position"], json!({"lon":10.0,"lat":lat_of(9),"t":t_of(6)}));
    assert_eq!(changed["chunks"][0]["segments"][3], json!([xy(9), xy(10)]));
    assert_eq!(changed["reset"], false);
    assert_eq!(changed["replace_last"], true);
    upload_live(&site, &owner, &uuid, &mut proof, walk(9, 2), false).await;
    let unchanged = site
        .get(&peer, &format!("{get}/changes?source={source}&epoch=1&since=2"))
        .await
        .json();
    assert_eq!(unchanged["chunks"], json!([]));
    assert_eq!(unchanged["projection_version"], 2);
    db::query!("UPDATE live_sources SET dirty_at=NULL").update().await?;
    site.delete(&owner, &format!("/trips/{uuid}/points?ranges=3-3"))
        .await
        .assert_ok();
    let hidden = site
        .get(&peer, &format!("{get}/changes?source={source}&epoch=1&since=1"))
        .await
        .json();
    assert_eq!(hidden["projection_version"], 2);
    assert_eq!(hidden["chunks"], changed["chunks"]);
    assert_eq!(
        db::query!("SELECT dirty_at IS NULL FROM live_sources")
            .scalar::<bool>()
            .await?,
        Some(true)
    );
    site.delete(&owner, &format!("/trips/{uuid}/points?ranges=6-6,9-9"))
        .await
        .assert_ok();
    let after = site
        .get(&peer, &format!("{get}/changes?source={source}&epoch=1&since=2"))
        .await
        .json();
    assert_eq!(after["reset"], true);
    assert_eq!(after["position"]["t"], t_of(5));
    assert_eq!(after["chunks"][0]["segments"][2], json!([xy(7)]));
    site.post(&owner, &format!("/trips/{uuid}/points"), json!({"points":walk(11,1)}))
        .await
        .assert_ok();
    site.get(&peer, &get).await.assert_status(404);
    site.delete(&owner, &format!("/trips/{uuid}/points?ranges=5-5"))
        .await
        .assert_ok();
    app.assert_database_count("live_chunks", 0).await;
    assert_eq!(
        db::query!("SELECT position IS NULL FROM live_sources")
            .scalar::<bool>()
            .await?,
        Some(true)
    );
    Ok(())
}

#[laravel::test]
async fn live_delta_survives_a_bad_clock_only_batch_across_a_chunk_boundary(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("walker").await?;
    let peer = site.person("peer").await?;
    let pair = site.befriend(&owner, &peer).await;
    let (uuid, mut proof) = recorder(&site, &owner).await;
    let path = format!("/trips/{uuid}/live");
    let get = format!("/live/{uuid}");
    upload_live(&site, &owner, &uuid, &mut proof, walk(0, 255), false).await;
    proof["mode"] = json!("all");
    proof["friends"] = json!([pair]);
    proof["eligible"] = json!("0-254");
    let grant = site.put(&owner, &path, proof.clone()).await;
    grant.assert_ok();
    observe(&mut proof, &grant.json());
    let initial = site.get(&peer, &get).await.json();
    let source = initial["source"].as_str().expect("opaque display generation");
    upload_live(&site, &owner, &uuid, &mut proof, walk(255, 1), false).await;
    let mut bad = walk(256, 1);
    bad[0]["t"] = json!(laravel::now().timestamp().as_millisecond() + 30_000);
    upload_live(&site, &owner, &uuid, &mut proof, bad, false).await;
    let next = site
        .get(&peer, &format!("{get}/changes?source={source}&epoch=1&since=1"))
        .await
        .json();
    assert_eq!(next["projection_version"], 2);
    for suffix in ["".to_owned(), format!("&source={}", laravel::str::uuid())] {
        let stale = site
            .get(&peer, &format!("{get}/changes?epoch=1&since=2{suffix}"))
            .await
            .json();
        assert_eq!(stale["reset"], true);
        assert_eq!(stale["chunks"], next["chunks"]);
    }
    assert_eq!(next["position"]["t"], t_of(255));
    assert_eq!(next["replace_last"], true);
    assert_eq!(next["chunks"][0]["segments"][0][1], json!([10.0, lat_of(255)]));
    upload_live(&site, &owner, &uuid, &mut proof, walk(257, 1), false).await;
    let gap = site
        .get(&peer, &format!("{get}/changes?source={source}&epoch=1&since=1"))
        .await
        .json();
    assert_eq!(gap["reset"], true);
    assert_eq!(gap["chunks"][1]["join"], false);
    assert_eq!(gap["chunks"][1]["segments"][0], json!([[10.0, lat_of(257)]]));
    site.post(&owner, &format!("{path}/lease"), proof.clone())
        .await
        .assert_ok();
    site.patch(&owner, &format!("/trips/{uuid}"), json!({"ended_at_ms":t_of(258)}))
        .await
        .assert_ok();
    site.get(&peer, &get).await.assert_status(404);
    app.assert_database_count("live_chunks", 0).await;
    site.send(
        Some(&owner),
        Method::Delete,
        &path,
        Some(json!({"generation":proof["generation"],"epoch":1})),
    )
    .await
    .assert_status(204);
    Ok(())
}

#[laravel::test]
async fn live_proof_cannot_claim_a_foreign_suffix_even_with_the_current_revision(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("walker").await?;
    let peer = site.person("peer").await?;
    let pair = site.befriend(&owner, &peer).await;
    for mount in MOUNTS {
        let (uuid, mut proof) = recorder(&site, &owner).await;
        let path = format!("/trips/{uuid}");
        // A writer that proves nothing, from the app; the secret with a revision it never saw, from the web.
        let batch = match mount {
            Mount::Api => json!({"points":walk(0,1)}),
            Mount::Account => {
                json!({"points":walk(0,1),"live_secret":proof["live_secret"],"live_revision":proof["generation"]})
            }
        };
        Site::on(&app, mount)
            .post(&owner, &format!("{path}/points"), batch)
            .await
            .assert_ok();
        let actual = site.get(&owner, &format!("{path}/unshared")).await.json();
        proof["revision"] = actual["revision"].clone();
        proof["next_seq"] = json!(1);
        proof["mode"] = json!("all");
        proof["friends"] = json!([pair]);
        proof["eligible"] = json!("0-0");
        upload_live(&site, &owner, &uuid, &mut proof, walk(0, 1), false).await;
        site.put(&owner, &format!("{path}/live"), proof)
            .await
            .assert_status(412);
    }
    Ok(())
}

#[laravel::test]
async fn live_an_invalid_first_batch_never_invents_a_position_or_a_change(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("walker").await?;
    let peer = site.person("peer").await?;
    let pair = site.befriend(&owner, &peer).await;
    let (uuid, mut proof) = recorder(&site, &owner).await;
    proof["mode"] = json!("selected");
    proof["friends"] = json!([pair]);
    let control = format!("/trips/{uuid}/live");
    let grant = site.put(&owner, &control, proof.clone()).await;
    grant.assert_ok();
    observe(&mut proof, &grant.json());
    let mut batch = walk(0, 2);
    batch[0]["t"] = json!(T0 - 1);
    batch[1]["t"] = json!(laravel::now().timestamp().as_millisecond() + 30_000);
    upload_live(&site, &owner, &uuid, &mut proof, batch, false).await;
    let get = format!("/live/{uuid}");
    let empty = site.get(&peer, &get).await.json();
    assert_eq!(empty["projection_version"], 1);
    assert_eq!(empty["position"], Value::Null);
    assert_eq!(empty["chunks"], json!([]));
    upload_live(&site, &owner, &uuid, &mut proof, walk(2, 1), false).await;
    let one = site.get(&peer, &get).await.json();
    assert_eq!(one["position"]["t"], t_of(2));
    assert_eq!(one["chunks"][0]["segments"], json!([[[10.0, lat_of(2)]]]));
    site.delete(&owner, &format!("/trips/{uuid}/points?ranges=2-2"))
        .await
        .assert_ok();
    let gone = site.get(&peer, &get).await.json();
    assert_eq!(gone["position"], Value::Null);
    assert_eq!(gone["chunks"], json!([]));
    Ok(())
}

#[laravel::test]
async fn live_expired_display_is_purged_when_its_points_are_removed(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("walker").await?;
    let peer = site.person("peer").await?;
    let pair = site.befriend(&owner, &peer).await;
    let (uuid, mut proof) = recorder(&site, &owner).await;
    let path = format!("/trips/{uuid}");
    upload_live(&site, &owner, &uuid, &mut proof, walk(0, 3), false).await;
    proof["friends"] = json!([pair]);
    proof["mode"] = json!("selected");
    proof["eligible"] = json!("0-2");
    site.put(&owner, &format!("{path}/live"), proof).await.assert_ok();
    app.assert_database_count("live_chunks", 1).await;
    db::query!("UPDATE live_sources SET source_until=statement_timestamp()-interval '1 second'")
        .update()
        .await?;
    site.delete(&owner, &format!("{path}/points?ranges=2-2"))
        .await
        .assert_ok();
    app.assert_database_count("live_chunks", 0).await;
    assert_eq!(
        db::query!("SELECT position IS NULL AND eligible_tail IS NULL FROM live_sources")
            .scalar::<bool>()
            .await?,
        Some(true)
    );
    site.get(&peer, &format!("/live/{uuid}")).await.assert_status(404);
    Ok(())
}

#[laravel::test]
async fn live_receipts_guard_uncertain_confirmation_and_allow_an_acknowledged_delete(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("walker").await?;
    let peer = site.person("peer").await?;
    let pair = site.befriend(&owner, &peer).await;
    let (uuid, mut proof) = recorder(&site, &owner).await;
    let path = format!("/trips/{uuid}");
    let control = format!("{path}/live");
    proof["mode"] = json!("selected");
    proof["friends"] = json!([pair]);
    proof["confirmation"] = json!(laravel::str::uuid());
    let consent = site.put(&owner, &control, proof.clone()).await;
    consent.assert_ok();
    assert!(consent.json().get("confirmation").is_none());
    observe(&mut proof, &consent.json());
    let mut stop = json!({"generation":proof["generation"],"epoch":1,"confirmation":laravel::str::uuid()});
    site.send(Some(&owner), Method::Delete, &control, Some(stop.clone()))
        .await
        .assert_status(412);
    upload_live(&site, &owner, &uuid, &mut proof, walk(0, 3), false).await;
    let removed = site
        .delete(&owner, &format!("{path}/points?ranges=1-1&revision=1"))
        .await
        .json();
    assert_eq!(removed["generation"], proof["generation"]);
    assert_eq!(removed["previous_revision"], proof["revision"]);
    assert_ne!(removed["revision"], proof["revision"]);
    proof["revision"] = removed["revision"].clone();
    upload_live(&site, &owner, &uuid, &mut proof, walk(3, 1), false).await;
    let display = site.get(&peer, &format!("/live/{uuid}")).await.json();
    assert_eq!(display["position"]["t"], t_of(3));
    stop["confirmation"] = proof["confirmation"].clone();
    site.send(Some(&owner), Method::Delete, &control, Some(stop))
        .await
        .assert_status(204);
    Ok(())
}

#[laravel::test]
async fn live_late_duplicate_without_a_display_change_preserves_the_previous_delta(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("walker").await?;
    let peer = site.person("peer").await?;
    let pair = site.befriend(&owner, &peer).await;
    let (uuid, mut proof) = recorder(&site, &owner).await;
    proof["mode"] = json!("selected");
    proof["friends"] = json!([pair]);
    let grant = site
        .put(&owner, &format!("/trips/{uuid}/live"), proof.clone())
        .await
        .json();
    observe(&mut proof, &grant);
    upload_live(&site, &owner, &uuid, &mut proof, walk(0, 2), false).await;
    let get = format!("/live/{uuid}");
    let before = site.get(&peer, &get).await.json();
    db::query!("UPDATE live_sources SET dirty_at=NULL").update().await?;
    let mut duplicate = walk(1, 1);
    duplicate[0]["seq"] = json!(2);
    duplicate[0]["t"] = json!(t_of(0));
    upload_live(&site, &owner, &uuid, &mut proof, duplicate, false).await;
    let after = site.get(&peer, &get).await.json();
    for field in ["chunks", "position", "projection_version"] {
        assert_eq!(after[field], before[field], "{field}");
    }
    assert_eq!(
        db::query!("SELECT dirty_at IS NULL AND verified_next_seq=3 FROM live_sources")
            .scalar::<bool>()
            .await?,
        Some(true)
    );
    let delta = format!(
        "{get}/changes?source={}&epoch=1&since=1",
        before["source"].as_str().unwrap()
    );
    let pending = site.get(&peer, &delta).await.json();
    assert_eq!(pending["reset"], false);
    assert_eq!(pending["replace_last"], false);
    assert_eq!(pending["chunks"], before["chunks"]);
    site.delete(&owner, &format!("/trips/{uuid}/points?ranges=2-2"))
        .await
        .assert_ok();
    let after_delete = site.get(&peer, &delta).await.json();
    for field in ["chunks", "position", "projection_version", "reset", "replace_last"] {
        assert_eq!(after_delete[field], pending[field], "{field}");
    }
    assert_eq!(
        db::query!("SELECT dirty_at IS NULL AND verified_next_seq=3 FROM live_sources")
            .scalar::<bool>()
            .await?,
        Some(true)
    );
    Ok(())
}

#[laravel::test]
async fn live_continuous_chunks_join_across_chunk_and_page_boundaries(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("walker").await?;
    let peer = site.person("peer").await?;
    let pair = site.befriend(&owner, &peer).await;
    let (uuid, mut proof) = recorder(&site, &owner).await;
    for first in (0..4096).step_by(500) {
        upload_live(
            &site,
            &owner,
            &uuid,
            &mut proof,
            walk(first, (4096 - first).min(500)),
            false,
        )
        .await;
    }
    proof["mode"] = json!("selected");
    proof["friends"] = json!([pair]);
    proof["eligible"] = json!("0-4095");
    let control = format!("/trips/{uuid}/live");
    let grant = site.put(&owner, &control, proof.clone()).await.json();
    observe(&mut proof, &grant);
    let get = format!("/live/{uuid}");
    let before = site.get(&peer, &get).await.json();
    let mut chunks = before["chunks"].as_array().unwrap().clone();
    assert_eq!(chunks.len(), 16);
    assert_eq!(chunks[0]["join"], false);
    assert_eq!(chunks[1]["join"], true);
    assert_eq!(chunks[0]["segments"][0][1], json!([10.0, lat_of(255)]));
    assert_eq!(chunks[1]["segments"][0][0], json!([10.0, lat_of(256)]));
    upload_live(&site, &owner, &uuid, &mut proof, walk(4096, 2), false).await;
    let path = format!(
        "{get}/changes?source={}&epoch=1&since=1",
        before["source"].as_str().unwrap()
    );
    let delta = site.get(&peer, &path).await.json();
    assert_eq!(delta["reset"], false);
    assert_eq!(delta["replace_last"], false);
    assert_eq!(delta["chunks"].as_array().unwrap().len(), 1);
    assert_eq!(delta["chunks"][0]["join"], true);
    assert_eq!(chunks[15]["segments"][0][1], json!([10.0, lat_of(4095)]));
    assert_eq!(delta["chunks"][0]["segments"][0][0], json!([10.0, lat_of(4096)]));
    chunks.extend_from_slice(delta["chunks"].as_array().unwrap());
    assert_eq!(json!(chunks), site.get(&peer, &get).await.json()["chunks"]);
    // A new confirmation spans the same boundary while seeding in pages of 16 chunks.
    proof["eligible"] = json!("0-4097");
    site.put(&owner, &control, proof).await.assert_ok();
    assert_eq!(json!(chunks), site.get(&peer, &get).await.json()["chunks"]);
    Ok(())
}

#[laravel::test]
async fn live_acceptance_returns_only_the_grant_activated_by_this_web_write(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    for mode in ["plain", "conditional", "crossed", "bearer"] {
        let owner = site.person(&format!("owner_{mode}")).await?;
        let peer = site.person(&format!("peer_{mode}")).await?;
        let (uuid, proof) = recorder(&site, &owner).await;
        let id = if mode == "plain" {
            site.post(&owner, "/friends", json!({"username":peer.username()}))
                .await
                .json()["friendship"]["id"]
                .as_i64()
                .unwrap()
        } else {
            site.post(&owner, &format!("/trips/{uuid}/live/requests"), offer(&proof, &peer))
                .await
                .json()["friendship_id"]
                .as_i64()
                .unwrap()
        };
        let target = Site::on(&app, if mode == "bearer" { Mount::Api } else { Mount::Account });
        let path = if mode == "crossed" {
            "/friends".to_owned()
        } else {
            format!("/friends/{id}/conditional/accept")
        };
        let answer = target.post(&peer, &path, json!({"username":owner.username()})).await;
        answer.assert_status(if mode == "crossed" { 201 } else { 200 });
        assert_private(&answer, mode);
        // The public model API still returns just the relationship for existing callers.
        let prior = app::models::Friendship::ask_matching(&peer.user, owner.username(), None).await?;
        assert!(matches!(prior, app::models::Asked::Existing(pair) if pair.id == id));
        let _ = app::models::Friendship::change_matching;
        if mode == "plain" || mode == "bearer" {
            assert!(answer.json().get("live_offer").is_none());
        } else {
            let display = site.get(&peer, &format!("/live/{uuid}")).await.json();
            assert_eq!(
                answer.json()["live_offer"],
                json!({"friendship_id":id,"uuid":uuid,"source":display["source"],"epoch":display["epoch"]})
            );
        }
    }
    Ok(())
}

/// A web recorder can check all finished permissions without telling the server which trip it follows.
#[laravel::test]
async fn web_shared_revision_matches_only_the_current_authorized_snapshot(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let api = Site::on(&app, Mount::Api);
    let owner = site.person("routeowner").await?;
    let viewer = site.person("navigator").await?;
    let other = site.person("other").await?;
    let pair = site.befriend(&owner, &viewer).await;
    site.befriend(&owner, &other).await;
    let uuid = site.ended_walk(&owner, POINTS).await;
    let path = format!("/trips/{uuid}/shares");
    site.post(&owner, &path, json!({"kind":"all_friends","hide_ends_m":20}))
        .await
        .assert_status(201);
    app.travel(1.seconds());
    let newer = site.ended_walk(&owner, POINTS).await;
    site.post(
        &owner,
        &format!("/trips/{newer}/shares"),
        json!({"kind":"all_friends","hide_ends_m":20}),
    )
    .await
    .assert_status(201);
    let field = "X-Shared-Revision";
    let revision = async |reader: &Person| {
        let response = app.get("/account/me").acting_as(&reader.user).header(field, "1").await;
        response.assert_ok();
        response.header(field).map(str::to_owned)
    };
    let listed = async |route: &str| {
        let response = site.get(&viewer, route).await;
        response.assert_ok();
        (
            response.header(field).expect("web shared revision").to_owned(),
            response.json(),
        )
    };
    let first_page = "/trips/shared?limit=1";
    for route in ["/me", "/trips/shared"] {
        api.get(&viewer, route).await.assert_header_missing(field);
    }
    site.get(&viewer, "/me").await.assert_header_missing(field);
    let (initial, _) = listed(first_page).await;
    assert_eq!(initial.len(), 64);
    assert!(initial.bytes().all(|byte| byte.is_ascii_hexdigit()));
    assert_eq!(revision(&viewer).await.as_ref(), Some(&initial));
    assert_ne!(revision(&other).await.as_ref(), Some(&initial));
    site.post(&viewer, "/trips/shared/seen", json!({}))
        .await
        .assert_status(204);
    assert_eq!(revision(&viewer).await.as_ref(), Some(&initial));

    site.post(
        &owner,
        &path,
        json!({"kind":"friend","friends":[pair],"hide_ends_m":20}),
    )
    .await
    .assert_status(201);
    let changed = async |before: String| {
        let latest = revision(&viewer).await.expect("authorized revision");
        assert_ne!(before, latest);
        assert_eq!(latest, listed(first_page).await.0);
        latest
    };
    let direct = changed(initial).await;
    let (first_revision, first) = listed(first_page).await;
    assert_eq!(first_revision, direct);
    assert_eq!(first["trips"].as_array().unwrap().len(), 1);
    assert_eq!(first["trips"][0]["uuid"], newer);
    let second_page = format!("{first_page}&cursor={}", first["next_cursor"].as_str().unwrap());
    let (second_revision, second) = listed(&second_page).await;
    assert_eq!(second_revision, direct);
    assert_eq!(second["trips"].as_array().unwrap().len(), 1);
    assert_eq!(second["trips"][0]["uuid"], uuid);
    assert!(second.get("next_cursor").is_none());

    // The only direct grant is on page two. Its edit must invalidate the full snapshot.
    let owner_id = owner.id();
    db::query!("UPDATE trip_shares SET gpx=NOT gpx WHERE owner_id={owner_id} AND kind='friend'")
        .update()
        .await?;
    let gpx = changed(direct).await;
    let (first_revision, first_after) = listed(first_page).await;
    let (second_revision, second_after) = listed(&second_page).await;
    assert_eq!(first_revision, gpx);
    assert_eq!(second_revision, gpx);
    assert_eq!(first_after["trips"], first["trips"]);
    assert_eq!(second_after["trips"][0]["uuid"], uuid);
    assert_ne!(second_after["trips"][0]["gpx"], second["trips"][0]["gpx"]);
    db::query!(
        "UPDATE trip_shares SET expires_at=now()+interval '1 minute' WHERE owner_id={owner_id} AND kind='friend'"
    )
    .update()
    .await?;
    let deadline = changed(gpx).await;
    db::query!("UPDATE trips SET updated_at=updated_at+interval '1 second' WHERE user_id={owner_id}")
        .update()
        .await?;
    let edited = changed(deadline).await;
    db::query!(
        "UPDATE trip_shares SET expires_at=now()-interval '1 second' WHERE owner_id={owner_id} AND kind='friend'"
    )
    .update()
    .await?;
    let prior = changed(edited).await;
    db::query!("DELETE FROM trip_shares WHERE owner_id={owner_id}")
        .delete()
        .await?;
    assert_ne!(revision(&viewer).await.as_ref(), Some(&prior));
    Ok(())
}

/// `count` more trips like `uuid`, with its numbers and shares: more than a page of the list without recording each.
async fn clone_shared_trip(uuid: &str, count: i32) -> laravel::Result<()> {
    db::query!(
        "WITH copies AS (
             INSERT INTO trips SELECT (jsonb_populate_record(t, jsonb_build_object(
                 'id', nextval(pg_get_serial_sequence('trips', 'id')), 'uuid', gen_random_uuid()))).*
               FROM trips t, generate_series(1, {count}) WHERE t.uuid={uuid}::uuid RETURNING id
         ), cuts AS (
             INSERT INTO trip_cuts SELECT (jsonb_populate_record(c, jsonb_build_object('trip_id', copies.id))).*
               FROM trip_cuts c JOIN trips t ON t.id=c.trip_id AND t.uuid={uuid}::uuid CROSS JOIN copies
         )
         INSERT INTO trip_shares SELECT (jsonb_populate_record(s, jsonb_build_object(
                 'id', gen_random_uuid(), 'trip_id', copies.id))).*
           FROM trip_shares s JOIN trips t ON t.id=s.trip_id AND t.uuid={uuid}::uuid CROSS JOIN copies"
    )
    .statement()
    .await?;
    Ok(())
}

/// The web finder shows one page of 100. An old-dated grant that commits after the list was acknowledged sorts behind
/// them: `unseen_first` brings it onto the page, so that it can be seen and acknowledged.
#[laravel::test]
async fn the_web_list_can_put_a_late_unseen_share_before_a_full_page_of_seen_ones(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let api = Site::on(&app, Mount::Api);
    let owner = site.person("routeowner").await?;
    let viewer = site.person("navigator").await?;
    site.befriend(&owner, &viewer).await;
    let late = site.ended_walk(&owner, POINTS).await;
    let first = site.ended_walk(&owner, POINTS).await;
    for uuid in [&late, &first] {
        site.post(&owner, &format!("/trips/{uuid}/shares"), json!({"kind":"all_friends"}))
            .await
            .assert_status(201);
    }
    clone_shared_trip(&first, 99).await?;
    let listed = async |route: &str| {
        let response = site.get(&viewer, route).await;
        response.assert_ok();
        response.json()
    };
    let acknowledge = async |list: &Value| {
        app.post("/account/trips/shared/seen")
            .header("X-Seen-Through", list["seen_through"].to_string())
            .acting_as(&viewer.user)
            .await
            .assert_status(204);
    };
    let waiting = async || site.get(&viewer, "/me").await.json()["badges"]["shared_trips"].clone();

    acknowledge(&listed("/trips/shared?limit=100").await).await;
    assert_eq!(waiting().await, 0);
    // An older date, from a transaction the acknowledged snapshot does not know and a later one does. The test is one
    // transaction, so the stored snapshot is moved back instead of another one committing.
    let account = viewer.id();
    db::query!("UPDATE users SET shared_seen_snapshot='3:3:'::pg_snapshot WHERE id={account}")
        .update()
        .await?;
    db::query!(
        "UPDATE trip_shares SET created_at='2020-01-01', granted_by='3'::xid8
          WHERE trip_id=(SELECT id FROM trips WHERE uuid={late}::uuid)"
    )
    .update()
    .await?;
    assert_eq!(waiting().await, 1);

    let newest = listed("/trips/shared?limit=100").await;
    assert_eq!(newest["trips"].as_array().unwrap().len(), 100);
    assert!(
        newest["trips"]
            .as_array()
            .unwrap()
            .iter()
            .all(|trip| trip["uuid"] != late.as_str())
    );
    let cursor = newest["next_cursor"].as_str().expect("a second page");

    let unseen = listed("/trips/shared?limit=100&unseen_first=1").await;
    assert_eq!(unseen["trips"].as_array().unwrap().len(), 100);
    assert_eq!(unseen["trips"][0]["uuid"], late.as_str());
    assert_eq!(unseen["trips"][0]["new"], true);
    // The rest keep the list's order. It is one page: there is no cursor into this order.
    assert_eq!(unseen["trips"][1], newest["trips"][0]);
    assert!(unseen.get("next_cursor").is_none());

    // `/api` does not know the parameter: whatever it holds, the answer is the default's.
    let default = api.get(&viewer, "/trips/shared?limit=100").await.json();
    for query in ["unseen_first=1", "unseen_first=junk", "unseen_first[]=1"] {
        let response = api.get(&viewer, &format!("/trips/shared?limit=100&{query}")).await;
        response.assert_ok();
        assert_eq!(response.json()["trips"], default["trips"], "{query}");
        assert_eq!(response.json()["next_cursor"], default["next_cursor"], "{query}");
    }
    for value in ["0", "yes"] {
        let response = site.get(&viewer, &format!("/trips/shared?unseen_first={value}")).await;
        assert_refused(&response, "unseen_first", "api.error.invalid", value);
    }
    let response = site
        .get(&viewer, &format!("/trips/shared?unseen_first=1&cursor={cursor}"))
        .await;
    assert_refused(&response, "cursor", "api.error.invalid", "a cursor");

    acknowledge(&unseen).await;
    assert_eq!(waiting().await, 0);
    Ok(())
}

/// Distinctive names make a private marker visible in assertions even if it moves to a new JSON field.
fn marker(index: usize, name: &str) -> Value {
    json!({"kind":"water","lat":lat_of(index),"lon":10.0,"name":name,"note":"Try the spring"})
}

#[laravel::test]
async fn story_every_reader_gets_the_same_projection_in_preview_json_and_gpx(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let world = World::build(&site).await?;
        let owner = &world.owner;
        let path = format!("/trips/{}", world.a);
        site.patch(owner, &path, json!({"description":"  A quiet ridge  "}))
            .await
            .assert_ok();
        site.patch(owner, &path, json!({"name":"Ridge"})).await.assert_ok();
        for (i, name, private, show) in [
            (0, "StartGate", false, false),
            (1, "BusStop", false, true),
            (99, "SecretBench", true, true),
            (100, "Spring", false, false),
            (199, "LastGate", false, false),
        ] {
            let mut p = marker(i, name);
            p["only_for_me"] = json!(private);
            p["show_near_ends"] = json!(show);
            let url = format!("{path}/places/{}", laravel::str::uuid());
            site.put(owner, &url, p.clone()).await.assert_ok();
            site.put(owner, &url, p).await.assert_ok();
        }
        let preview = site.get(owner, &format!("{path}?preview_m=200")).await.json();
        assert_eq!(preview["places"].as_array().unwrap().len(), 2);
        // A GPX import loses privacy flags. Only carry places safe for a later proposal.
        let plan = site.get(owner, &format!("{path}/gpx?plan=1")).await;
        let imported = parse_gpx(plan.text().as_bytes()).unwrap();
        assert_eq!(imported.waypoints.len(), 2);
        for name in ["BusStop", "Spring"] {
            assert!(plan.text().contains(name));
        }
        for name in ["SecretBench", "StartGate", "LastGate"] {
            assert!(!plan.text().contains(name));
        }
        assert_eq!(preview["places"][0]["name"], "BusStop");
        assert_eq!(preview["places"][1]["name"], "Spring");
        assert!(preview["places"][1]["along_m"].as_f64().unwrap() < 100.0 * LEG_M - 190.0);
        assert!(preview["places"][0].get("edge_m").is_none());
        for who in READERS {
            let reader = person(&world, who);
            let answer = site.get(reader, &path).await;
            let gpx = site.get(reader, &format!("{path}/gpx")).await;
            let count = match seen(who, Which::A) {
                Seen::Whole => 5,
                Seen::Cut { .. } => {
                    assert_eq!(answer.json()["places"], preview["places"]);
                    site.get(reader, &format!("{path}?preview_m=0"))
                        .await
                        .assert_status(404);
                    2
                }
                Seen::Gone => {
                    answer.assert_status(404);
                    gpx.assert_status(404);
                    continue;
                }
            };
            assert_eq!(answer.json()["description"], "A quiet ridge");
            assert_eq!(answer.json()["places"].as_array().unwrap().len(), count);
            assert_eq!(parse_gpx(gpx.text().as_bytes()).unwrap().waypoints.len(), count);
        }
        for (code, count) in [(&world.link, 2), (&world.view, 4)] {
            let response = site
                .absolute(None, Method::Get, &format!("/api/shared/{code}"), None)
                .await;
            assert!(!response.text().contains("SecretBench"));
            assert_eq!(response.json()["places"].as_array().unwrap().len(), count);
        }
        let gpx = site
            .absolute(None, Method::Get, &format!("/api/shared/{}/gpx", world.link), None)
            .await;
        assert!(!gpx.text().contains("SecretBench") && !gpx.text().contains("StartGate"));
        assert_eq!(parse_gpx(gpx.text().as_bytes()).unwrap().waypoints.len(), 2);
        let empty = site.get(owner, &format!("{path}?preview_m=2000")).await.json();
        assert!(empty["trip"]["cut"]["empty"] == true && empty.get("places").is_none());
        let list = site.get(owner, "/trips").await;
        assert!(!list.text().contains("A quiet ridge") && !list.text().contains("Spring"));
        site.patch(owner, &path, json!({"description":""})).await.assert_ok();
        assert!(site.get(owner, &path).await.json().get("description").is_none());
        site.delete(owner, &format!("{path}/points?ranges=95-105"))
            .await
            .assert_ok();
        let edited = site.get(owner, &path).await.json();
        let spring = edited["places"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["name"] == "Spring")
            .unwrap();
        assert_eq!(spring["only_for_me"], true);
        assert!(!site.get(&world.f1, &path).await.text().contains("Spring"));
    }
    Ok(())
}

#[laravel::test]
async fn story_limits_ownership_retries_and_cleanup(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let owner = site.person("mari").await?;
    let stranger = site.person("finn").await?;
    let uuid = site.ended_walk(&owner, POINTS).await;
    let path = format!("/trips/{uuid}");
    let url = format!("{path}/places/{}", laravel::str::uuid());
    site.put(&stranger, &url, marker(1, "Place")).await.assert_status(404);
    site.delete(&stranger, &url).await.assert_status(404);
    site.patch(&owner, &path, json!({"description":"ø".repeat(4000)}))
        .await
        .assert_ok();
    site.patch(&owner, &path, json!({"description":"ø".repeat(4001)}))
        .await
        .assert_status(422);
    for (key, bad) in [
        ("name", json!("a".repeat(121))),
        ("note", json!("a".repeat(501))),
        ("kind", json!("unknown")),
        ("lon", json!(200)),
        ("lat", json!(-95)),
    ] {
        let mut value = marker(2, "Place");
        value[key] = bad;
        site.put(&owner, &url, value).await.assert_status(422);
    }
    site.put(&owner, &url, marker(0, "Gate")).await.assert_ok();
    for i in 1..50 {
        site.put(
            &owner,
            &format!("{path}/places/{}", laravel::str::uuid()),
            marker(i, "Spot"),
        )
        .await
        .assert_ok();
    }
    site.put(&owner, &url, marker(3, "Gate")).await.assert_ok();
    site.put(
        &owner,
        &format!("{path}/places/{}", laravel::str::uuid()),
        marker(70, "Extra"),
    )
    .await
    .assert_status(422);
    site.delete(&owner, &url).await.assert_status(204);
    site.delete(&owner, &url).await.assert_status(204);
    let id = stored_trip(&uuid).await?.id;
    site.delete(&owner, &path).await.assert_status(204);
    assert_eq!(
        db::query!("SELECT count(*) FROM trip_places WHERE trip_id={id}")
            .select_one_as::<i64>()
            .await?,
        Some(0)
    );
    let uuid = site.ended_walk(&stranger, POINTS).await;
    let url = format!("/trips/{uuid}/places/{}", laravel::str::uuid());
    site.put(&stranger, &url, marker(1, "Gate")).await.assert_ok();
    let id = stored_trip(&uuid).await?.id;
    stranger.user.clone().erase().await?;
    assert_eq!(
        db::query!("SELECT count(*) FROM trip_places WHERE trip_id={id}")
            .select_one_as::<i64>()
            .await?,
        Some(0)
    );
    Ok(())
}

/// The editor's revision covers the story as well as the precise point order. A geometry undo keeps the story.
#[laravel::test]
async fn correction_details_and_places_follow_the_same_revision_as_the_line(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let world = World::build(&site).await?;
        let owner = &world.owner;
        let path = format!("/trips/{}", world.a);
        let url = format!("{path}/corrections");
        let edit = format!("{url}?editor=1");
        let before = site.get(owner, &edit).await.json();
        assert!(before.get("description").is_none() && before.get("places").is_none());
        let place = |i, name| {
            let mut value = marker(i, name);
            value["uuid"] = json!(laravel::str::uuid());
            value
        };
        let mut gate = place(0, "Gate");
        gate["show_near_ends"] = json!(true);
        let mut bench = place(100, "PrivateBench");
        bench["only_for_me"] = json!(true);
        let spring = place(90, "Spring");
        let details = json!({
            "revision":before["revision"], "action":"details", "name":"  Lake  ", "description":"  Peace & quiet  ",
            "places":[bench,spring,gate,place(199,"HiddenEnd")]
        });
        site.post(&world.f1, &url, details.clone()).await.assert_status(404);
        let result = site.post(owner, &url, details.clone()).await;
        result.assert_ok();
        assert_eq!(result.json()["undo"], false);
        site.post(owner, &url, details).await.assert_status(412);
        let saved = site.get(owner, &edit).await.json();
        assert_eq!(saved["revision"], result.json()["revision"]);
        assert_eq!(saved["track"], before["track"]);
        assert_eq!(saved["trip"]["name"], "Lake");
        assert_eq!(saved["description"], "Peace & quiet");
        let full = site.get(owner, &path).await.json();
        assert_eq!(saved["places"], full["places"]);
        assert_eq!(saved["places"][1]["name"], "Spring");
        assert_eq!(saved["places"][2]["only_for_me"], true);
        let shared = site.get(&world.f1, &path).await.json();
        assert_eq!(shared["places"].as_array().unwrap().len(), 2);
        assert_eq!(shared["places"][0]["name"], "Gate");
        assert_eq!(shared["places"][1]["name"], "Spring");
        let file = site.get(owner, &format!("{path}/gpx")).await;
        let exported = parse_gpx(file.text().as_bytes()).unwrap();
        assert_eq!(exported.name.as_deref(), Some("Lake"));
        assert_eq!(exported.description.as_deref(), Some("Peace & quiet"));
        let waypoints = exported.waypoints;
        assert_eq!(waypoints.len(), 4);
        assert_eq!(waypoints[1].sym.as_deref(), Some("water"));
        assert_eq!(waypoints[1].desc.as_deref(), Some("Try the spring"));
        let shared_file = site.get(&world.f1, &format!("{path}/gpx")).await;
        assert_eq!(parse_gpx(shared_file.text().as_bytes()).unwrap().waypoints.len(), 2);
        assert!(!shared_file.text().contains("PrivateBench") && !shared_file.text().contains("HiddenEnd"));

        // Marker values returned by the editor may contain stale distances. A moved exception resets,
        // and removing a stretch makes a place on that stretch private even if the client sends it back.
        gate["lat"] = json!(lat_of(1));
        gate.as_object_mut().unwrap().remove("show_near_ends");
        bench.as_object_mut().unwrap().remove("only_for_me");
        let mut change = json!({
            "revision":saved["revision"],"action":"selection","ranges":"80-95","description":"",
            "places":[gate,bench,saved["places"][1],place(150,"New")]
        });
        let cut = site.post(owner, &url, change.clone()).await;
        cut.assert_ok();
        assert_eq!(cut.json()["undo"], true);
        let after = site.get(owner, &edit).await.json();
        assert_eq!(after["track"]["count"], POINTS - 16);
        assert!(after.get("description").is_none());
        assert_eq!(after["trip"]["name"], "Lake");
        assert_eq!(after["places"][0]["show_near_ends"], false);
        assert_eq!(after["places"][1]["only_for_me"], true);
        assert_eq!(after["places"][2]["only_for_me"], true);
        let visible = site.get(&world.f1, &path).await.json();
        assert_eq!(visible["places"].as_array().unwrap().len(), 1);
        assert_eq!(visible["places"][0]["name"], "New");
        change["revision"] = after["revision"].clone();
        let clear = site
            .post(
                owner,
                &url,
                json!({"action":"details","revision":after["revision"],"places":[]}),
            )
            .await;
        clear.assert_ok();
        assert_eq!(clear.json()["undo"], true);
        site.post(owner, &url, change).await.assert_status(412);
        site.post(
            owner,
            &url,
            json!({"action":"undo","revision":clear.json()["revision"]}),
        )
        .await
        .assert_ok();
        let undone = site.get(owner, &edit).await.json();
        assert!(undone.get("places").is_none() && undone.get("description").is_none());
        assert_eq!(undone["track"], before["track"]);
        assert_eq!(undone["trip"]["name"], "Lake");
    }
    Ok(())
}

#[laravel::test]
async fn correction_details_reject_invalid_batches_and_never_write_during_preview(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("mari").await?;
    let uuid = site.ended_walk(&owner, POINTS).await;
    let url = format!("/trips/{uuid}/corrections");
    let edit = format!("{url}?editor=1");
    let initial = site.get(&owner, &edit).await.json();
    let mut place = marker(5, "Name");
    place["uuid"] = json!(laravel::str::uuid());
    let mut batch = Vec::new();
    for i in 0..51 {
        let mut row = marker(i, "Spring");
        row["uuid"] = json!(laravel::str::uuid());
        batch.push(row);
    }
    for mut bad in [
        json!({}),
        json!({"name":"  "}),
        json!({"name":"a".repeat(121)}),
        json!({"description":"ø".repeat(4001)}),
        json!({"places":null}),
        json!({"places":[marker(1,"Missing key")]}),
        json!({"places":[place,place]}),
        json!({"places":batch}),
        json!({"name":"Changed","preview":true}),
        json!({"name":"Changed","first":2}),
        json!({"name":"Changed","ranges":"1-4"}),
        json!({"action":"selection","ranges":"1-4","preview":true,"description":"Changed"}),
        json!({"action":"selection","ranges":"0-299","name":"Changed","places":[place]}),
        json!({"action":"undo","name":"Changed"}),
        json!({"action":"spikes","places":[]}),
    ] {
        if bad.get("action").is_none() {
            bad["action"] = json!("details");
        }
        bad["revision"] = initial["revision"].clone();
        site.post(&owner, &url, bad).await.assert_status(422);
    }
    for (key, bad) in [
        ("uuid", json!("not-a-uuid")),
        ("kind", json!("unknown")),
        ("name", json!("a\nb")),
        ("note", json!("a".repeat(501))),
        ("lon", json!(181)),
        ("lat", json!(-91)),
    ] {
        let mut bad_place = place.clone();
        bad_place[key] = bad;
        site.post(
            &owner,
            &url,
            json!({"revision":initial["revision"],"action":"selection","ranges":"0-1",
            "name":"Changed","places":[batch[0],bad_place]}),
        )
        .await
        .assert_status(422);
    }
    assert_eq!(site.get(&owner, &edit).await.json(), initial);
    batch.pop();
    site.post(
        &owner,
        &url,
        json!({"revision":initial["revision"],"action":"details","places":batch}),
    )
    .await
    .assert_ok();
    assert_eq!(
        site.get(&owner, &edit).await.json()["places"].as_array().unwrap().len(),
        50
    );
    Ok(())
}

/// A reader never sees undo history. Replaying a confirmed preview against a changed walk cannot cut it twice.
#[laravel::test]
async fn corrections_restore_sensors_and_shares_and_refuse_a_stale_preview(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let world = World::build(&site).await?;
        let owner = &world.owner;
        let path = format!("/trips/{}", world.a);
        let url = format!("{path}/corrections");
        let before = site.get(owner, &url).await;
        before.assert_ok();
        let body = before.json();
        let mut change = json!({"action":"remove","first":80,"last":100,"preview":true,"revision":body["revision"]});
        for reader in READERS {
            if matches!(seen(reader, Which::A), Seen::Whole) {
                continue;
            }
            let other = person(&world, reader);
            site.get(other, &url).await.assert_status(404);
            site.get(other, &format!("{url}?original=1")).await.assert_status(404);
            site.get(other, &format!("{url}?editor=1")).await.assert_status(404);
            site.post(other, &url, change.clone()).await.assert_status(404);
        }
        let fields = format!("{path}?fields=seq,speed,steps");
        let measured = site.get(owner, &fields).await.json();
        let preview = site.post(owner, &url, change.clone()).await;
        preview.assert_ok();
        assert_eq!(preview.json()["preview"]["count"], POINTS - 21);
        assert_eq!(preview.json()["preview"]["spans"], json!([[80, 100, true]]));
        assert_eq!(site.get(owner, &url).await.json(), body);
        change["preview"] = json!(false);
        let answer = site.post(owner, &url, change.clone()).await;
        answer.assert_ok();
        let saved = answer.json();
        assert_eq!(
            saved["trip"]["totals"]["distance_m"],
            preview.json()["preview"]["distance_m"]
        );
        site.post(owner, &url, change).await.assert_status(412);
        let cut = site.get(owner, &url).await.json();
        assert_eq!(cut["track"]["starts"], json!([80]));
        assert_eq!(
            site.get(owner, &format!("{url}?original=1")).await.json()["track"],
            body["track"]
        );
        let shared = site.get(&world.f1, &path).await.json();
        assert!(!shared["track"]["t"].as_array().unwrap().contains(&json!(t_of(90))));
        let small = site
            .post(
                owner,
                &url,
                json!({"action":"remove","first":75,"last":76,"revision":saved["revision"]}),
            )
            .await;
        small.assert_ok();
        assert_eq!(site.get(owner, &url).await.json()["track"]["starts"], json!([78]));
        let back = site
            .post(
                owner,
                &url,
                json!({"action":"undo","revision":small.json()["revision"]}),
            )
            .await;
        back.assert_ok();
        assert_eq!(site.get(owner, &url).await.json()["track"], cut["track"]);
        site.post(owner, &url, json!({"action":"undo","revision":back.json()["revision"]}))
            .await
            .assert_ok();
        assert_eq!(site.get(owner, &fields).await.json()["track"], measured["track"]);
        assert!(
            site.get(&world.f1, &path).await.json()["track"]["t"]
                .as_array()
                .unwrap()
                .contains(&json!(t_of(90)))
        );
    }
    Ok(())
}

/// A map box can include several separate visits. Keep the intervening points and undo the whole selection together.
#[laravel::test]
async fn correction_selection_previews_and_restores_several_stretches_at_once(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let world = World::build(&site).await?;
        let owner = &world.owner;
        let path = format!("/trips/{}", world.a);
        let url = format!("{path}/corrections");
        let fields = format!("{path}?fields=seq,speed,steps");
        let measured = site.get(owner, &fields).await.json();
        let full = site.get(owner, &url).await;
        let before = full.json();
        let editor = site.get(owner, &format!("{url}?editor=1")).await;
        editor.assert_ok();
        // The same 200 fixes take 8,420 bytes instead of 9,130 on both mounts.
        assert!(editor.text().len() < full.text().len());
        let compact = editor.json();
        let mut expected = before.clone();
        assert!(expected.as_object_mut().unwrap().remove("spikes").is_some());
        assert!(expected["track"].as_object_mut().unwrap().remove("seq").is_some());
        assert_eq!(compact, expected, "the editor needs the same order and revision");
        let mut selection = json!({
            "action":"selection", "revision":compact["revision"], "preview":true,
            "ranges":format!("0-3,42-42,80-100,{}-{}", POINTS - 2, POINTS - 1)
        });
        site.post(&world.f1, &url, selection.clone()).await.assert_status(404);
        let preview = site.post(owner, &url, selection.clone()).await;
        preview.assert_ok();
        let plan = &preview.json()["preview"];
        assert_eq!(plan["count"], POINTS - 28);
        assert_eq!(
            plan["spans"],
            json!([
                [0, 3, false],
                [42, 42, false],
                [80, 100, true],
                [POINTS - 2, POINTS - 1, false]
            ])
        );
        assert_eq!(site.get(owner, &url).await.json(), before);
        selection["preview"] = json!(false);
        let save = site.post(owner, &url, selection.clone()).await;
        save.assert_ok();
        let saved = save.json();
        assert_eq!(saved["trip"]["totals"]["distance_m"], plan["distance_m"]);
        assert_eq!(saved["trip"]["next_seq"], POINTS);
        assert_eq!(saved["trip"]["ended_at_ms"], before["trip"]["ended_at_ms"]);
        site.post(owner, &url, selection).await.assert_status(412);
        let edited = site.get(owner, &url).await.json();
        assert_eq!(edited["track"]["starts"], json!([75]));
        assert_eq!(edited["track"]["seq"][74], 79);
        assert_eq!(edited["track"]["seq"][75], 101);
        let original = site.get(owner, &format!("{url}?original=1")).await.json();
        assert_eq!(original["track"], before["track"]);
        assert!(original.get("spikes").is_none());
        assert_eq!(
            site.get(owner, &format!("{url}?editor=1&original=1")).await.json(),
            original
        );
        let shared = site.get(&world.f1, &path).await.json();
        let shared_times = shared["track"]["t"].as_array().unwrap();
        assert!(!shared_times.contains(&json!(t_of(42))));
        assert!(shared_times.contains(&json!(t_of(60))));
        assert!(!shared_times.contains(&json!(t_of(90))));
        let undo = site
            .post(owner, &url, json!({"action":"undo","revision":saved["revision"]}))
            .await;
        undo.assert_ok();
        assert_eq!(undo.json()["undo"], false);
        assert_eq!(site.get(owner, &fields).await.json()["track"], measured["track"]);
    }
    Ok(())
}

/// Only an exact server-detected spike may join distant neighbours. A pre-existing break survives every tool.
#[laravel::test]
async fn correction_selection_distinguishes_a_spike_from_a_manual_cut(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("mari").await?;
    let path = format!("/trips/{}", laravel::str::uuid());
    site.put(&owner, &path, json!({"started_at_ms":T0}))
        .await
        .assert_status(201);
    let mut points = walk(0, 50);
    // At 62 m between fixes, removing one point leaves a gap wider than the manual join limit.
    for (i, point) in points.iter_mut().enumerate() {
        point["lat"] = json!(lat_of(5 * i));
    }
    points[10]["lon"] = json!(10.03);
    points[31]["new_segment"] = json!(true);
    points[32]["lat"] = points[31]["lat"].clone();
    site.post(&owner, &format!("{path}/points"), json!({"points":points}))
        .await
        .assert_ok();
    site.patch(&owner, &path, json!({"ended_at_ms":T0+3_600_000}))
        .await
        .assert_ok();
    let url = format!("{path}/corrections");
    let before = site.get(&owner, &url).await.json();
    assert_eq!(before["spikes"][0]["first"], 10);
    for (ranges, spans) in [
        (
            "10-10,20-20,31-31",
            json!([[10, 10, false], [20, 20, true], [31, 31, true]]),
        ),
        ("20-20,22-22", json!([[20, 20, true], [22, 22, true]])),
        (
            "0-2,31-31,48-49",
            json!([[0, 2, false], [31, 31, true], [48, 49, false]]),
        ),
        ("10-11", json!([[10, 11, true]])),
    ] {
        let preview = site
            .post(
                &owner,
                &url,
                json!({
                    "action":"selection","ranges":ranges,"preview":true,"revision":before["revision"]
                }),
            )
            .await;
        preview.assert_ok();
        assert_eq!(preview.json()["preview"]["spans"], spans);
    }
    Ok(())
}

#[laravel::test]
async fn correction_selection_refuses_malformed_or_ambiguous_ranges_without_saving(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("mari").await?;
    let uuid = site.ended_walk(&owner, 240).await;
    let url = format!("/trips/{uuid}/corrections");
    let before = site.get(&owner, &url).await.json();
    let hundred = (0..100)
        .map(|i| format!("{0}-{0}", 2 * i))
        .collect::<Vec<_>>()
        .join(",");
    let mut choice = json!({"action":"selection","revision":before["revision"]});
    site.post(&owner, &url, choice.clone()).await.assert_status(422);
    for bad in [
        "",
        "1",
        "1-2,",
        "-1-0",
        "0-1,1-2",
        "2-3,0-0",
        "8-9,10-11",
        "1-3,1-3",
        "7-6",
        "0-238",
        "2-3,239-240",
        "1-9999999999999",
        &format!("{hundred},200-200"),
    ] {
        choice["ranges"] = json!(bad);
        site.post(&owner, &url, choice.clone()).await.assert_status(422);
    }
    choice["ranges"] = json!(hundred);
    choice["preview"] = json!(true);
    let answer = site.post(&owner, &url, choice).await;
    answer.assert_ok();
    assert_eq!(answer.json()["preview"]["count"], 140);
    assert_eq!(site.get(&owner, &url).await.json(), before);
    Ok(())
}

#[laravel::test]
async fn correction_undo_never_recovers_a_privacy_deletion_or_a_late_upload(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("mari").await?;
    let uuid = site.ended_walk(&owner, 30).await;
    let path = format!("/trips/{uuid}");
    let url = format!("{path}/corrections");
    let before = site.get(&owner, &url).await.json();
    for (action, first, last) in [
        ("remove", 0, 28),
        ("trim", 5, 5),
        ("trim", 0, 29),
        ("spikes", 0, 0),
        ("remove", 29, 30),
    ] {
        site.post(
            &owner,
            &url,
            json!({"action":action,"first":first,"last":last,"revision":before["revision"]}),
        )
        .await
        .assert_status(422);
    }
    site.post(
        &owner,
        &url,
        json!({"action":"trim","first":4,"last":23,"revision":before["revision"]}),
    )
    .await
    .assert_ok();
    let later = site
        .post(&owner, &format!("{path}/points"), json!({"points":walk(24,9)}))
        .await;
    later.assert_ok();
    assert_eq!(later.json()["accepted"], 0);
    site.delete(&owner, &format!("{path}/points?ranges=1-2,26-26"))
        .await
        .assert_ok();
    let revised = site.get(&owner, &url).await.json();
    assert_eq!(revised["track"]["count"], 20);
    let full = site.get(&owner, &format!("{url}?original=1")).await.json();
    assert_eq!(full["track"]["count"], 27);
    let back = site
        .post(&owner, &url, json!({"action":"undo","revision":revised["revision"]}))
        .await;
    back.assert_ok();
    let restored = site.get(&owner, &url).await.json();
    assert_eq!(restored["track"]["seq"], full["track"]["seq"]);
    assert_eq!(restored["track"]["count"], 27);
    assert_eq!(restored["undo"], false);
    assert_eq!(restored["trip"]["next_seq"], 33);
    Ok(())
}

/// Moves use the inspected order, leave every measurement intact and refold the cut shared with a friend.
#[laravel::test]
async fn correction_moves_preview_save_and_undo_both_alone_and_with_cuts(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let world = World::build(&site).await?;
        let owner = &world.owner;
        let path = format!("/trips/{}", world.a);
        let url = format!("{path}/corrections");
        let original = format!("{url}?original=1");
        let fields = format!("{path}?fields=seq,speed,steps");
        let before = site.get(owner, &url).await.json();
        let measured = site.get(owner, &fields).await.json();
        let shared = site.get(&world.f1, &path).await.json();
        let mut change = json!({
            "action":"selection", "preview":true, "revision":before["revision"],
            "moves":[{"index":90,"lat":lat_of(90),"lon":10.003},{"index":1,"lat":lat_of(1),"lon":10.0001}]
        });
        site.post(&world.f1, &url, change.clone()).await.assert_status(404);
        site.get(&world.f1, &format!("{url}?cleanup=1"))
            .await
            .assert_status(404);
        let preview = site.post(owner, &url, change.clone()).await;
        preview.assert_ok();
        let plan = &preview.json()["preview"];
        assert_eq!(plan["count"], POINTS);
        assert_eq!(plan["spans"], json!([]));
        assert_ne!(plan["distance_m"], before["trip"]["totals"]["distance_m"]);
        assert_eq!(site.get(owner, &url).await.json(), before);
        change["preview"] = json!(false);
        let save = site.post(owner, &url, change.clone()).await;
        save.assert_ok();
        let saved = save.json();
        assert_eq!(saved["undo"], true);
        assert_eq!(saved["trip"]["totals"]["distance_m"], plan["distance_m"]);
        site.post(owner, &url, change).await.assert_status(412);
        let mut expected = measured["track"].clone();
        expected["lon"][90] = json!(10.003);
        expected["lon"][1] = json!(10.0001);
        assert_eq!(site.get(owner, &fields).await.json()["track"], expected);
        assert_eq!(site.get(owner, &original).await.json()["track"], before["track"]);
        let cut = site.get(&world.f1, &path).await.json();
        assert_ne!(
            cut["trip"]["totals"]["distance_m"],
            shared["trip"]["totals"]["distance_m"]
        );
        let visible = cut["track"]["lon"].as_array().unwrap();
        assert!(visible.contains(&json!(10.003)));
        assert!(!visible.contains(&json!(10.0001)));
        assert_cuts_are_fresh(&world.a, &[200], "moved").await?;

        // A moved neighbour more than 100 m away breaks the new join. An earlier removal shifts the visible index.
        let mut mixed = json!({
            "action":"selection", "preview":true, "revision":saved["revision"], "ranges":"0-1,89-89",
            "moves":[{"index":90,"lat":lat_of(90),"lon":10.005}]
        });
        let preview = site.post(owner, &url, mixed.clone()).await;
        preview.assert_ok();
        assert_eq!(
            preview.json()["preview"]["spans"],
            json!([[0, 1, false], [89, 89, true]])
        );
        mixed["preview"] = json!(false);
        mixed["name"] = json!("Changed");
        let saved = site.post(owner, &url, mixed).await;
        saved.assert_ok();
        assert_eq!(
            saved.json()["trip"]["totals"]["distance_m"],
            preview.json()["preview"]["distance_m"]
        );
        let edited = site.get(owner, &url).await.json();
        assert_eq!(edited["track"]["seq"][87], 90);
        assert_eq!(edited["track"]["lon"][87], 10.005);
        assert_eq!(edited["track"]["starts"], json!([87]));
        assert_cuts_are_fresh(&world.a, &[200], "moved and cut").await?;
        assert_eq!(site.get(owner, &original).await.json()["track"], before["track"]);
        let undo = site
            .post(owner, &url, json!({"action":"undo","revision":edited["revision"]}))
            .await;
        undo.assert_ok();
        assert_eq!(undo.json()["trip"]["name"], "Changed");
        assert_eq!(site.get(owner, &fields).await.json()["track"], expected);
        let undo = site
            .post(owner, &url, json!({"action":"undo","revision":undo.json()["revision"]}))
            .await;
        undo.assert_ok();
        assert_eq!(undo.json()["undo"], false);
        assert_eq!(site.get(owner, &fields).await.json()["track"], measured["track"]);
        assert_eq!(site.get(&world.f1, &path).await.json()["track"], shared["track"]);
    }
    Ok(())
}

/// A fix can move several times before removal. Cleanup sees every position and erases all versions by seq.
#[laravel::test]
async fn correction_moves_include_history_in_privacy_cleanup_and_never_restore_an_erased_fix(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("mari").await?;
    let uuid = site.ended_walk(&owner, 30).await;
    let path = format!("/trips/{uuid}");
    let url = format!("{path}/corrections");
    let cleanup = format!("{url}?cleanup=1");
    let before = site.get(&owner, &url).await.json();
    let mut revision = before["revision"].clone();
    for mut edit in [
        json!({"moves":[{"index":8,"lat":60.03,"lon":10.1}],"ranges":"0-1"}),
        json!({"moves":[{"index":6,"lat":60.04,"lon":10.2}]}),
        json!({"ranges":"6-6"}),
    ] {
        edit["action"] = json!("selection");
        edit["revision"] = revision;
        let save = site.post(&owner, &url, edit).await;
        save.assert_ok();
        revision = save.json()["revision"].clone();
    }
    assert_eq!(
        site.get(&owner, &format!("{url}?original=1")).await.json()["track"],
        before["track"]
    );
    let all = site.get(&owner, &cleanup).await.json();
    let line = &all["track"];
    assert_eq!(line.as_object().unwrap().len(), 3);
    assert_eq!(line["seq"].as_array().unwrap().len(), 32);
    assert_eq!(&line["seq"].as_array().unwrap()[8..11], &[8, 8, 8]);
    for lon in [10.0, 10.1, 10.2] {
        assert!(line["lon"].as_array().unwrap()[8..11].contains(&json!(lon)));
    }
    let removed = site.delete(&owner, &format!("{path}/points?ranges=8-8")).await;
    removed.assert_ok();
    assert_eq!(removed.json()["deleted"], 1);
    let after = site.get(&owner, &cleanup).await.json();
    assert_eq!(after["track"]["seq"].as_array().unwrap().len(), 29);
    assert!(!after["track"]["seq"].as_array().unwrap().contains(&json!(8)));
    let revised = site.get(&owner, &url).await.json();
    let undo = site
        .post(&owner, &url, json!({"action":"undo","revision":revised["revision"]}))
        .await;
    undo.assert_ok();
    assert_eq!(undo.json()["undo"], false);
    let restored = site.get(&owner, &url).await.json();
    assert_eq!(restored["track"]["count"], 29);
    assert_eq!(restored["track"]["seq"][8], 9);
    assert_eq!(restored["track"]["starts"], json!([8]));
    assert_eq!(
        site.get(&owner, &format!("{url}?original=1")).await.json()["track"],
        restored["track"]
    );
    Ok(())
}

/// Invalid, empty or ambiguous moves cannot save even an otherwise valid edit.
#[laravel::test]
async fn correction_moves_respect_the_revision_and_reject_invalid_batches(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("mari").await?;
    let uuid = site.ended_walk(&owner, 120).await;
    let url = format!("/trips/{uuid}/corrections");
    let before = site.get(&owner, &url).await.json();
    let good = json!({"index":2,"lat":60.01,"lon":10.02});
    let many = (0..101)
        .map(|i| json!({"index":i,"lat":60.01,"lon":10.02}))
        .collect::<Vec<_>>();
    for mut change in [
        json!({"moves":[]}),
        json!({"moves":[good,good]}),
        json!({"moves":[{"index":120,"lat":60.01,"lon":10.02}]}),
        json!({"moves":[{"index":-1,"lat":60.01,"lon":10.02}]}),
        json!({"moves":[{"index":1,"lat":60.01,"lon":-181}]}),
        json!({"moves":[good,{"index":1,"lat":91.0,"lon":10.02}],"ranges":"3-5"}),
        json!({"moves":[{"index":1,"lat":60.01}]}),
        json!({"moves":[{"index":0,"lat":lat_of(0),"lon":10.0}]}),
        json!({"moves":many}),
        json!({"moves":[good],"ranges":"1-2","name":"No"}),
        json!({"moves":[good],"ranges":"0-0,1-1"}),
        json!({"moves":[good],"action":"details","name":"No"}),
        json!({"moves":[good],"action":"remove","first":5,"last":6}),
    ] {
        if change.get("action").is_none() {
            change["action"] = json!("selection");
        }
        change["revision"] = before["revision"].clone();
        site.post(&owner, &url, change).await.assert_status(422);
    }
    site.post(
        &owner,
        &url,
        json!({"revision":before["revision"],"action":"selection","moves":many[..100],"preview":true}),
    )
    .await
    .assert_ok();
    assert_eq!(site.get(&owner, &url).await.json(), before);
    Ok(())
}

/// Cleanup sends only coordinates and sequence numbers. Other trips' histories stay outside both index probes.
#[laravel::test]
async fn correction_moves_keep_cleanup_small_and_history_lookups_indexed(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("mari").await?;
    let uuid = site.ended_walk(&owner, POINTS).await;
    let id = stored_trip(&uuid).await?.id;
    let other = stored_trip(&site.ended_walk(&owner, POINTS).await).await?.id;
    let url = format!("/trips/{uuid}/corrections");
    let revision = site.get(&owner, &url).await.json()["revision"].clone();
    let moves = (0..100)
        .map(|i| json!({"index":i,"lat":lat_of(i),"lon":10.001}))
        .collect::<Vec<_>>();
    site.post(
        &owner,
        &url,
        json!({"revision":revision,"action":"selection","moves":moves}),
    )
    .await
    .assert_ok();
    db::query!(
        "INSERT INTO trip_point_moves (trip_id,seq,step,lat,lon)
         SELECT {other},i%200,i,60,10 FROM generate_series(1,5000) AS i"
    )
    .statement()
    .await?;
    db::query!("ANALYZE trip_point_moves").statement().await?;
    let newest = db::query!(
        "EXPLAIN (ANALYZE,COSTS OFF) SELECT step FROM trip_point_moves WHERE trip_id={id} ORDER BY step DESC LIMIT 1"
    )
    .select_as::<String>()
    .await?
    .join("\n");
    let zone = db::query!(
        "EXPLAIN (ANALYZE,COSTS OFF) SELECT seq,lat,lon FROM trip_point_moves WHERE trip_id={id} AND seq BETWEEN 14 AND 17"
    ).select_as::<String>().await?.join("\n");
    let cleanup = site.get(&owner, &format!("{url}?cleanup=1")).await;
    let original = site.get(&owner, &format!("{url}?original=1")).await;
    cleanup.assert_ok();
    original.assert_ok();
    assert_eq!(cleanup.json()["track"]["seq"].as_array().unwrap().len(), 300);
    // 5,636 bytes for all 300 positions, versus 9,137 for just the 200 original fixes with measurements.
    assert!(cleanup.text().len() <= 5_665);
    assert!(cleanup.text().len() < original.text().len());
    assert!(newest.contains("trip_point_moves_trip_id_step_index"), "{newest}");
    assert!(zone.contains("trip_point_moves_pkey"), "{zone}");
    Ok(())
}

#[laravel::test]
async fn even_an_owner_or_friend_needs_the_link_password_to_open_a_protected_display(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let world = World::build(&site).await?;
    let (uuid, mut consent) = recorder(&site, &world.owner).await;
    consent["public_mask"] = json!(3);
    consent["confirmation"] = json!(laravel::str::uuid());
    consent["password"] = json!(laravel::str::random(16));
    let path = format!("/trips/{uuid}/live/public/protected");
    for mount in MOUNTS {
        Site::on(&app, mount)
            .send(None, Method::Put, &path, Some(consent.clone()))
            .await
            .assert_status(401);
    }
    site.put(&world.f1, &path, consent.clone()).await.assert_status(404);
    let grant = site.put(&world.owner, &path, consent).await;
    grant.assert_ok();
    let state = grant.json();
    let code = state["public_short_code"].as_str().unwrap();
    for who in READERS {
        let reader = person(&world, who);
        app.get("/api/public-walk")
            .acting_as(&reader.user)
            .token(code)
            .await
            .assert_status(401);
        site.get(reader, &format!("/live/{uuid}")).await.assert_status(404);
    }
    Ok(())
}
