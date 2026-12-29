//! Staging the national trail publication (`support::route_catalogue::stage`, `routes:sync --stage-candidate`,
//! docs/route-catalogue.md "Staged generations"): what a generation holds, what coexists, which public
//! identities carry over and which wait for a person. Nothing here publishes: there is no such step.
//!
//! Every publication is made up: no trail, maintainer or coordinate is Kartverket's.

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io::{Cursor, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};

use app::models::{RouteGeneration, RouteIdentityQuestion, RouteImportAttempt};
use app::support::route_catalogue::archive::MEMBER;
use app::support::route_catalogue::download::{ARCHIVE_URL, FEED_URL};
use app::support::route_catalogue::key;
use app::support::route_catalogue::stage::{PARSER_VERSION, Staged, stage};
use app::support::route_catalogue::{Failure, Limits, PART_POINTS, Reason, SOURCE, Source, feature_key, projection};
use laravel::db;
use laravel::http::client;
use laravel::testing::prelude::*;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

// ---------------------------------------------------------------------------------------------
// Made-up publications
// ---------------------------------------------------------------------------------------------

const CRS: &str = "urn:ogc:def:crs:EPSG::25833";

/// One `…Info` entry: a route a segment is part of.
#[derive(Clone)]
struct Entry {
    number: &'static str,
    maintainer: &'static str,
    name: &'static str,
    grade: &'static str,
}

fn route(number: &'static str, maintainer: &'static str) -> Entry {
    Entry {
        number,
        maintainer,
        name: "Testløypa",
        grade: "G",
    }
}

#[derive(Clone)]
struct Trail {
    namespace: &'static str,
    id: String,
    version: &'static str,
    positions: String,
    surface: &'static str,
    entries: Vec<Entry>,
}

/// A segment on its own ground: `at` moves it, so that no two lie on the same line.
fn trail(at: u32, entries: &[Entry]) -> Trail {
    let east = 262_000 + at * 100;

    Trail {
        namespace: "urn:test:trails",
        id: format!("s{at}"),
        version: "v1",
        positions: format!("{east} 6650000 {} 6650010.25 {} 6650020", east + 25, east + 50),
        surface: "2",
        entries: entries.to_vec(),
    }
}

fn identification(namespace: &str, id: &str, version: &str) -> String {
    format!(
        "<app:identifikasjon><app:Identifikasjon><app:lokalId>{id}</app:lokalId>\
         <app:navnerom>{namespace}</app:navnerom><app:versjonId>{version}</app:versjonId>\
         </app:Identifikasjon></app:identifikasjon>"
    )
}

impl Trail {
    fn xml(&self) -> String {
        let entries: String = self
            .entries
            .iter()
            .map(|entry| {
                format!(
                    "<app:fotruteInfo><app:FotruteInfo><app:rutenavn>{}</app:rutenavn>\
                     <app:rutenummer>{}</app:rutenummer>\
                     <app:vedlikeholdsansvarlig>{}</app:vedlikeholdsansvarlig>\
                     <app:gradering>{}</app:gradering></app:FotruteInfo></app:fotruteInfo>",
                    entry.name, entry.number, entry.maintainer, entry.grade
                )
            })
            .collect();

        format!(
            "<gml:featureMember><app:Fotrute gml:id=\"f\">{}<app:senterlinje>\
             <gml:LineString gml:id=\"l\" srsName=\"{CRS}\" srsDimension=\"2\"><gml:posList>{}</gml:posList>\
             </gml:LineString></app:senterlinje><app:underlagstype>{}</app:underlagstype>\
             <app:belysning>false</app:belysning>{entries}</app:Fotrute></gml:featureMember>\n",
            identification(self.namespace, &self.id, self.version),
            self.positions,
            self.surface,
        )
    }
}

fn point(id: &str, facility: &str) -> String {
    format!(
        "<gml:featureMember><app:RuteInfoPunkt gml:id=\"p\">{}<app:posisjon>\
         <gml:Point gml:id=\"p\" srsName=\"{CRS}\" srsDimension=\"2\"><gml:pos>262005.5 6650005.25</gml:pos>\
         </gml:Point></app:posisjon><app:tilrettelegging>{facility}</app:tilrettelegging></app:RuteInfoPunkt>\
         </gml:featureMember>\n",
        identification("urn:test:trails", id, "v1")
    )
}

fn collection(members: &str) -> String {
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
         <gml:FeatureCollection \
         xmlns:app=\"http://skjema.geonorge.no/SOSI/produktspesifikasjon/TurOgFriluftsruter/20171210\" \
         xmlns:gml=\"http://www.opengis.net/gml/3.2\" gml:id=\"c\">\n\
         <gml:boundedBy><gml:Envelope srsName=\"{CRS}\" srsDimension=\"2\">\
         <gml:lowerCorner>-80000 6440000</gml:lowerCorner><gml:upperCorner>1100000 7900000</gml:upperCorner>\
         </gml:Envelope></gml:boundedBy>\n{members}</gml:FeatureCollection>\n"
    )
}

fn zipped(gml: &str) -> Vec<u8> {
    let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
    writer
        .start_file(
            MEMBER,
            SimpleFileOptions::default().compression_method(CompressionMethod::Deflated),
        )
        .expect("a member starts");
    writer.write_all(gml.as_bytes()).expect("a member is written");

    writer.finish().expect("the archive closes").into_inner()
}

fn publication(trails: &[Trail]) -> String {
    collection(&trails.iter().map(Trail::xml).collect::<String>())
}

/// An archive on disk that is removed with the test.
struct Archive(PathBuf);

impl Archive {
    fn new(gml: &str) -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let path = std::env::temp_dir().join(format!(
            "route-publication-{}-{}.zip",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::write(&path, zipped(gml)).expect("a scratch archive");

        Self(path)
    }

    fn path(&self) -> &str {
        self.0.to_str().expect("a UTF-8 path")
    }
}

impl Drop for Archive {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

/// Stages against that generation, or against nothing.
async fn stage_gml(gml: &str, baseline: Option<i64>) -> Result<Staged, Failure> {
    let archive = Archive::new(gml);

    stage(
        Source::File(archive.0.clone()),
        &std::env::temp_dir(),
        Limits::default(),
        baseline,
    )
    .await
}

/// Stages against the newest generation, as if that had been published; the first against nothing.
async fn staged(trails: &[Trail]) -> Staged {
    let newest = RouteGeneration::latest().await.expect("a query");

    stage_gml(
        &publication(trails),
        newest.map(|generation| generation.id.cast_signed()),
    )
    .await
    .expect("a candidate")
}

async fn staged_on(trails: &[Trail], baseline: &Staged) -> Staged {
    stage_gml(&publication(trails), Some(baseline.generation_id))
        .await
        .expect("a candidate")
}

/// Waiting questions by kind.
fn kinds(entries: &[(&str, i64)]) -> BTreeMap<String, i64> {
    entries
        .iter()
        .map(|(kind, count)| ((*kind).to_owned(), *count))
        .collect()
}

fn changes(entries: &[(&str, &str, i64)]) -> BTreeMap<(String, String), i64> {
    entries
        .iter()
        .map(|(subject, kind, count)| (((*subject).to_owned(), (*kind).to_owned()), *count))
        .collect()
}

/// The public id of a route of a generation, by its maintainer as written.
async fn public_id(staged: &Staged, maintainer: &str, number: &str) -> Option<String> {
    let generation = staged.generation_id;
    let maintainer = key::keeper(maintainer, number).into_owned();

    db::query!(
        "SELECT i.public_id::text FROM route_groups g JOIN route_identities i ON i.id = g.identity_id
          WHERE g.generation_id = {generation} AND g.maintainer_key = {maintainer} AND g.number_key = {number}"
    )
    .scalar::<String>()
    .await
    .expect("a query")
}

async fn id_of(staged: &Staged, number: &str) -> String {
    public_id(staged, "Turlaget", number).await.expect("the route is there")
}

/// The public ids a generation has tombstones for.
async fn tombstones(staged: &Staged) -> HashSet<String> {
    let generation = staged.generation_id;

    db::query!(
        "SELECT i.public_id::text FROM route_tombstones t JOIN route_identities i ON i.id = t.identity_id
          WHERE t.generation_id = {generation}"
    )
    .select_as::<String>()
    .await
    .expect("a query")
    .into_iter()
    .collect()
}

async fn rows(table: &str) -> i64 {
    let connection = db::default_connection().expect("a connection");
    assert!(table.bytes().all(|byte| byte.is_ascii_lowercase() || byte == b'_'));

    connection
        .query(db::AssertSqlSafe(format!("SELECT count(*) FROM {table}")))
        .scalar::<i64>()
        .await
        .expect("a count")
        .expect("a row")
}

// ---------------------------------------------------------------------------------------------
// What a generation holds
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn a_publication_is_staged_as_one_complete_generation(_app: Application) -> laravel::Result<()> {
    let gml = collection(&[trail(0, &[route("1", "Turlaget")]).xml(), point("p1", "22")].concat());

    let staged = stage_gml(&gml, None).await.expect("a candidate");

    assert_eq!(staged.baseline_id, None);
    assert_eq!(staged.changes, BTreeMap::new(), "there is nothing to differ from");
    assert_eq!(staged.questions, BTreeMap::new());

    let generation = RouteGeneration::latest().await?.expect("a generation");
    assert_eq!(generation.id.cast_signed(), staged.generation_id);
    assert_eq!(generation.source, SOURCE);
    assert_eq!(generation.sha256, staged.report.provenance.sha256);
    assert_eq!(generation.parser_version, PARSER_VERSION);
    assert_eq!(generation.attribution, "© Kartverket");
    assert!(generation.licence_url.contains("by/4.0"));
    assert_eq!(
        (
            generation.segment_count,
            generation.point_count,
            generation.route_count,
            generation.edge_count,
            generation.entry_count,
            generation.incomplete_entry_count,
            generation.rejected_count,
        ),
        (1, 1, 1, 1, 1, 0, 0)
    );

    let [summary] = &generation.routes().await?[..] else {
        panic!("one route");
    };
    assert_eq!((summary.family, summary.feature_count), (0, 1));
    assert_eq!(summary.public_id.to_string(), id_of(&staged, "1").await);
    assert_eq!(summary.content_hash.len(), 32);

    let attempt = RouteImportAttempt::find_or_fail(staged.attempt_id.cast_unsigned()).await?;
    assert_eq!(attempt.outcome, "staged");
    assert_eq!(attempt.generation_id, Some(generation.id));
    assert_eq!(attempt.origin.as_deref(), Some("file"));
    assert_eq!(attempt.sha256.as_deref(), Some(generation.sha256.as_str()));
    assert!(attempt.finished_at.is_some());
    assert_eq!(attempt.reason, None);

    // The line as published, to the centimetre, and the same line transformed once for searching.
    let key = feature_key("urn:test:trails", "s0").to_vec();
    let row = db::query!(
        "SELECT ST_AsText(f.line_source) AS source, ST_SRID(f.line_source) AS srid, f.surface, f.lit,
                f.local_id, f.version, ST_SRID(p.line) AS part_srid,
                ST_X(ST_StartPoint(p.line)) AS longitude, ST_Y(ST_StartPoint(p.line)) AS latitude
           FROM route_features f
           JOIN route_parts p ON p.generation_id = f.generation_id AND p.feature_id = f.id
          WHERE f.identity_hash = {key}"
    )
    .select_one()
    .await?
    .expect("the segment");
    assert_eq!(
        row.try_get::<String>("source")?,
        "LINESTRING(262000 6650000,262025 6650010.25,262050 6650020)"
    );
    assert_eq!(row.try_get::<i32>("srid")?, 25833);
    assert_eq!(row.try_get::<i32>("part_srid")?, 4326);
    assert_eq!(row.try_get::<String>("surface")?, "2");
    assert!(!row.try_get::<bool>("lit")?);
    assert_eq!(row.try_get::<String>("local_id")?, "s0");
    assert_eq!(row.try_get::<String>("version")?, "v1");
    let [longitude, latitude] = projection::to_longitude_latitude([262_000.0, 6_650_000.0]);
    assert!((row.try_get::<f64>("longitude")? - longitude).abs() < 1e-7);
    assert!((row.try_get::<f64>("latitude")? - latitude).abs() < 1e-7);

    let point = db::query!(
        "SELECT ST_AsText(position_source) AS source, ST_SRID(position) AS srid, facility FROM route_points"
    )
    .select_one()
    .await?
    .expect("the point");
    assert_eq!(point.try_get::<String>("source")?, "POINT(262005.5 6650005.25)");
    assert_eq!(point.try_get::<i32>("srid")?, 4326);
    assert_eq!(point.try_get::<String>("facility")?, "22");

    Ok(())
}

#[laravel::test]
async fn every_entry_is_kept_and_a_route_holds_a_segment_once(_app: Application) -> laravel::Result<()> {
    let repeated = route("1", "Turlaget");
    let other_grade = Entry {
        grade: "S",
        ..route("1", "Turlaget")
    };
    let staged = staged(&[trail(0, &[repeated.clone(), other_grade, repeated])]).await;

    let entries =
        db::query!("SELECT name || ' ' || grade || ' ' || group_id::text FROM route_memberships ORDER BY ordinal")
            .select_as::<String>()
            .await?;
    assert_eq!(entries, ["Testløypa G 1", "Testløypa G 1", "Testløypa S 1"]);
    assert_eq!(rows("route_edges").await, 1);
    assert_eq!(rows("route_groups").await, 1);
    let family = staged
        .report
        .tally
        .family(app::support::route_catalogue::gml::Family::Foot);
    assert_eq!((family.memberships, family.repeated_entries), (1, 2));

    Ok(())
}

#[laravel::test]
async fn routes_are_told_apart_by_trimmed_maintainer_and_number(_app: Application) -> laravel::Result<()> {
    let staged = staged(&[
        trail(0, &[route("1", "Turlaget")]),
        trail(1, &[route("1", "Kommunen")]),
        trail(2, &[route(" 1 ", " Turlaget ")]),
        trail(3, &[route("a", "Turlaget")]),
        trail(4, &[route("A", "Turlaget")]),
        // Incomplete keys are kept as entries and belong to nothing, not to each other.
        trail(5, &[route("", "Turlaget"), route("7", "  ")]),
        trail(6, &[route("", "Turlaget")]),
    ])
    .await;

    let routes = db::query!(
        "SELECT maintainer_key || '/' || number_key || ':' || feature_count FROM route_groups
          ORDER BY maintainer_key COLLATE \"C\", number_key COLLATE \"C\""
    )
    .select_as::<String>()
    .await?;
    // A real number is its organisation's, whatever the case; a made-up one is the maintainer's as written.
    assert_eq!(routes, ["Turlaget/A:1", "Turlaget/a:1", "kommunen/1:1", "turlaget/1:2"]);
    assert_eq!(rows("route_memberships").await, 8);
    assert_eq!(
        db::query!("SELECT count(*) FROM route_memberships WHERE group_id IS NULL")
            .scalar::<i64>()
            .await?,
        Some(3)
    );
    assert_ne!(
        public_id(&staged, "Turlaget", "1").await,
        public_id(&staged, "Kommunen", "1").await
    );
    let generation = RouteGeneration::latest().await?.expect("a generation");
    assert_eq!(generation.incomplete_entry_count, 3);
    // The published spelling stays in the entry.
    assert_eq!(
        db::query!("SELECT count(*) FROM route_memberships WHERE number = ' 1 ' AND maintainer = ' Turlaget '")
            .scalar::<i64>()
            .await?,
        Some(1)
    );

    Ok(())
}

#[laravel::test]
async fn a_feature_is_its_namespace_and_local_id(_app: Application) -> laravel::Result<()> {
    let first = trail(0, &[route("1", "Turlaget")]);
    let elsewhere = Trail {
        namespace: "urn:test:other",
        ..trail(1, &[route("1", "Turlaget")])
    };
    let same_local_id = Trail {
        id: first.id.clone(),
        ..elsewhere
    };

    staged(&[first, same_local_id]).await;

    assert_eq!(rows("route_features").await, 2);
    assert_eq!(rows("route_groups").await, 1);
    assert_eq!(rows("route_memberships").await, 2);

    Ok(())
}

#[laravel::test]
async fn an_identity_on_two_features_stages_nothing(app: Application) -> laravel::Result<()> {
    let first = trail(0, &[route("1", "Turlaget")]);
    let again = Trail {
        id: first.id.clone(),
        ..trail(2, &[route("2", "Turlaget")])
    };
    // Two segments either way round, two points, and a point under a segment's identity, either way round.
    let cases = [
        [first.xml(), again.xml()],
        [again.xml(), first.xml()],
        [point("p", "22"), point("p", "30")],
        [first.xml(), point("s0", "22")],
        [point("s0", "22"), first.xml()],
    ];

    for members in &cases {
        let failure = stage_gml(&collection(&members.concat()), None)
            .await
            .expect_err("refused");

        assert_eq!(failure.reason, Reason::DuplicateIdentity);
        assert_eq!(failure.to_string(), "duplicate_identity at feature 2");
    }
    assert_eq!(rows("route_generations").await, 0);
    assert_eq!(rows("route_features").await, 0);
    assert_eq!(
        attempts().await[0],
        ("failed".to_owned(), Some("duplicate_identity".to_owned()))
    );

    // The dry run still reads the whole file and counts them.
    let archive = Archive::new(&collection(&cases[0].concat()));
    app.command_args(["routes:sync", "--dry-run", "--file", archive.path()])
        .await
        .assert_successful()
        .assert_output_contains("duplicate_identity");

    Ok(())
}

#[laravel::test]
async fn distinct_segments_on_the_same_ground_are_kept_and_flagged(_app: Application) -> laravel::Result<()> {
    let one = trail(0, &[route("1", "Turlaget")]);
    let backwards = Trail {
        id: "backwards".to_owned(),
        positions: "262050 6650020 262025 6650010.25 262000 6650000".to_owned(),
        ..one.clone()
    };
    // Shares both ends with the first, and goes another way between them.
    let around = Trail {
        id: "around".to_owned(),
        positions: "262000 6650000 262025 6649990 262050 6650020".to_owned(),
        ..one.clone()
    };

    staged(&[one, backwards, around]).await;

    let flagged = db::query!("SELECT local_id FROM route_features WHERE coincident ORDER BY local_id")
        .select_as::<String>()
        .await?;
    assert_eq!(flagged, ["backwards", "s0"]);
    assert_eq!(rows("route_edges").await, 3);

    Ok(())
}

#[laravel::test]
async fn a_long_line_is_searched_in_parts_that_share_their_joints(_app: Application) -> laravel::Result<()> {
    let long = |id: u32, points: usize| {
        let positions: Vec<String> = (0..points)
            .map(|at| format!("{} {}", 262_000 + at, 6_650_000 + id))
            .collect();

        Trail {
            positions: positions.join(" "),
            ..trail(id, &[route("1", "Turlaget")])
        }
    };

    staged(&[
        long(0, 2),
        long(1, PART_POINTS),
        long(2, PART_POINTS + 1),
        long(3, 2 * PART_POINTS),
    ])
    .await;

    let parts = db::query!(
        "SELECT feature_id::text || ':' || string_agg(ST_NPoints(line)::text, ',' ORDER BY part)
           FROM route_parts GROUP BY feature_id ORDER BY feature_id"
    )
    .select_as::<String>()
    .await?;
    assert_eq!(parts, ["1:2", "2:256", "3:256,2", "4:256,256,2"]);
    // Each part starts where the one before it ends, and the original keeps every point.
    let apart = db::query!(
        "SELECT count(*) FROM route_parts a
           JOIN route_parts b ON b.generation_id = a.generation_id AND b.feature_id = a.feature_id
                             AND b.part = a.part + 1
          WHERE NOT ST_Equals(ST_EndPoint(a.line), ST_StartPoint(b.line))"
    )
    .scalar::<i64>()
    .await?;
    assert_eq!(apart, Some(0));
    assert_eq!(
        db::query!("SELECT sum(ST_NPoints(line_source)) FROM route_features")
            .scalar::<i64>()
            .await?,
        Some(2 + 256 + 257 + 512)
    );

    Ok(())
}

#[laravel::test]
async fn a_publication_of_several_batches_is_staged_whole(_app: Application) -> laravel::Result<()> {
    // Names long enough that the rows cannot fit one batch of 4 MiB.
    let name: &'static str = "n".repeat(4000).leak();
    let trails: Vec<Trail> = (0..1500)
        .map(|at| {
            let entry = Entry {
                name,
                ..route("1", "Turlaget")
            };
            trail(at, &[entry])
        })
        .collect();

    staged(&trails).await;

    assert_eq!(rows("route_features").await, 1500);
    assert_eq!(rows("route_parts").await, 1500);
    assert_eq!(rows("route_memberships").await, 1500);
    assert_eq!(rows("route_edges").await, 1500);
    assert_eq!(
        db::query!("SELECT feature_count FROM route_groups")
            .scalar::<i32>()
            .await?,
        Some(1500)
    );

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Two candidates: what carries over
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn order_in_the_file_changes_nothing_that_is_derived(_app: Application) -> laravel::Result<()> {
    let second = Entry {
        grade: "R",
        ..route("2", "Turlaget")
    };
    let trails = [
        trail(0, &[route("1", "Turlaget"), second.clone()]),
        trail(1, &[route("1", "Turlaget")]),
        trail(2, std::slice::from_ref(&second)),
    ];
    let mut reordered = trails.clone();
    reordered.reverse();
    for trail in &mut reordered {
        trail.entries.reverse();
    }

    let first = staged(&trails).await;
    let again = staged(&reordered).await;

    assert_eq!(again.baseline_id, Some(first.generation_id));
    assert_eq!(again.changes, BTreeMap::new());
    assert_eq!(again.questions, BTreeMap::new());
    for number in ["1", "2"] {
        assert_eq!(id_of(&first, number).await, id_of(&again, number).await);
    }
    // Both generations are there, each whole.
    let per_generation = |generation: i64| async move {
        db::query!(
            "SELECT string_agg(g.maintainer_key || g.number_key || encode(g.content_hash, 'hex') || f.local_id || ':'
                        || m.ordinal::text || coalesce(m.grade, ''), ';' ORDER BY g.number_key, f.local_id, m.ordinal)
               FROM route_groups g
               JOIN route_memberships m ON m.generation_id = g.generation_id AND m.group_id = g.id
               JOIN route_features f ON f.generation_id = m.generation_id AND f.id = m.feature_id
              WHERE g.generation_id = {generation}"
        )
        .scalar::<String>()
        .await
    };
    assert_eq!(
        per_generation(first.generation_id).await?,
        per_generation(again.generation_id).await?
    );
    assert_eq!(rows("route_features").await, 6);
    assert_eq!(rows("route_identities").await, 2);

    Ok(())
}

#[laravel::test]
async fn editing_a_shared_segment_changes_every_route_on_it(_app: Application) -> laravel::Result<()> {
    let trails = [
        trail(0, &[route("1", "Turlaget"), route("2", "Turlaget")]),
        trail(1, &[route("1", "Turlaget")]),
        trail(2, &[route("2", "Turlaget")]),
        trail(3, &[route("3", "Turlaget")]),
    ];
    let first = staged(&trails).await;

    let mut moved = trails.clone();
    moved[0].positions = "262000 6650000 262026 6650011 262050 6650020".to_owned();
    let edited = staged(&moved).await;

    assert_eq!(
        edited.changes,
        changes(&[("route", "changed", 2), ("segment", "changed", 1)])
    );
    assert_eq!(edited.questions, BTreeMap::new());
    assert_eq!(id_of(&first, "1").await, id_of(&edited, "1").await);

    // So does an attribute. A new version and date alone change nothing.
    let mut resurfaced = moved.clone();
    resurfaced[0].surface = "3";
    let attribute = staged(&resurfaced).await;
    assert_eq!(
        attribute.changes,
        changes(&[("route", "changed", 2), ("segment", "changed", 1)])
    );

    let mut stamped = resurfaced.clone();
    stamped[0].version = "v2";
    assert_eq!(staged(&stamped).await.changes, BTreeMap::new());

    // And so does taking it away.
    let without = staged(&stamped[1..]).await;
    assert_eq!(
        without.changes,
        changes(&[("route", "changed", 2), ("segment", "removed", 1)])
    );
    assert_eq!(without.questions, BTreeMap::new());
    for number in ["1", "2", "3"] {
        assert_eq!(id_of(&without, number).await, id_of(&first, number).await, "{number}");
    }

    Ok(())
}

/// Identities and questions are told apart by age where nothing else does, so their numbers must not come from
/// the order of the file.
#[laravel::test]
async fn identities_and_questions_are_numbered_by_key_and_not_by_the_order_in_the_file(
    _app: Application,
) -> laravel::Result<()> {
    let numbered = |numbers: [&'static str; 6]| {
        let mut trails: Vec<Trail> = (0..)
            .zip(numbers)
            .map(|(at, n)| trail(at, &[route(n, "Turlaget")]))
            .collect();
        let forwards = trails.clone();
        trails.reverse();

        [forwards, trails]
    };
    let [forwards, _] = numbered(["1", "2", "3", "4", "5", "6"]);
    let [_, backwards] = numbered(["11", "12", "13", "14", "15", "16"]);
    staged(&forwards).await;
    let renumbered = staged(&backwards).await;
    assert_eq!(renumbered.questions, kinds(&[("renumbered", 6)]));

    // Each file's own, by the length of their numbers.
    let identities = db::query!(
        "SELECT bool_and(by_age = by_key)
           FROM (SELECT row_number() OVER (PARTITION BY length(number_key) ORDER BY id) AS by_age,
                        row_number() OVER (PARTITION BY length(number_key) ORDER BY family, key_hash) AS by_key
                   FROM route_identities) numbered"
    );
    assert_eq!(identities.scalar::<bool>().await?, Some(true), "identities");
    let questions = db::query!(
        "SELECT bool_and(by_age = by_key)
           FROM (SELECT row_number() OVER (ORDER BY q.id) AS by_age,
                        row_number() OVER (ORDER BY q.family, q.key_hash) AS by_key
                   FROM route_identity_questions q) numbered"
    );
    assert_eq!(questions.scalar::<bool>().await?, Some(true), "questions");

    Ok(())
}

#[laravel::test]
async fn a_change_of_entries_alone_changes_the_route_and_no_segment(_app: Application) -> laravel::Result<()> {
    let trails = [
        trail(0, &[route("1", "Turlaget")]),
        trail(1, &[route("1", "Turlaget")]),
        trail(2, &[route("2", "Turlaget")]),
    ];
    staged(&trails).await;

    // A grade is changed: of the entry alone.
    let mut graded = trails.clone();
    graded[1].entries[0].grade = "S";
    assert_eq!(staged(&graded).await.changes, changes(&[("route", "changed", 1)]));

    // A second name under the number is a route beside the first.
    let mut renamed = graded.clone();
    renamed[1].entries[0].name = "Nytt navn";
    assert_eq!(
        staged(&renamed).await.changes,
        changes(&[("route", "added", 1), ("route", "changed", 1)])
    );

    // A segment that joins a route: its membership is all that changed.
    let mut joined = renamed.clone();
    joined[2].entries.push(route("1", "Turlaget"));
    let joined = staged(&joined).await;
    assert_eq!(joined.changes, changes(&[("route", "changed", 1)]));
    assert_eq!(joined.questions, BTreeMap::new(), "a route that grew continues");

    Ok(())
}

#[laravel::test]
async fn segments_and_points_that_come_and_go_are_in_the_ledger(_app: Application) -> laravel::Result<()> {
    let one = trail(0, &[route("1", "Turlaget")]).xml();
    let two = trail(1, &[route("1", "Turlaget")]).xml();
    let three = trail(2, &[route("1", "Turlaget")]).xml();
    let before = collection(&[one.clone(), two, point("p1", "22"), point("p2", "22")].concat());
    let after = collection(&[one, three, point("p1", "30"), point("p3", "22")].concat());
    let first = stage_gml(&before, None).await.expect("a candidate");
    assert_eq!(first.changes, BTreeMap::new(), "compared with nothing");

    let staged = stage_gml(&after, Some(first.generation_id)).await.expect("a candidate");

    assert_eq!(
        staged.changes,
        changes(&[
            ("point", "added", 1),
            ("point", "changed", 1),
            ("point", "removed", 1),
            ("route", "changed", 1),
            ("segment", "added", 1),
            ("segment", "removed", 1),
        ])
    );
    let removed = db::query!("SELECT local_id FROM route_changes WHERE subject = 'segment' AND kind = 'removed'")
        .scalar::<String>()
        .await?;
    assert_eq!(removed.as_deref(), Some("s1"));

    Ok(())
}

#[laravel::test]
async fn a_withdrawn_route_keeps_its_tombstone_and_returns_only_as_it_was(_app: Application) {
    let stays = trail(0, &[route("1", "Turlaget")]);
    let goes = trail(1, &[route("2", "Turlaget")]);
    let first = staged(&[stays.clone(), goes.clone()]).await;
    let id = id_of(&first, "2").await;

    let without = staged(std::slice::from_ref(&stays)).await;
    assert_eq!(
        without.changes,
        changes(&[("route", "removed", 1), ("segment", "removed", 1)])
    );
    assert_eq!(tombstones(&without).await, HashSet::from([id.clone()]));

    // Carried on by every later candidate of the line.
    let later = staged(std::slice::from_ref(&stays)).await;
    assert_eq!(tombstones(&later).await, HashSet::from([id.clone()]));
    assert_eq!(later.changes, BTreeMap::new());

    let back = staged(&[stays.clone(), goes]).await;
    assert_eq!(id_of(&back, "2").await, id);
    assert_eq!(tombstones(&back).await, HashSet::new());
    assert_eq!(back.questions, BTreeMap::new());
    assert_eq!(
        back.changes,
        changes(&[("route", "restored", 1), ("segment", "added", 1)])
    );
}

#[laravel::test]
async fn a_route_that_returns_changed_waits_for_a_person(_app: Application) {
    let stays = trail(0, &[route("1", "Turlaget")]);
    let first = staged(&[stays.clone(), trail(1, &[route("2", "Turlaget")])]).await;
    let id = id_of(&first, "2").await;
    let without = staged(std::slice::from_ref(&stays)).await;
    let changed = [stays, trail(5, &[route("2", "Turlaget")])];

    let back = staged_on(&changed, &without).await;

    assert_eq!(back.questions, kinds(&[("returned", 1)]));
    let provisional = id_of(&back, "2").await;
    assert_ne!(provisional, id);
    assert_eq!(tombstones(&back).await, HashSet::from([id.clone()]));

    the("returned", &back)
        .await
        .confirm("test: rerouted")
        .await
        .expect("confirmed");
    // Staged again on the same baseline: the answer applies and nothing of the earlier candidate is edited.
    let decided = staged_on(&changed, &without).await;
    assert_eq!(id_of(&decided, "2").await, id);
    assert_eq!(id_of(&back, "2").await, provisional);
    assert_eq!(decided.questions, BTreeMap::new());
    assert_eq!(tombstones(&decided).await, HashSet::new());
}

#[laravel::test]
async fn a_number_put_on_other_ground_does_not_take_the_identity(_app: Application) -> laravel::Result<()> {
    let first = staged(&[trail(0, &[route("1", "Turlaget")]), trail(1, &[route("1", "Turlaget")])]).await;
    let id = id_of(&first, "1").await;
    let reused = [trail(8, &[route("1", "Turlaget")]), trail(9, &[route("1", "Turlaget")])];

    let second = staged(&reused).await;

    assert_eq!(second.questions, kinds(&[("reused_number", 1)]));
    let new = id_of(&second, "1").await;
    assert_ne!(new, id);
    assert_eq!(tombstones(&second).await, HashSet::from([id.clone()]));
    let [question] = &waiting(&second).await[..] else {
        panic!("one question");
    };
    assert_eq!((question.kind.as_str(), question.shared_features), ("reused_number", 0));

    // Staging the same file again against the same baseline mints nothing more.
    let again = staged_on(&reused, &first).await;
    assert_eq!(id_of(&again, "1").await, new);
    assert_eq!(rows("route_identities").await, 2);

    // Confirmed: it is the same route after all.
    question.confirm("test: rerouted").await?;
    let decided = staged_on(&reused, &first).await;
    assert_eq!(id_of(&decided, "1").await, id);
    assert_eq!(decided.questions, BTreeMap::new());

    Ok(())
}

#[laravel::test]
async fn a_new_key_on_the_same_segments_waits_for_a_person(_app: Application) {
    let held = |entry: Entry| {
        [
            trail(0, std::slice::from_ref(&entry)),
            trail(1, std::slice::from_ref(&entry)),
        ]
    };
    let first = staged(&held(route("1", "Turlaget"))).await;
    let id = id_of(&first, "1").await;

    for (entry, maintainer, number, kind) in [
        (route("2", "Turlaget"), "Turlaget", "2", "renumbered"),
        (route("1", "Kommunen"), "Kommunen", "1", "maintainer_changed"),
        (route("2", "Kommunen"), "Kommunen", "2", "rekeyed"),
    ] {
        let candidate = staged_on(&held(entry), &first).await;

        assert_eq!(candidate.questions, kinds(&[(kind, 1)]), "{kind}");
        assert_ne!(public_id(&candidate, maintainer, number).await.expect("there"), id);
        assert_eq!(tombstones(&candidate).await, HashSet::from([id.clone()]));
    }
}

#[laravel::test]
async fn a_split_and_a_merge_are_put_to_a_person(_app: Application) {
    let one = route("1", "Turlaget");
    let two = route("2", "Turlaget");
    let whole: Vec<Trail> = (0..4).map(|at| trail(at, std::slice::from_ref(&one))).collect();
    let mut halved = whole.clone();
    halved[2].entries = vec![two.clone()];
    halved[3].entries = vec![two.clone()];

    let first = staged(&whole).await;
    let split = staged(&halved).await;

    assert_eq!(split.questions, kinds(&[("split", 1)]));
    assert_eq!(
        id_of(&split, "1").await,
        id_of(&first, "1").await,
        "the part with its key continues"
    );
    assert_ne!(id_of(&split, "2").await, id_of(&first, "1").await);

    // Back into one: the second route's segments join the first.
    let merged = staged(&whole).await;

    assert_eq!(merged.questions, kinds(&[("merge", 1)]));
    assert_eq!(id_of(&merged, "1").await, id_of(&split, "1").await);
    assert_eq!(tombstones(&merged).await, HashSet::from([id_of(&split, "2").await]));
}

#[laravel::test]
async fn a_new_route_along_an_existing_one_moves_nothing(_app: Application) {
    let one = route("1", "Turlaget");
    let trails = [
        trail(0, std::slice::from_ref(&one)),
        trail(1, std::slice::from_ref(&one)),
    ];
    staged(&trails).await;
    let mut shared = trails.clone();
    for trail in &mut shared {
        trail.entries.push(route("2", "Turlaget"));
    }

    let second = staged(&shared).await;

    assert_eq!(second.questions, BTreeMap::new());
    assert_eq!(second.changes, changes(&[("route", "added", 1)]));
}

#[laravel::test]
async fn new_source_identifiers_on_the_same_lines_move_no_route(_app: Application) {
    let trails = [trail(0, &[route("1", "Turlaget")]), trail(1, &[route("1", "Turlaget")])];
    let first = staged(&trails).await;
    let mut reissued = trails.clone();
    for trail in &mut reissued {
        trail.id = format!("new-{}", trail.id);
    }

    let second = staged(&reissued).await;

    assert_eq!(second.questions, BTreeMap::new());
    assert_eq!(id_of(&second, "1").await, id_of(&first, "1").await);
    assert_eq!(
        second.changes,
        changes(&[
            ("route", "changed", 1),
            ("segment", "added", 2),
            ("segment", "removed", 2)
        ])
    );
}

#[laravel::test]
async fn reissued_identifiers_on_coincident_segments_stay_with_their_own_routes(_app: Application) {
    // Two routes, each on a segment of its own, on exactly the same ground.
    let held = |ids: [&str; 2], second: &'static str| {
        let one = Trail {
            id: ids[0].to_owned(),
            ..trail(0, &[route("1", "Turlaget")])
        };
        let beside = Trail {
            id: ids[1].to_owned(),
            entries: vec![route(second, "Turlaget")],
            ..one.clone()
        };

        [one, beside]
    };
    // New identifiers that sort the other way round from the old ones, so that handing out the old ones in
    // order would swap the two routes.
    let swapped = |old: [&str; 2], new: [&'static str; 2]| {
        let sorted =
            |[one, other]: [&str; 2]| feature_key("urn:test:trails", one) < feature_key("urn:test:trails", other);

        if sorted(old) == sorted(new) {
            [new[1], new[0]]
        } else {
            new
        }
    };
    let first = staged(&held(["a", "b"], "2")).await;

    let ids = swapped(["a", "b"], ["new-a", "new-b"]);
    let reissued = staged(&held(ids, "2")).await;

    assert_eq!(reissued.questions, BTreeMap::new());
    for number in ["1", "2"] {
        assert_eq!(id_of(&reissued, number).await, id_of(&first, number).await, "{number}");
    }

    // Renumbered at the same time: what is left on that ground is the second route's.
    let renumbered = staged(&held(swapped(ids, ["newer-a", "newer-b"]), "3")).await;
    assert_eq!(id_of(&renumbered, "1").await, id_of(&first, "1").await);
    let asked = id_of(&first, "2").await;
    assert_eq!(questions(&renumbered).await, [format!("renumbered {asked} 1")]);
}

#[laravel::test]
async fn new_segments_on_the_line_of_one_that_is_gone_all_count_as_that_one(_app: Application) {
    let first = staged(&[trail(0, &[route("1", "Turlaget")])]).await;

    // Were two of the three new to the route, it would share a third of its segments, and be in doubt.
    let copies = ["new-a", "new-b", "new-c"].map(|id| Trail {
        id: id.to_owned(),
        ..trail(0, &[route("1", "Turlaget")])
    });
    let split = staged(&copies).await;

    assert_eq!(split.questions, BTreeMap::new());
    assert_eq!(id_of(&split, "1").await, id_of(&first, "1").await);
}

// ---------------------------------------------------------------------------------------------
// Questions that wait for a person
// ---------------------------------------------------------------------------------------------

/// The questions of a generation that wait for a person.
async fn waiting(staged: &Staged) -> Vec<RouteIdentityQuestion> {
    let generation = RouteGeneration::find_or_fail(staged.generation_id.cast_unsigned())
        .await
        .expect("the generation");
    let mut questions = generation.questions().await.expect("questions");
    questions.retain(|question| question.waiting);

    questions
}

/// The one question of that kind that waits in a generation.
async fn the(kind: &str, staged: &Staged) -> RouteIdentityQuestion {
    let mut questions = waiting(staged).await;
    questions.retain(|question| question.kind == kind);
    assert_eq!(questions.len(), 1, "one {kind} question");

    questions.remove(0)
}

/// Each waiting question of a generation as its kind, the public id asked about and the shared segments.
async fn questions(staged: &Staged) -> Vec<String> {
    let generation = staged.generation_id;

    db::query!(
        "SELECT q.kind || ' ' || i.public_id::text || ' ' || q.shared_features::text
           FROM route_generation_questions l
           JOIN route_identity_questions q ON q.id = l.question_id
           JOIN route_identities i ON i.id = q.identity_id
          WHERE l.generation_id = {generation}
            AND NOT EXISTS (SELECT 1 FROM route_identity_answers a WHERE a.question_id = q.id)
          ORDER BY q.id"
    )
    .select_as::<String>()
    .await
    .expect("a query")
}

/// Segments under one route number, and a route that is always there.
fn on(number: &'static str, segments: &[u32]) -> Vec<Trail> {
    laid(&[(number, segments)])
}

/// Several routes, each on its segments, and a route that is always there. A segment may be in several.
fn laid(routes: &[(&'static str, &[u32])]) -> Vec<Trail> {
    let mut trails: BTreeMap<u32, Vec<Entry>> = BTreeMap::from([(99, vec![route("99", "Turlaget")])]);
    for &(number, segments) in routes {
        for &at in segments {
            trails.entry(at).or_default().push(route(number, "Turlaget"));
        }
    }

    trails.into_iter().map(|(at, entries)| trail(at, &entries)).collect()
}

/// Two segments under one route number.
fn pair(number: &'static str) -> [Trail; 2] {
    let entry = [route(number, "Turlaget")];

    [trail(0, &entry), trail(1, &entry)]
}

async fn generation(staged: &Staged) -> RouteGeneration {
    RouteGeneration::find_or_fail(staged.generation_id.cast_unsigned())
        .await
        .expect("the generation")
}

/// The question a generation is linked to, when there is just one: its id, and whether it waits.
async fn only_question(staged: &Staged) -> (i64, bool) {
    let questions = generation(staged).await.questions().await.expect("questions");
    let [question] = &questions[..] else {
        panic!("one question, not {}", questions.len());
    };

    (question.id, question.waiting)
}

#[laravel::test]
async fn a_question_is_asked_once_and_its_yes_applies_when_staged_again(_app: Application) -> laravel::Result<()> {
    let first = staged(&pair("1")).await;
    let id = id_of(&first, "1").await;
    let second = staged_on(&pair("2"), &first).await;
    let own = id_of(&second, "2").await;
    assert_ne!(own, id);
    let question = the("renumbered", &second).await;
    assert_eq!(question.baseline_id, first.generation_id);
    let route = &generation(&second).await.routes().await?[0];
    assert_eq!((question.group_id, question.shared_features), (route.id, 2));

    // Nobody has answered: the same question, on the same baseline.
    let third = staged_on(&pair("2"), &first).await;
    assert_eq!(third.questions, kinds(&[("renumbered", 1)]));
    assert_eq!(only_question(&third).await, (question.id, true));
    assert_eq!(rows("route_identity_questions").await, 1);

    question.confirm("test: the same trail").await?;
    let decided = staged_on(&pair("2"), &first).await;

    assert_eq!(id_of(&decided, "2").await, id);
    assert_eq!(tombstones(&decided).await, HashSet::new());
    assert_eq!(decided.questions, BTreeMap::new());
    assert!(decided.to_string().contains("identities to review\n  none"));
    assert_eq!(
        only_question(&decided).await,
        (question.id, false),
        "asked and answered"
    );
    assert_eq!(id_of(&second, "2").await, own, "no generation is edited");

    Ok(())
}

#[laravel::test]
async fn a_no_leaves_the_route_an_identity_of_its_own(_app: Application) -> laravel::Result<()> {
    let first = staged(&pair("1")).await;
    let id = id_of(&first, "1").await;
    let second = staged_on(&pair("2"), &first).await;
    let question = the("renumbered", &second).await;
    question.decline("test: another trail").await?;

    let decided = staged_on(&pair("2"), &first).await;

    assert_eq!(id_of(&decided, "2").await, id_of(&second, "2").await);
    assert_eq!(tombstones(&decided).await, HashSet::from([id]));
    assert_eq!(decided.questions, BTreeMap::new());
    assert_eq!(
        only_question(&decided).await,
        (question.id, false),
        "asked and answered"
    );

    Ok(())
}

/// The identities a generation's questions ask about, by whether they have a yes that is not applied there.
async fn confirmed_and_not_applied(staged: &Staged) -> BTreeMap<i64, bool> {
    let questions = generation(staged).await.questions().await.expect("questions");
    assert!(questions.iter().all(|question| !question.waiting));

    questions
        .into_iter()
        .map(|question| (question.identity_id, question.yes_not_applied))
        .collect()
}

const NOT_APPLIED: &str = "\nidentities confirmed and not applied\n  newer yes first            1\n";

#[laravel::test]
async fn a_yes_that_gives_way_to_a_newer_one_for_the_route_is_shown(_app: Application) -> laravel::Result<()> {
    let first = staged(&laid(&[("1", &[0, 1]), ("2", &[2, 3])])).await;
    let merged = on("3", &[0, 1, 2, 3]);
    let asked = waiting(&staged_on(&merged, &first).await).await;
    let [older, newer] = &asked[..] else {
        panic!("two questions, not {}", asked.len());
    };
    assert_eq!([&*older.kind, &*newer.kind], ["merge", "merge"]);

    // One yes, applied.
    older.confirm("test: goes on as this").await?;
    let one = staged_on(&merged, &first).await;
    assert_eq!(
        confirmed_and_not_applied(&one).await,
        BTreeMap::from([(older.identity_id, false)])
    );
    assert_eq!(one.yes_not_applied, 0);
    assert!(!one.to_string().contains("not applied"));

    newer.confirm("test: and as this").await?;
    let both = staged_on(&merged, &first).await;
    assert_eq!(
        confirmed_and_not_applied(&both).await,
        BTreeMap::from([(older.identity_id, true), (newer.identity_id, false)])
    );
    assert_eq!((both.questions.len(), both.yes_not_applied), (0, 1));
    assert!(both.to_string().contains(NOT_APPLIED), "{both}");

    // The last answer counts: a no takes the notice away, also where the doubt is still there.
    older.decline("test: not as this").await?;
    let settled = staged_on(&merged, &first).await;
    assert_eq!(
        confirmed_and_not_applied(&settled).await,
        BTreeMap::from([(newer.identity_id, false)])
    );
    newer.decline("test: nor as this").await?;
    let neither = staged_on(&merged, &first).await;
    assert_eq!(
        confirmed_and_not_applied(&neither).await,
        BTreeMap::from([(older.identity_id, false), (newer.identity_id, false)])
    );
    assert_eq!((settled.yes_not_applied, neither.yes_not_applied), (0, 0));

    Ok(())
}

#[laravel::test]
async fn a_yes_that_gives_way_to_a_newer_one_for_the_identity_is_shown(_app: Application) -> laravel::Result<()> {
    let first = staged(&on("1", &[0, 1])).await;
    let id = id_of(&first, "1").await;
    let twice = laid(&[("2", &[0, 1]), ("3", &[0, 1])]);
    let asked = waiting(&staged_on(&twice, &first).await).await;
    let [older, newer] = &asked[..] else {
        panic!("two questions, not {}", asked.len());
    };
    older.confirm("test: this one").await?;
    newer.confirm("test: no, this one").await?;

    let decided = staged_on(&twice, &first).await;

    let questions = generation(&decided).await.questions().await?;
    let shown: Vec<_> = questions.iter().map(|q| (q.id, q.yes_not_applied)).collect();
    assert_eq!(shown, [(older.id, true), (newer.id, false)]);
    let holder = generation(&decided).await.routes().await?;
    let holder = holder.iter().find(|route| route.public_id.to_string() == id);
    assert_eq!(holder.map(|route| route.id), Some(questions[1].group_id));
    assert_eq!((decided.questions.len(), decided.yes_not_applied), (0, 1));
    assert!(decided.to_string().contains(NOT_APPLIED), "{decided}");

    Ok(())
}

#[laravel::test]
async fn an_answer_against_one_baseline_is_not_known_to_the_next(_app: Application) -> laravel::Result<()> {
    let first = staged(&pair("1")).await;
    let id = id_of(&first, "1").await;
    let asked = the("renumbered", &staged_on(&pair("2"), &first).await).await;
    asked.confirm("test: the same trail").await?;

    // The same routes published once more, and the same change to them.
    let next = staged_on(&pair("1"), &first).await;
    let candidate = staged_on(&pair("2"), &next).await;

    assert_ne!(id_of(&candidate, "2").await, id);
    assert_eq!(candidate.questions, kinds(&[("renumbered", 1)]));
    assert_ne!(the("renumbered", &candidate).await.id, asked.id);

    // Published without an answer, the identities are final: the route has not changed, and nothing is asked.
    let published = staged_on(&pair("2"), &candidate).await;
    assert_eq!(id_of(&published, "2").await, id_of(&candidate, "2").await);
    assert!(generation(&published).await.questions().await?.is_empty());

    Ok(())
}

/// A yes takes the identity from a route that is still there exactly as it was. The one it then gets is not the
/// registry's first for that key and content, which the baseline holds.
#[laravel::test]
async fn an_identity_of_its_own_is_none_that_the_baseline_knows(_app: Application) -> laravel::Result<()> {
    let first = staged(&pair("1")).await;
    let id = id_of(&first, "1").await;
    let renumbered = laid(&[("2", &[0, 1])]);
    the("renumbered", &staged_on(&renumbered, &first).await)
        .await
        .confirm("test: the same trail")
        .await?;
    let both = laid(&[("1", &[0, 1]), ("2", &[0, 1])]);

    let decided = staged_on(&both, &first).await;
    assert_eq!(id_of(&decided, "2").await, id);
    let own = id_of(&decided, "1").await;
    assert_ne!(own, id);

    // Staged again, each file gets what it got.
    let minted = rows("route_identities").await;
    let again = staged_on(&both, &first).await;
    assert_eq!(id_of(&again, "1").await, own);
    let alone = stage_gml(&publication(&pair("1")), None).await.expect("a candidate");
    assert_eq!(id_of(&alone, "1").await, id);
    assert_eq!(rows("route_identities").await, minted);

    Ok(())
}

#[laravel::test]
async fn a_decision_is_added_to_and_never_changed(_app: Application) -> laravel::Result<()> {
    let first = staged(&pair("1")).await;
    let second = staged(&pair("2")).await;
    let question = the("renumbered", &second).await;

    question.confirm("first look").await?;
    question.decline("looked again").await?;
    question.confirm("and once more").await?;

    let kept = db::query!("SELECT same_route::text || ' ' || reference FROM route_identity_answers ORDER BY id")
        .select_as::<String>()
        .await?;
    assert_eq!(kept, ["true first look", "false looked again", "true and once more"]);
    // The last one counts.
    let third = staged_on(&pair("2"), &first).await;
    assert_eq!(id_of(&third, "2").await, id_of(&first, "1").await);

    Ok(())
}

async fn remove(staged: &Staged) -> laravel::Result<()> {
    let generation = staged.generation_id;
    db::query!("DELETE FROM route_generations WHERE id = {generation}")
        .delete()
        .await?;

    Ok(())
}

#[laravel::test]
async fn a_question_and_its_answer_outlive_the_generation_that_asked(_app: Application) -> laravel::Result<()> {
    let first = staged(&pair("1")).await;
    let second = staged_on(&pair("2"), &first).await;
    let question = the("renumbered", &second).await;
    remove(&second).await?;

    // The same doubt against the same baseline is the same question.
    let again = staged_on(&pair("2"), &first).await;
    assert_eq!(the("renumbered", &again).await.id, question.id);

    question.confirm("test: seen in the generation that is gone").await?;
    let decided = staged_on(&pair("2"), &first).await;
    assert_eq!(id_of(&decided, "2").await, id_of(&first, "1").await);
    assert_eq!(decided.questions, BTreeMap::new());

    Ok(())
}

/// Tombstones and questions are read, and compared with, when every generation before this one is gone.
#[laravel::test]
async fn a_generation_needs_none_before_it(_app: Application) -> laravel::Result<()> {
    let first = staged(&on("1", &[0, 1])).await;
    let id = id_of(&first, "1").await;
    let second = staged_on(&on("2", &[0, 5]), &first).await;
    let question = the("renumbered", &second).await;
    question.decline("test: another trail").await?;
    let gap = staged_on(&on("2", &[]), &second).await;

    remove(&first).await?;
    assert_eq!(generation(&second).await.baseline_id, None);
    assert_eq!(only_question(&second).await, (question.id, false));
    remove(&second).await?;
    assert_eq!(rows("route_identity_questions").await, 1);
    assert_eq!(rows("route_identity_answers").await, 1);

    let back = staged_on(&on("1", &[0, 1]), &gap).await;
    assert_eq!(id_of(&back, "1").await, id);

    Ok(())
}

#[laravel::test]
async fn a_route_that_is_no_longer_the_one_it_was_gets_another_identity(_app: Application) -> laravel::Result<()> {
    let one = [route("1", "Turlaget")];
    let whole = [trail(0, &one), trail(1, &one), trail(2, &one)];
    // The number is now on one of the three segments.
    let reused = [trail(0, &one)];
    let first = staged(&whole).await;
    let id = id_of(&first, "1").await;

    let doubted = staged_on(&reused, &first).await;

    assert_eq!(id_of(&doubted, "1").await, id, "kept until a person says otherwise");
    assert_eq!(questions(&doubted).await, [format!("weak_continuity {id} 1")]);
    let question = the("weak_continuity", &doubted).await;
    question.decline("test: another trail").await?;

    let decided = staged_on(&reused, &first).await;
    assert_ne!(id_of(&decided, "1").await, id);
    assert_eq!(decided.questions, BTreeMap::new());
    assert_eq!(
        only_question(&decided).await,
        (question.id, false),
        "asked and answered"
    );
    assert_eq!(tombstones(&decided).await, HashSet::from([id.clone()]));

    // The identity is remembered as the route was before: back like that, it is that route again.
    staged_on(&[trail(9, &[route("9", "Turlaget")])], &decided).await;
    let back = staged(&whole).await;
    assert_eq!(id_of(&back, "1").await, id);

    // Said to be the same after all, it keeps it.
    question.confirm("test: shortened").await?;
    let kept = staged_on(&reused, &first).await;
    assert_eq!(id_of(&kept, "1").await, id);
    assert_eq!(kept.questions, BTreeMap::new());

    Ok(())
}

#[laravel::test]
async fn a_route_renumbered_after_a_gap_is_still_noticed(_app: Application) {
    let stays = trail(9, &[route("9", "Turlaget")]);
    let with_stays = |[one, two]: [Trail; 2]| publication(&[one, two, stays.clone()]);
    let first = stage_gml(&with_stays(pair("1")), None).await.expect("a candidate");
    let id = id_of(&first, "1").await;
    staged(std::slice::from_ref(&stays)).await;
    let gap = staged(std::slice::from_ref(&stays)).await;

    // The second time with new source identifiers too: the tombstone's lines still know the ground.
    for reissued in [false, true] {
        let mut trails = pair("2");
        if reissued {
            trails.iter_mut().for_each(|trail| trail.id.insert_str(0, "new-"));
        }
        let candidate = stage_gml(&with_stays(trails), Some(gap.generation_id))
            .await
            .expect("a candidate");

        assert_eq!(
            questions(&candidate).await,
            [format!("renumbered {id} 2")],
            "{reissued}"
        );
    }

    // Back under its own number on part of its ground: asked, with what is shared.
    let [kept, _] = pair("1");
    let changed = stage_gml(
        &with_stays([kept, trail(5, &[route("1", "Turlaget")])]),
        Some(gap.generation_id),
    )
    .await
    .expect("a candidate");
    assert_eq!(questions(&changed).await, [format!("returned {id} 1")]);
}

#[laravel::test]
async fn a_route_that_returns_after_its_number_was_reused_is_offered_its_identity(
    _app: Application,
) -> laravel::Result<()> {
    let one = [route("1", "Turlaget")];
    let first = staged(&pair("1")).await;
    let id = id_of(&first, "1").await;
    let reused = staged(&[trail(8, &one), trail(9, &one)]).await;
    // Back on other ground altogether: only the key says what it may be.
    let changed = [trail(5, &one), trail(6, &one)];

    let back = staged_on(&changed, &reused).await;

    let second = id_of(&reused, "1").await;
    assert_eq!(
        questions(&back).await,
        [format!("returned {id} 0"), format!("reused_number {second} 0")]
    );
    the("returned", &back)
        .await
        .confirm("test: the old trail, rerouted")
        .await?;

    // Which it is settles what else it might have been.
    let decided = staged_on(&changed, &reused).await;
    assert_eq!(id_of(&decided, "1").await, id);
    assert_eq!(decided.questions, BTreeMap::new());

    Ok(())
}

#[laravel::test]
async fn a_renumbering_is_noticed_when_identifiers_were_reissued_during_the_gap(_app: Application) {
    let ground = |entries: &[Entry], prefix: &str| -> Vec<Trail> {
        on("1", &[0, 1])
            .into_iter()
            .map(|trail| match trail.id.as_str() {
                "s99" => trail,
                _ => Trail {
                    id: format!("{prefix}{}", trail.id),
                    entries: entries.to_vec(),
                    ..trail
                },
            })
            .collect()
    };
    let first = staged(&on("1", &[0, 1])).await;
    let id = id_of(&first, "1").await;

    // The ground stays, on no route, and gets its new identifiers at once or after a while.
    for old in [&["new-"][..], &["", "new-", "newer-"]] {
        let mut gap = staged_on(&ground(&[], old[0]), &first).await;
        for prefix in old {
            gap = staged_on(&ground(&[], prefix), &gap).await;
        }
        assert_eq!(gap.questions, BTreeMap::new());

        let renumbered = ground(&[route("2", "Turlaget")], old[old.len() - 1]);
        let candidate = staged_on(&renumbered, &gap).await;
        assert_eq!(questions(&candidate).await, [format!("renumbered {id} 2")], "{old:?}");
    }
}

// ---------------------------------------------------------------------------------------------
// What stays, and what is stored
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn every_cascading_key_has_an_index_to_delete_by(_app: Application) -> laravel::Result<()> {
    let without = db::query!(
        "SELECT c.conname::text FROM pg_constraint c
          WHERE c.contype = 'f' AND c.confdeltype = 'c' AND starts_with(c.conrelid::regclass::text, 'route_')
            AND NOT EXISTS (
                SELECT 1 FROM pg_index i
                 WHERE i.indrelid = c.conrelid
                   AND (i.indkey::int2[])[0:cardinality(c.conkey) - 1] @> c.conkey
                   AND c.conkey @> (i.indkey::int2[])[0:cardinality(c.conkey) - 1])"
    )
    .select_as::<String>()
    .await?;

    assert_eq!(without, Vec::<String>::new());

    Ok(())
}

#[laravel::test]
async fn removing_a_generation_leaves_the_ledger_and_the_digest_it_came_from(_app: Application) -> laravel::Result<()> {
    staged(&pair("1")).await;
    let second = staged(&pair("2")).await;
    let generation = second.generation_id;

    db::query!("DELETE FROM route_generations WHERE id = {generation}")
        .delete()
        .await?;

    let digests = db::query!(
        "SELECT DISTINCT a.sha256 FROM route_changes c
           JOIN route_import_attempts a ON a.generation_id = c.generation_id
          WHERE c.generation_id = {generation}"
    )
    .select_as::<String>()
    .await?;
    assert_eq!(digests, std::slice::from_ref(&second.report.provenance.sha256));
    for table in [
        "route_features",
        "route_parts",
        "route_groups",
        "route_memberships",
        "route_edges",
        "route_tombstones",
        "route_generation_questions",
    ] {
        let left = db::default_connection()?
            .query(db::AssertSqlSafe(format!(
                "SELECT count(*) FROM {table} WHERE generation_id = {generation}"
            )))
            .scalar::<i64>()
            .await?;
        assert_eq!(left, Some(0), "{table}");
    }

    Ok(())
}

#[laravel::test]
async fn a_change_to_an_entry_in_no_route_is_a_change_of_its_segment(_app: Application) {
    for (number, maintainer) in [("", "Turlaget"), ("7", " ")] {
        let trails = |name| {
            let loose = Entry {
                name,
                ..route(number, maintainer)
            };

            // One segment is in a route as well, one in none.
            [trail(0, &[route("1", "Turlaget"), loose.clone()]), trail(1, &[loose])]
        };
        staged(&trails("Før")).await;

        let renamed = staged(&trails("Etter")).await;

        assert_eq!(
            renamed.changes,
            changes(&[("route", "changed", 1), ("segment", "changed", 2)]),
            "{number}/{maintainer}"
        );
    }
}

/// A segment with every field the reader keeps, each with a value of its own.
fn full(element: &str, info: (&str, &str), special: (&str, &str), id: &str, east: u32) -> String {
    let ski = if element == "Skiløype" {
        "<app:preparering>PM</app:preparering><app:antallSkispor>5</app:antallSkispor>\
         <app:skøytetrase>1</app:skøytetrase><app:ryddebredde>6</app:ryddebredde>"
    } else {
        ""
    };
    let (property, object) = info;
    let (special, value) = special;

    format!(
        "<gml:featureMember><app:{element} gml:id=\"f\">{}\
         <app:datafangstdato>2019-05-01</app:datafangstdato>\
         <app:oppdateringsdato>2024-06-02</app:oppdateringsdato><app:senterlinje>\
         <gml:LineString gml:id=\"l\" srsName=\"{CRS}\" srsDimension=\"2\">\
         <gml:posList>{east} 6650000 {east} 6650100</gml:posList></gml:LineString></app:senterlinje>\
         <app:merking>JA</app:merking><app:skilting>true</app:skilting><app:ruteFølger>ST</app:ruteFølger>\
         <app:underlagstype>2</app:underlagstype><app:rutebredde>3</app:rutebredde>\
         <app:trafikkbelastning>4</app:trafikkbelastning><app:belysning>0</app:belysning>\
         <app:sesong>H</app:sesong><app:anleggsnummer>anlegg</app:anleggsnummer>\
         <app:uukoblingsID>uu</app:uukoblingsID>{ski}<app:{property}><app:{object}>\
         <app:rutenavn>Navn {id}</app:rutenavn><app:rutenummer>n-{id}</app:rutenummer>\
         <app:vedlikeholdsansvarlig>Eier</app:vedlikeholdsansvarlig><app:{special}>{value}</app:{special}>\
         <app:gradering>S</app:gradering><app:rutetype>rt</app:rutetype>\
         <app:rutebetydning>N</app:rutebetydning><app:tilpasning>tilp</app:tilpasning>\
         </app:{object}></app:{property}></app:{element}></gml:featureMember>\n",
        identification("urn:test:full", id, "v7")
    )
}

/// The four families with every field, and a point with every field.
fn everything() -> String {
    let segments = [
        full(
            "Fotrute",
            ("fotruteInfo", "FotruteInfo"),
            ("spesialFotrutetype", "HF"),
            "foot",
            262_000,
        ),
        full(
            "Skiløype",
            ("skiløypeInfo", "SkiløypeInfo"),
            ("spesialSkiløypetype", "SH"),
            "ski",
            263_000,
        ),
        full(
            "Sykkelrute",
            ("sykkelruteInfo", "SykkelruteInfo"),
            ("spesialSykkelrutetype", "1"),
            "cycle",
            264_000,
        ),
        full(
            "AnnenRute",
            ("annenRuteInfo", "AnnenRuteInfo"),
            ("spesialAnnenrutetype", "2"),
            "other",
            265_000,
        ),
    ];
    let point = format!(
        "<gml:featureMember><app:RuteInfoPunkt gml:id=\"p\">{}\
         <app:datafangstdato>2018-01-02</app:datafangstdato>\
         <app:oppdateringsdato>2023-03-04</app:oppdateringsdato><app:posisjon>\
         <gml:Point gml:id=\"p\" srsName=\"{CRS}\" srsDimension=\"2\"><gml:pos>262005.5 6650005.25</gml:pos>\
         </gml:Point></app:posisjon><app:tilrettelegging>22</app:tilrettelegging>\
         <app:ruteinfoID>info-1</app:ruteinfoID><app:sesong>S</app:sesong>\
         <app:vedlikeholdsansvarlig>Vert</app:vedlikeholdsansvarlig>\
         <app:anleggsnummer>anlegg-p</app:anleggsnummer><app:uukoblingsID>uu-p</app:uukoblingsID>\
         </app:RuteInfoPunkt></gml:featureMember>\n",
        identification("urn:test:full", "point", "v3")
    );

    collection(&[segments.concat(), point].concat())
}

/// Every row of a query that selects one `jsonb` as text.
async fn documents(sql: &'static str) -> Vec<serde_json::Value> {
    db::default_connection()
        .expect("a connection")
        .query(sql)
        .select()
        .await
        .expect("a query")
        .iter()
        .map(|row| {
            let text = row.try_get::<String>(0).expect("a text");
            serde_json::from_str(&text).expect("JSON")
        })
        .collect()
}

#[laravel::test]
async fn every_stored_column_of_every_family_holds_what_was_published(_app: Application) {
    let staged = stage_gml(&everything(), None).await.expect("a candidate");
    let generation = staged.generation_id;

    // `to_jsonb` of the whole row, so that a column nothing here expects fails too.
    let features = documents(
        "SELECT (to_jsonb(f) || jsonb_build_object('line_source', ST_AsText(f.line_source),
                    'identity_hash', encode(f.identity_hash, 'hex'), 'content_hash', length(f.content_hash),
                    'line_hash', length(f.line_hash)))::text
           FROM route_features f ORDER BY f.id",
    )
    .await;
    let entries = documents("SELECT to_jsonb(m)::text FROM route_memberships m ORDER BY m.feature_id").await;
    let routes = documents(
        "SELECT (to_jsonb(g) || jsonb_build_object('identity_id', g.identity_id IS NOT NULL,
                    'key_hash', length(g.key_hash), 'content_hash', length(g.content_hash)))::text
           FROM route_groups g ORDER BY g.id",
    )
    .await;
    for (at, (id, special)) in [("foot", "HF"), ("ski", "SH"), ("cycle", "1"), ("other", "2")]
        .into_iter()
        .enumerate()
    {
        let row = at + 1;
        let east = 262_000 + at * 1000;
        let ski = |value: &str| (id == "ski").then(|| value.to_owned());
        let hash: String = feature_key("urn:test:full", id)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();

        assert_eq!(
            features[at],
            serde_json::json!({
                "generation_id": generation, "id": row, "identity_hash": hash, "namespace": "urn:test:full",
                "local_id": id, "version": "v7", "family": at, "captured": "2019-05-01",
                "updated": "2024-06-02", "marking": "JA", "signposted": true, "follows": "ST",
                "surface": "2", "width": "3", "traffic": "4", "lit": false, "season": "H",
                "facility_number": "anlegg", "accessibility_id": "uu", "grooming": ski("PM"),
                "ski_tracks": ski("5"), "skating_lane": (id == "ski").then_some(true),
                "cleared_width": ski("6"), "content_hash": 32, "line_hash": 16, "coincident": false,
                "line_source": format!("LINESTRING({east} 6650000,{east} 6650100)"),
            }),
            "{id}"
        );
        assert_eq!(
            entries[at],
            serde_json::json!({
                "generation_id": generation, "feature_id": row, "ordinal": 0, "group_id": row,
                "name": format!("Navn {id}"), "number": format!("n-{id}"), "maintainer": "Eier",
                "special_type": special, "grade": "S", "route_type": "rt", "significance": "N",
                "adaptation": "tilp",
            }),
            "{id}"
        );
        assert_eq!(
            routes[at],
            serde_json::json!({
                "generation_id": generation, "id": row, "identity_id": true, "family": at, "key_hash": 16,
                "maintainer_key": "Eier", "number_key": format!("n-{id}"), "name_key": format!("navn {id}"),
                "is_stretch": false, "content_hash": 32, "feature_count": 1,
                // Staged with nothing to compare with.
                "compared_identity_id": null,
            }),
            "{id}"
        );
    }
    assert_eq!((features.len(), entries.len(), routes.len()), (4, 4, 4));
    assert_eq!(
        documents("SELECT to_jsonb(e)::text FROM route_edges e ORDER BY e.group_id").await,
        (1..=4)
            .map(|row| serde_json::json!({ "generation_id": generation, "group_id": row, "feature_id": row }))
            .collect::<Vec<_>>()
    );
    assert_eq!(
        documents(
            "SELECT (to_jsonb(p) || jsonb_build_object('line', ST_NPoints(p.line)))::text
               FROM route_parts p ORDER BY p.feature_id"
        )
        .await,
        (1..=4)
            .map(|row| serde_json::json!({ "generation_id": generation, "feature_id": row, "part": 0, "line": 2 }))
            .collect::<Vec<_>>()
    );
    let points = documents(
        "SELECT (to_jsonb(p) || jsonb_build_object('identity_hash', length(p.identity_hash),
                    'content_hash', length(p.content_hash), 'position_source', ST_AsText(p.position_source),
                    'position', ST_Equals(p.position, ST_Transform(p.position_source, 4326))))::text
           FROM route_points p",
    )
    .await;
    assert_eq!(
        points,
        [serde_json::json!({
            "generation_id": generation, "id": 1, "identity_hash": 16, "namespace": "urn:test:full",
            "local_id": "point", "version": "v3", "captured": "2018-01-02", "updated": "2023-03-04",
            "facility": "22", "route_info_id": "info-1", "season": "S", "maintainer": "Vert",
            "facility_number": "anlegg-p", "accessibility_id": "uu-p", "content_hash": 32,
            "position_source": "POINT(262005.5 6650005.25)", "position": true,
        })]
    );
}

#[laravel::test]
async fn a_flag_that_says_neither_yes_nor_no_is_counted(_app: Application) -> laravel::Result<()> {
    // One such value in each of the three flags of the ski track, and an empty one that is just missing.
    let gml = everything()
        .replace("<app:skilting>true", "<app:skilting>kanskje")
        .replacen("<app:skilting>kanskje", "<app:skilting> ", 1)
        .replace("<app:skøytetrase>1", "<app:skøytetrase>delvis")
        .replace("<app:belysning>0", "<app:belysning>2");

    let staged = stage_gml(&gml, None).await.expect("a candidate");

    // Three segments say "kanskje", four "2" and the ski track "delvis".
    assert_eq!(staged.unknown_flags, 8);
    assert!(staged.to_string().contains("unknown flags    8"));
    let generation = RouteGeneration::latest().await?.expect("a generation");
    assert_eq!(generation.unknown_flag_count, 8);
    assert_eq!(
        db::query!("SELECT count(*) FROM route_features WHERE signposted IS NULL AND lit IS NULL")
            .scalar::<i64>()
            .await?,
        Some(4)
    );

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Refusals: nothing is left but the attempt
// ---------------------------------------------------------------------------------------------

async fn attempts() -> Vec<(String, Option<String>)> {
    RouteImportAttempt::query()
        .order_by(RouteImportAttempt::id.asc())
        .get()
        .await
        .expect("attempts")
        .into_iter()
        .map(|attempt| (attempt.outcome, attempt.reason))
        .collect()
}

#[laravel::test]
async fn a_publication_that_fails_part_way_leaves_no_generation(_app: Application) {
    let good = staged(&[trail(0, &[route("1", "Turlaget")])]).await;
    // Past the first batch of 4 MiB, so that rows have been written when the file breaks.
    let name: &'static str = "n".repeat(4000).leak();
    let mut trails: Vec<Trail> = (1..1500)
        .map(|at| {
            trail(
                at,
                &[Entry {
                    name,
                    ..route("2", "Turlaget")
                }],
            )
        })
        .collect();
    trails.push(Trail {
        positions: "1 2 3 4".to_owned(),
        ..trail(1500, &[])
    });

    let failure = stage_gml(&publication(&trails), Some(good.generation_id))
        .await
        .expect_err("refused");

    assert_eq!(failure.reason, Reason::CoordinateOutOfExtent);
    assert_eq!(failure.feature, Some(1500));
    for (table, expected) in [
        ("route_generations", 1),
        ("route_features", 1),
        ("route_parts", 1),
        ("route_groups", 1),
        ("route_memberships", 1),
        ("route_identities", 1),
        ("route_changes", 0),
    ] {
        assert_eq!(rows(table).await, expected, "{table}");
    }
    assert_eq!(
        attempts().await,
        [
            ("staged".to_owned(), None),
            ("failed".to_owned(), Some("coordinate_out_of_extent".to_owned())),
        ]
    );
    let latest = RouteGeneration::latest().await.expect("a query").expect("a generation");
    assert_eq!(latest.id.cast_signed(), good.generation_id);
}

#[laravel::test]
async fn a_write_the_database_refuses_stops_the_reader_and_leaves_nothing(_app: Application) {
    // A raw NUL is not XML, but the reader lets it through, and PostgreSQL holds it in no text.
    let entry = Entry {
        name: "secret\0name",
        ..route("1", "Turlaget")
    };

    let failure = stage_gml(&publication(&[trail(0, &[entry])]), None)
        .await
        .expect_err("refused");

    assert_eq!(failure.reason, Reason::Database);
    // PostgreSQL's SQLSTATE for it, and nothing of its message.
    assert_eq!(failure.to_string(), "database (22P05)");
    assert_eq!(rows("route_generations").await, 0);
    assert_eq!(attempts().await[0].0, "failed");
}

#[laravel::test]
async fn a_second_writer_is_told_that_staging_is_busy(_app: Application) -> laravel::Result<()> {
    let mut held = db::default_connection()?.outside_transaction().begin().await?;
    db::query!(held, "SELECT pg_advisory_xact_lock(hashtextextended({SOURCE}, 0))")
        .select()
        .await?;

    let busy = stage_gml(&publication(&[]), None).await;

    held.rollback().await?;
    assert_eq!(busy.expect_err("refused").reason, Reason::Busy);
    assert_eq!(rows("route_generations").await, 0);
    assert_eq!(attempts().await, [("failed".to_owned(), Some("busy".to_owned()))]);
    assert!(stage_gml(&publication(&[]), None).await.is_ok(), "released");

    Ok(())
}

#[laravel::test]
async fn a_baseline_that_is_not_there_is_refused_before_anything_is_fetched(app: Application) {
    // A request would fail the run with a reason of its own.
    let _http = client::fake().prevent_stray_requests();

    app.command("routes:sync --stage-candidate --against 404")
        .await
        .assert_exit_code(1)
        .assert_error_output_contains("routes:sync failed: baseline_missing");

    assert_eq!(
        attempts().await,
        [("failed".to_owned(), Some("baseline_missing".to_owned()))]
    );
    assert_eq!(rows("route_generations").await, 0);
}

#[laravel::test]
async fn an_archive_that_cannot_be_opened_fails_the_attempt(_app: Application) {
    let failure = stage(
        Source::File(PathBuf::from("/no/such/archive.zip")),
        &std::env::temp_dir(),
        Limits::default(),
        None,
    )
    .await
    .expect_err("refused");

    assert_eq!(failure.reason, Reason::Storage);
    assert_eq!(attempts().await, [("failed".to_owned(), Some("storage".to_owned()))]);
}

// ---------------------------------------------------------------------------------------------
// The feed and the command
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn a_fetched_publication_records_what_the_provider_said_of_it(_app: Application) -> laravel::Result<()> {
    let feed = format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?><feed xmlns=\"http://www.w3.org/2005/Atom\">\
         <updated>2026-12-21T13:58Z</updated><entry><category term=\"EPSG:25833\" label=\"x\"/>\
         <link rel=\"alternate\" href=\"{ARCHIVE_URL}\"/><published>2026-12-21T14:58:10+01:00</published>\
         <updated>2026-12-20T06:47:00</updated></entry></feed>"
    );
    let served = |body: Vec<u8>| {
        client::response()
            .header("content-length", &body.len().to_string())
            .body(body)
    };
    let _http = client::fake()
        .with(FEED_URL, served(feed.into_bytes()))
        .with(
            ARCHIVE_URL,
            served(zipped(&publication(&[trail(0, &[route("1", "Turlaget")])]))).header("etag", "\"abc\""),
        )
        .prevent_stray_requests();
    let temporary = std::env::temp_dir().join(format!("route-publication-feed-{}", std::process::id()));

    let staged = stage(Source::National, &temporary, Limits::default(), None)
        .await
        .expect("a candidate");

    let attempt = RouteImportAttempt::find_or_fail(staged.attempt_id.cast_unsigned()).await?;
    assert_eq!(attempt.origin.as_deref(), Some("feed"));
    assert_eq!(attempt.feed_updated.as_deref(), Some("2026-12-21T13:58Z"));
    assert_eq!(attempt.entry_updated.as_deref(), Some("2026-12-20T06:47:00"));
    assert_eq!(attempt.entry_published.as_deref(), Some("2026-12-21T14:58:10+01:00"));
    assert_eq!(attempt.etag.as_deref(), Some("\"abc\""));
    assert!(attempt.downloaded_at.is_some());
    let _ = fs::remove_dir_all(temporary);

    Ok(())
}

#[laravel::test]
async fn the_command_stages_a_candidate_and_prints_counts_only(app: Application) {
    let archive = Archive::new(&publication(&[trail(0, &[route("1", "Turlaget")])]));

    app.command_args(["routes:sync", "--stage-candidate", "--file", archive.path()])
        .await
        .assert_successful()
        .assert_output_contains("Turrutebasen candidate staged. This run published nothing")
        .assert_output_contains("compared with    nothing: no --against <generation>")
        .assert_output_contains("identities to review\n  none")
        .assert_output_contains("unknown flags    0")
        .assert_output_missing("Turlaget")
        .assert_output_missing("Testløypa")
        .assert_output_missing("urn:test");
    assert_eq!(rows("route_generations").await, 1);

    let first = RouteGeneration::latest().await.expect("a query").expect("a generation");
    let against = first.id.to_string();
    let renumbered = Archive::new(&publication(&[trail(0, &[route("2", "Turlaget")])]));
    app.command_args([
        "routes:sync",
        "--stage-candidate",
        "--against",
        &against,
        "--file",
        renumbered.path(),
    ])
    .await
    .assert_successful()
    .assert_output_contains(&format!("compared with    {against}\n"))
    .assert_output_contains("identities to review\n  renumbered                 1")
    .assert_output_missing("Turlaget");
    let second = RouteGeneration::latest().await.expect("a query").expect("a generation");
    assert_eq!(second.baseline_id, Some(first.id));
}

#[laravel::test]
async fn the_command_fails_with_a_reason_and_takes_one_mode(app: Application) {
    let broken = Archive::new("<kml/>");
    app.command_args(["routes:sync", "--stage-candidate", "--file", broken.path()])
        .await
        .assert_exit_code(1)
        .assert_error_output_contains("routes:sync failed: schema_namespace");

    for command in [
        "routes:sync --dry-run --stage-candidate",
        "routes:sync --dry-run --against 1",
    ] {
        app.command(command).await.assert_exit_code(2);
    }
    assert_eq!(rows("route_generations").await, 0);
    assert_eq!(rows("route_import_attempts").await, 1);
}

// ---------------------------------------------------------------------------------------------
// Which pieces are one route (docs/route-catalogue.md, "Which pieces are one route")
// ---------------------------------------------------------------------------------------------

/// An entry under a number and a name. An empty name is none.
fn named(number: &'static str, name: &'static str) -> Entry {
    Entry {
        name,
        ..route(number, "Turlaget")
    }
}

/// A segment through these places, in metres east and north of one point.
fn course(id: u32, places: &[[u32; 2]], entries: &[Entry]) -> Trail {
    let positions: Vec<String> = places
        .iter()
        .map(|[east, north]| format!("{} {}", 262_000 + east, 6_650_000 + north))
        .collect();

    Trail {
        positions: positions.join(" "),
        ..trail(id, entries)
    }
}

/// Every route of a generation: whose it is, its number, its name (`-` without one, `~` a stretch) and its segments.
async fn shape(staged: &Staged) -> Vec<String> {
    let generation = staged.generation_id;

    db::query!(
        "SELECT (g.maintainer_key || ' ' || g.number_key || ' '
                || coalesce(g.name_key, CASE WHEN g.is_stretch THEN '~' ELSE '-' END) || ': '
                || string_agg(f.local_id, ' ' ORDER BY length(f.local_id), f.local_id)) COLLATE \"C\"
           FROM route_groups g
           JOIN route_edges e ON e.generation_id = g.generation_id AND e.group_id = g.id
           JOIN route_features f ON f.generation_id = e.generation_id AND f.id = e.feature_id
          WHERE g.generation_id = {generation}
          GROUP BY g.id, g.maintainer_key, g.number_key, g.name_key, g.is_stretch
          ORDER BY 1"
    )
    .select_as::<String>()
    .await
    .expect("a query")
}

/// The public ids of the routes a segment is on, in the order of their names.
async fn ids_on(staged: &Staged, segment: u32) -> Vec<String> {
    let generation = staged.generation_id;
    let local = format!("s{segment}");

    db::query!(
        "SELECT i.public_id::text
           FROM route_features f
           JOIN route_edges e ON e.generation_id = f.generation_id AND e.feature_id = f.id
           JOIN route_groups g ON g.generation_id = e.generation_id AND g.id = e.group_id
           JOIN route_identities i ON i.id = g.identity_id
          WHERE f.generation_id = {generation} AND f.local_id = {local}
          ORDER BY g.number_key, g.name_key"
    )
    .select_as::<String>()
    .await
    .expect("a query")
}

#[laravel::test]
async fn the_spellings_of_a_maintainer_are_one_route_of_a_real_number_and_two_of_a_made_up_one(_app: Application) {
    let by = |number, maintainer| [route(number, maintainer)];
    let staged = staged(&[
        trail(0, &by("12", "Turlaget")),
        trail(1, &by("12", "Turlaget | Innlandet")),
        trail(2, &by("12", " turlaget |Annet")),
        trail(3, &by("12", "Kommunen")),
        trail(4, &by("F_1", "Turlaget")),
        trail(5, &by("F_1", "Turlaget | Innlandet")),
    ])
    .await;

    assert_eq!(
        shape(&staged).await,
        [
            "Turlaget F_1 testløypa: s4",
            "Turlaget | Innlandet F_1 testløypa: s5",
            "kommunen 12 testløypa: s3",
            "turlaget 12 testløypa: s0 s1 s2",
        ]
    );
}

#[laravel::test]
async fn a_nameless_segment_of_a_real_number_is_of_its_one_name(_app: Application) {
    let staged = staged(&[
        // One name: the number says that the rest is the same route, also twenty kilometres away.
        trail(0, &[named("1", "Nordstien")]),
        trail(1, &[named("1", "")]),
        trail(200, &[named("1", "Ukjent")]),
        // No name: one route, apart or not.
        trail(2, &[named("2", "")]),
        trail(202, &[named("2", "")]),
        // Two names: each a route, and the nameless ground is its own.
        trail(3, &[named("3", "Alfa")]),
        trail(4, &[named("3", "Beta")]),
        trail(5, &[named("3", "")]),
        trail(205, &[named("3", "")]),
    ])
    .await;

    assert_eq!(
        shape(&staged).await,
        [
            "turlaget 1 nordstien: s0 s1 s200",
            "turlaget 2 -: s2 s202",
            "turlaget 3 alfa: s3",
            "turlaget 3 beta: s4",
            "turlaget 3 ~: s205",
            "turlaget 3 ~: s5",
        ]
    );
    assert_eq!((staged.routes, staged.stretches, staged.undecided_entries), (6, 2, 0));
    assert_ne!(ids_on(&staged, 5).await, ids_on(&staged, 205).await);
}

#[laravel::test]
async fn an_entry_without_a_name_beside_two_names_is_of_neither(_app: Application) {
    let staged = staged(&[
        // On two names, so that it is in both.
        trail(0, &[named("3", "Alfa"), named("3", "Beta"), named("3", "")]),
        // Beside one of them, so that it is of that one.
        trail(1, &[named("3", "Alfa"), named("3", "")]),
    ])
    .await;

    assert_eq!(shape(&staged).await, ["turlaget 3 alfa: s0 s1", "turlaget 3 beta: s0"]);
    assert_eq!(staged.undecided_entries, 1);
    let generation = RouteGeneration::latest().await.expect("a query").expect("a generation");
    assert_eq!(generation.incomplete_entry_count, 0, "its key is complete");
}

#[laravel::test]
async fn stretches_are_what_hangs_together_within_thirty_metres(_app: Application) {
    let entry = [named("F_9", "")];
    let trails = [
        course(0, &[[0, 0], [50, 0]], &entry),
        // Touching, 29 m on, and 30 m on.
        course(1, &[[50, 0], [100, 0]], &entry),
        course(2, &[[129, 0], [180, 0]], &entry),
        course(3, &[[210, 0], [250, 0]], &entry),
        // 31 m on: another.
        course(4, &[[281, 0], [305, 0], [330, 0]], &entry),
        // Meets that one in the middle of its line.
        course(5, &[[305, 0], [305, 200]], &entry),
        course(6, &[[0, 1000], [50, 1000]], &entry),
    ];
    let first = staged(&trails).await;
    let expected = [
        "Turlaget F_9 ~: s0 s1 s2 s3",
        "Turlaget F_9 ~: s4 s5",
        "Turlaget F_9 ~: s6",
    ];
    assert_eq!(shape(&first).await, expected);

    // In any order in the file.
    let mut backwards = trails.to_vec();
    backwards.reverse();
    let again = staged(&backwards).await;
    assert_eq!(shape(&again).await, expected);
    assert_eq!((again.changes.clone(), again.questions.clone()), Default::default());
    for segment in 0..7 {
        assert_eq!(
            ids_on(&again, segment).await,
            ids_on(&first, segment).await,
            "{segment}"
        );
    }
}

/// A number with one name, one with two, and one that is made up and has no name.
fn pieces(one: (&'static str, &'static str), alfa: &'static str, stretch: &'static str, on: &[u32]) -> Vec<Trail> {
    let mut trails = vec![
        trail(0, &[named(one.0, one.1)]),
        trail(1, &[named(one.0, one.1)]),
        trail(2, &[named("3", alfa)]),
        trail(3, &[named("3", alfa)]),
        trail(4, &[named("3", "Beta")]),
    ];
    // In a row, each touching the next.
    trails.extend(on.iter().map(|&at| {
        let east = 1000 + at * 50;

        course(10 + at, &[[east, 0], [east + 50, 0]], &[named(stretch, "")])
    }));

    trails
}

/// Five numbers make one route whatever its shape; six make an area's name, and its numbers keep their routes apart.
/// The identity of the one route stays with the most ground, and what came of the others returns to the same ground.
#[laravel::test]
async fn a_name_that_goes_from_five_numbers_to_six_and_back_keeps_each_route_its_identity(_app: Application) {
    // A line of four segments with a spur from each of its three joints, and a segment more at its end.
    let line = |id, number, places: &[[u32; 2]]| course(id, places, &[named(number, "Testvidda")]);
    let mut five = Vec::new();
    for (at, number) in (0..).zip(["F_1", "F_2", "F_3", "F_4"]) {
        five.push(line(80 + at, number, &[[at * 100, 0], [at * 100 + 100, 0]]));
    }
    for at in 1..4 {
        five.push(line(83 + at, "F_5", &[[at * 100, 0], [at * 100, 100]]));
    }
    let mut six = five.clone();
    six.push(line(87, "F_6", &[[400, 0], [500, 0]]));
    let numbers = ["F_1", "F_2", "F_3", "F_4", "F_5", "F_6"];
    let ids = async |staged: &Staged| {
        let mut ids = Vec::new();
        for number in numbers {
            ids.push(public_id(staged, "Turlaget", number).await);
        }

        ids
    };
    let nothing_asked = async |staged: &Staged| {
        assert_eq!(staged.questions, BTreeMap::new());
        assert_eq!(rows("route_identity_questions").await, 0);
    };

    let joined = staged(&five).await;
    let one = public_id(&joined, "Turlaget", "F_1").await.expect("one route");
    assert_eq!(
        shape(&joined).await,
        ["Turlaget F_1 testvidda: s80 s81 s82 s83 s84 s85 s86"]
    );

    let apart = staged(&six).await;
    let each = ids(&apart).await;
    assert_eq!(each[4].as_ref(), Some(&one), "the number with the most of its ground");
    let others: HashSet<String> = [0, 1, 2, 3, 5]
        .map(|at: usize| each[at].clone().expect("a route of its own"))
        .into_iter()
        .collect();
    assert!(others.len() == 5 && !others.contains(&one));
    assert_eq!(tombstones(&apart).await, HashSet::new());
    nothing_asked(&apart).await;

    let again = staged(&five).await;
    assert_eq!(public_id(&again, "Turlaget", "F_1").await, Some(one));
    assert_eq!(tombstones(&again).await, others);
    nothing_asked(&again).await;

    let split = staged(&six).await;
    assert_eq!(ids(&split).await, each);
    assert_eq!(tombstones(&split).await, HashSet::new());
    nothing_asked(&split).await;
}

#[laravel::test]
async fn identities_stay_through_the_changes_a_publication_makes(_app: Application) {
    let base = pieces(("1", "Nordstien"), "Alfa", "F_9", &[0, 1, 2, 3, 4]);
    let first = staged(&base).await;
    let (one, alfa, beta, stretch) = (
        ids_on(&first, 0).await,
        ids_on(&first, 2).await,
        ids_on(&first, 4).await,
        ids_on(&first, 10).await,
    );
    let unchanged = async |staged: &Staged, step: &str| {
        assert_eq!(ids_on(staged, 0).await, one, "{step}");
        assert_eq!(ids_on(staged, 4).await, beta, "{step}");
        assert_eq!(staged.questions, BTreeMap::new(), "{step}");
    };

    let again = staged(&base).await;
    assert_eq!(again.changes, BTreeMap::new());
    unchanged(&again, "the same").await;
    assert_eq!(ids_on(&again, 10).await, stretch);

    let added = staged(&pieces(("1", "Nordstien"), "Alfa", "F_9", &[0, 1, 2, 3, 4, 5])).await;
    unchanged(&added, "a segment added").await;
    assert_eq!(ids_on(&added, 15).await, stretch);

    // The fourth segment goes: the longer part is the route that was, the other a new one.
    let split = staged(&pieces(("1", "Nordstien"), "Alfa", "F_9", &[0, 1, 2, 4, 5])).await;
    unchanged(&split, "a stretch split").await;
    assert_eq!(ids_on(&split, 10).await, stretch);
    assert_ne!(ids_on(&split, 14).await, stretch);

    let joined = staged(&pieces(("1", "Nordstien"), "Alfa", "F_9", &[0, 1, 2, 3, 4, 5])).await;
    unchanged(&joined, "two joined").await;
    assert_eq!(ids_on(&joined, 15).await, stretch);

    let corrected = staged(&pieces(("1", "Nordstigen"), "Alfa 2", "F_9", &[0, 1, 2, 3, 4, 5])).await;
    unchanged(&corrected, "names corrected").await;
    assert_eq!(ids_on(&corrected, 2).await, alfa);

    // A stretch is told by its ground, whatever its number.
    let renumbered = staged(&pieces(("1", "Nordstigen"), "Alfa 2", "F_8", &[0, 1, 2, 3, 4, 5])).await;
    unchanged(&renumbered, "a stretch renumbered").await;
    assert_eq!(ids_on(&renumbered, 10).await, stretch);

    // A route with a key is asked about.
    let renumbered = staged(&pieces(("11", "Nordstigen"), "Alfa 2", "F_8", &[0, 1, 2, 3, 4, 5])).await;
    assert_ne!(ids_on(&renumbered, 0).await, one);
    assert_eq!(renumbered.questions, kinds(&[("renumbered", 1)]));
}

#[laravel::test]
async fn nothing_is_asked_of_a_generation_that_was_told_apart_otherwise(_app: Application) -> laravel::Result<()> {
    let first = staged(&[trail(0, &[route("1", "Turlaget")]), trail(1, &[route("2", "Turlaget")])]).await;
    let old = [ids_on(&first, 0).await, ids_on(&first, 1).await];
    db::query!("UPDATE route_generations SET parser_version = 1")
        .statement()
        .await?;

    // Renumbered and gone, which would be a question and a tombstone.
    let next = [trail(0, &[route("3", "Turlaget")])];
    let second = staged(&next).await;

    assert_eq!(second.baseline_id, Some(first.generation_id));
    assert_eq!(second.questions, BTreeMap::new());
    assert_eq!(tombstones(&second).await, HashSet::new());
    assert!(!old.contains(&ids_on(&second, 0).await));
    let third = staged(&next).await;
    assert_eq!(
        tombstones(&third).await,
        HashSet::new(),
        "nothing of the old comes along"
    );
    assert_eq!(ids_on(&third, 0).await, ids_on(&second, 0).await);

    Ok(())
}

#[laravel::test]
async fn made_up_numbers_of_one_name_that_hang_together_are_one_route(_app: Application) {
    let by = |number| [named(number, "Testrunden")];
    let trails = [
        course(0, &[[0, 0], [100, 0]], &by("F_2")),
        // Thirty metres on under another number, in another spelling, then touching under a third. The last of the
        // three is on two of the numbers at once.
        course(1, &[[130, 0], [200, 0]], &[named("F_3", "TESTRUNDEN")]),
        course(
            2,
            &[[200, 0], [300, 0]],
            &[named("F_1", "Testrunden"), named("F_3", "Testrunden")],
        ),
        // 31 m on: another route.
        course(3, &[[331, 0], [400, 0]], &by("F_4")),
        // Another maintainer and a real number take no part, also where they touch.
        course(
            4,
            &[[100, 0], [100, 100]],
            &[Entry {
                maintainer: "Kommunen",
                ..named("F_5", "Testrunden")
            }],
        ),
        course(5, &[[200, 0], [200, 100]], &by("7")),
    ];
    let expected = [
        "Kommunen F_5 testrunden: s4",
        "Turlaget F_1 testrunden: s0 s1 s2",
        "Turlaget F_4 testrunden: s3",
        "turlaget 7 testrunden: s5",
    ];
    let first = staged(&trails).await;
    assert_eq!(shape(&first).await, expected);
    assert_eq!(first.routes, 4);

    // The key's number is the lowest, from any order of the file, and the same file asks nothing.
    let mut backwards = trails.to_vec();
    backwards.reverse();
    let again = staged(&backwards).await;
    assert_eq!(shape(&again).await, expected);
    assert_eq!((again.changes.clone(), again.questions.clone()), Default::default());

    // Another day's number in the place of the lowest: the identity goes with the ground, and nobody is asked.
    let mut renumbered = trails.to_vec();
    renumbered[2] = course(2, &[[200, 0], [300, 0]], &by("F_9"));
    let next = staged(&renumbered).await;
    assert_eq!(shape(&next).await[1], "Turlaget F_2 testrunden: s0 s1 s2");
    assert_eq!(ids_on(&next, 0).await, ids_on(&first, 0).await);
    assert_eq!(next.questions, BTreeMap::new());

    // A real number is asked about.
    let mut real = renumbered;
    for (at, places) in [
        (0, [[0, 0], [100, 0]]),
        (1, [[130, 0], [200, 0]]),
        (2, [[200, 0], [300, 0]]),
    ] {
        real[at] = course(at.try_into().expect("small"), &places, &by("8"));
    }
    let asked = staged(&real).await;
    assert_eq!(asked.questions, kinds(&[("renumbered", 1)]));
    assert_ne!(ids_on(&asked, 0).await, ids_on(&next, 0).await);
}

#[laravel::test]
async fn a_name_on_many_made_up_numbers_is_one_route_only_where_it_is_plainly_one_trail(_app: Application) {
    // Segments of 100 m, and spurs from where two of them meet.
    let on = |id, number, name, east: u32, north: u32| {
        course(id, &[[east, north], [east + 100, north]], &[named(number, name)])
    };
    let spur = |id, number, name, east: u32, north: u32| {
        course(id, &[[east, north], [east, north + 100]], &[named(number, name)])
    };
    let mut trails = Vec::new();
    // Six numbers end to end: more than five, and one trail by its shape.
    for (at, number) in (0..).zip(["F_1", "F_2", "F_3", "F_4", "F_5", "F_6"]) {
        trails.push(on(at, number, "Testmarka", at * 100, 0));
    }
    // Seven numbers with three places where more than two ends meet: an area's name, and the numbers keep them.
    for (at, number) in (0..).zip(["F_11", "F_12", "F_13", "F_14"]) {
        trails.push(on(10 + at, number, "Testskogen", at * 100, 1000));
    }
    for (at, number) in (1..).zip(["F_15", "F_16", "F_17"]) {
        trails.push(spur(13 + at, number, "Testskogen", at * 100, 1000));
    }
    // The same shape on five numbers.
    for (at, number) in (0..).zip(["F_21", "F_22", "F_21", "F_22"]) {
        trails.push(on(20 + at, number, "Testheia", at * 100, 2000));
    }
    for (at, number) in (1..).zip(["F_23", "F_24", "F_25"]) {
        trails.push(spur(23 + at, number, "Testheia", at * 100, 2000));
    }
    // Six numbers and two branching places.
    for (at, number) in (0..).zip(["F_41", "F_42", "F_43", "F_44"]) {
        trails.push(on(30 + at, number, "Testlia", at * 100, 3000));
    }
    for (at, number) in (1..).zip(["F_45", "F_46"]) {
        trails.push(spur(33 + at, number, "Testlia", at * 100, 3000));
    }
    // Six numbers end to end, with segments without length where three of them meet: no ground, and no branch.
    for (at, number) in (0..).zip(["F_61", "F_62", "F_63", "F_64", "F_65", "F_66"]) {
        trails.push(on(70 + at, number, "Testmyra", at * 100, 8000));
    }
    for (at, number) in (1..4).zip(["F_62", "F_63", "F_64"]) {
        let joint = [at * 100, 8000];
        trails.push(course(76 + at, &[joint, joint], &[named(number, "Testmyra")]));
    }
    // What touches one part of a number's route joins all of it.
    trails.extend([
        on(40, "F_31", "Teststien", 0, 4000),
        on(41, "F_31", "Teststien", 2000, 4000),
        on(42, "F_32", "Teststien", 100, 4000),
    ]);
    // Within one number too, spellings are one; and some words for no name.
    trails.extend([
        on(50, "F_50", "Nordre_stien", 0, 5000),
        on(51, "F_50", "nordre  Stien", 100, 5000),
        on(60, "12", "Mangler", 0, 6000),
        on(61, "13", "ID 1 Ukjent navn", 0, 7000),
    ]);
    let generation = staged(&trails).await;

    assert_eq!(
        shape(&generation).await,
        [
            "Turlaget F_1 testmarka: s0 s1 s2 s3 s4 s5",
            "Turlaget F_11 testskogen: s10",
            "Turlaget F_12 testskogen: s11",
            "Turlaget F_13 testskogen: s12",
            "Turlaget F_14 testskogen: s13",
            "Turlaget F_15 testskogen: s14",
            "Turlaget F_16 testskogen: s15",
            "Turlaget F_17 testskogen: s16",
            "Turlaget F_21 testheia: s20 s21 s22 s23 s24 s25 s26",
            "Turlaget F_31 teststien: s40 s41 s42",
            "Turlaget F_41 testlia: s30 s31 s32 s33 s34 s35",
            "Turlaget F_50 nordre stien: s50 s51",
            "Turlaget F_61 testmyra: s70 s71 s72 s73 s74 s75 s77 s78 s79",
            "turlaget 12 -: s60",
            "turlaget 13 -: s61",
        ]
    );
}
