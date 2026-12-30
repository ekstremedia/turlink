//! Publishing, repeating and rolling back the trail catalogue (`support::route_catalogue::{sync, publish}`,
//! docs/route-catalogue.md "Publication"): one complete generation becomes visible at once, stays when anything goes
//! wrong, and can be taken back.
//!
//! Most tests run in the usual transaction that is never committed. Those about two processes, a killed one and a
//! reader beside a writer need committed rows: each makes a database of its own (`turlink_w14_live_…`) and runs the
//! built program against it.
//!
//! Every publication is made up, and the source is faked: no request leaves the machine.

#[path = "support/trails.rs"]
mod trails;

use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;
use std::process::{Child, Command, Output, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use app::support::route_catalogue::derive::derive;
use app::support::route_catalogue::download::{ARCHIVE_URL, FEED_URL};
use app::support::route_catalogue::draw::Ceilings;
use app::support::route_catalogue::gates::Gates;
use app::support::route_catalogue::lock::RunLock;
use app::support::route_catalogue::outings::{Unfit, lift, store, suspend};
use app::support::route_catalogue::projection::to_longitude_latitude;
use app::support::route_catalogue::publish::{self, Publication, Verdict};
use app::support::route_catalogue::questions::{self, Correction};
use app::support::route_catalogue::review::{Code, Finish, Lapse};
use app::support::route_catalogue::search::ran_out_of_time;
use app::support::route_catalogue::stage::stage;
use app::support::route_catalogue::status::status;
use app::support::route_catalogue::switches::{self, Switch};
use app::support::route_catalogue::sync::{Options, Outcome, Space, sync};
use app::support::route_catalogue::{Limits, Reason, SOURCE, Source, prune};
use laravel::Application;
use laravel::db;
use laravel::http::client;
use laravel::str::Uuid;
use laravel::testing::prelude::*;
use laravel::time::ToSpan;
use rustix::io::Errno;
use rustix::process::{Pid, test_kill_process};
use trails::{CYCLE, FOOT, OTHER, SKI, Trail, on, walk, zipped};

// ---------------------------------------------------------------------------------------------
// Made-up publications
// ---------------------------------------------------------------------------------------------

fn foot(at: u32) -> Trail {
    on(FOOT, at)
}

/// `walks` foot routes (numbers 1 and up) and one route of each other family.
fn catalogue(walks: u32) -> Vec<Trail> {
    let others = [on(SKI, 901), on(CYCLE, 902), on(OTHER, 903)];

    (1..=walks).map(foot).chain(others).collect()
}

/// [`catalogue`] with one route named anew: another file, and nothing to hold it for.
fn renamed(walks: u32, name: &'static str) -> Vec<Trail> {
    let mut trails = catalogue(walks);
    trails[0].name = name;

    trails
}

/// A scratch directory that is removed with the test.
struct Scratch(PathBuf);

impl Scratch {
    fn new() -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let path = std::env::temp_dir().join(format!(
            "route-releases-{}-{}",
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

    fn options(&self, source: Source) -> Options {
        let mut options = Options::new(source, self.0.join("downloads"));
        options.limits = Limits {
            retry_delay: Duration::ZERO,
            ..Limits::default()
        };
        options.min_free_bytes = 0;

        options
    }

    async fn sync(&self, trails: &[Trail]) -> Outcome {
        run(&self.options(Source::File(self.file(trails)))).await
    }

    /// Syncs a first publication and overrides the one reason that holds it.
    async fn publish(&self, trails: &[Trail]) -> i64 {
        let generation = held(self.sync(trails).await, &["first_publication"]);
        by_hand(generation, &["first_publication"]).await;

        generation
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

async fn run(options: &Options) -> Outcome {
    let synced = sync(options, laravel::now().timestamp())
        .await
        .expect("the lock is free");
    synced.pruned.expect("the run prunes");

    synced.outcome.expect("the run ends")
}

/// The candidate of a held run, which is held for exactly these reasons.
fn held(outcome: Outcome, reasons: &[&str]) -> i64 {
    match outcome {
        Outcome::Held { generation_id, holds } => {
            assert_eq!(holds, reasons);

            generation_id
        }
        other => panic!("held for {reasons:?}, not {other:?}"),
    }
}

fn published(outcome: Outcome) -> (i64, i64) {
    match outcome {
        Outcome::Published {
            sequence,
            generation_id,
        } => (sequence, generation_id),
        other => panic!("published, not {other:?}"),
    }
}

async fn verdict(generation: i64, overridden: &[&str]) -> Verdict {
    let overridden: Vec<String> = overridden.iter().map(ToString::to_string).collect();

    publish::publish(
        generation,
        &overridden,
        "ticket 1",
        &Gates::default(),
        laravel::now().timestamp(),
    )
    .await
    .expect("a verdict")
}

async fn by_hand(generation: i64, overridden: &[&str]) -> i64 {
    match verdict(generation, overridden).await {
        Verdict::Published(sequence) => sequence,
        other => panic!("published, not {other:?}"),
    }
}

async fn shown() -> Option<Publication> {
    publish::active(laravel::now().timestamp()).await.expect("a query")
}

async fn generation_shown() -> Option<i64> {
    shown().await.map(|publication| publication.generation_id)
}

async fn count(table: &str) -> i64 {
    db::transaction(async |tx| {
        tx.query(db::AssertSqlSafe(format!("SELECT count(*) FROM {table}")))
            .scalar::<i64>()
            .await
    })
    .await
    .expect("a query")
    .expect("a count")
}

/// The public identity of the route with this number in a generation.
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

/// A review of the foot route at `at`, walked from its first end to its other.
async fn review(generation: i64, at: u32, outing: Option<Uuid>) -> Uuid {
    let trail = foot(at);
    let route = identity(generation, &trail.number).await;
    let document = walk(&trail, route, outing, outing.map(|_| 1));

    store(&document, generation, &Ceilings::default(), laravel::now().timestamp())
        .await
        .unwrap_or_else(|unfit| panic!("stored: {unfit}"))
        .outing
}

/// Rows written in the catalogue's tables since the test began, but for the record of the runs themselves.
async fn written() -> BTreeMap<String, i64> {
    db::query!(
        "SELECT relname::text, n_tup_ins + n_tup_upd + n_tup_del FROM pg_stat_xact_user_tables
          WHERE starts_with(relname, 'route_') AND relname <> 'route_sync_runs'"
    )
    .select()
    .await
    .expect("a query")
    .iter()
    .map(|row| (row.try_get(0).expect("a name"), row.try_get(1).expect("a count")))
    .collect()
}

// ---------------------------------------------------------------------------------------------
// The first publication, and repeating it
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn a_first_publication_waits_until_exactly_its_reason_is_overridden(app: Application) {
    let scratch = Scratch::new();
    let file = scratch.file(&catalogue(3));
    let file = file.to_str().expect("a UTF-8 path");

    app.command_args(["routes:sync", "--file", file])
        .await
        .assert_exit_code(4)
        .assert_output_contains("free for downloads")
        .assert_output_contains("outcome: held")
        .assert_output_contains("held for     first_publication");
    assert_eq!(shown().await, None, "a candidate is nothing to a visitor");

    let generation: i64 = db::query!("SELECT generation_id FROM route_candidates")
        .scalar()
        .await
        .expect("a query")
        .expect("a candidate");
    let generation = generation.to_string();
    for wrong in [
        vec![],
        vec!["--override=first_publication", "--override=withdrawals=1"],
        vec!["--override=activity_drop:walking"],
    ] {
        let mut command = vec!["routes:publish", &generation, "--reference=ticket 1"];
        command.extend(wrong);
        app.command_args(command)
            .await
            .assert_exit_code(4)
            .assert_output_contains("outcome: held");
    }
    app.command_args([
        "routes:publish",
        &generation,
        "--reference= ",
        "--override=first_publication",
    ])
    .await
    .assert_exit_code(1)
    .assert_error_output_contains("reference_invalid");
    assert_eq!(shown().await, None);
    assert_eq!(count("route_publications").await, 0);

    app.command_args([
        "routes:publish",
        &generation,
        "--reference=ticket 1",
        "--override=first_publication",
    ])
    .await
    .assert_successful()
    .assert_output_contains("outcome: published");

    let publication = shown().await.expect("a publication");
    assert_eq!(publication.generation_id.to_string(), generation);
    assert_eq!(publication.attribution, "© Kartverket");
    let recorded: (String, String) = {
        let row = db::query!("SELECT reference, array_to_string(overridden, ' ') FROM route_publications")
            .select_one()
            .await
            .expect("a query")
            .expect("a row");
        (row.try_get(0).expect("text"), row.try_get(1).expect("text"))
    };
    assert_eq!(recorded, ("ticket 1".to_owned(), "first_publication".to_owned()));

    app.command("routes:status")
        .await
        .assert_successful()
        .assert_output_contains("state        published")
        .assert_output_contains("walking      3");
}

#[laravel::test]
async fn the_same_file_again_writes_nothing(app: Application) {
    let scratch = Scratch::new();
    scratch.publish(&catalogue(3)).await;
    let (before, sequence) = (written().await, shown().await.expect("shown").sequence);
    let attempts = count("route_import_attempts").await;

    let file = scratch.file(&catalogue(3));
    app.command_args(["routes:sync", "--file", file.to_str().expect("UTF-8")])
        .await
        .assert_exit_code(3)
        .assert_output_contains("outcome: unchanged");

    assert_eq!(written().await, before, "no row of the catalogue");
    assert_eq!(count("route_import_attempts").await, attempts, "nothing was staged");
    assert_eq!(shown().await.expect("shown").sequence, sequence);
}

#[laravel::test]
async fn a_held_candidate_of_the_same_file_is_not_staged_again(_app: Application) {
    let scratch = Scratch::new();
    let first = held(scratch.sync(&catalogue(3)).await, &["first_publication"]);
    let again = held(scratch.sync(&catalogue(3)).await, &["first_publication"]);

    assert_eq!(first, again);
    assert_eq!(count("route_generations").await, 1);
}

// ---------------------------------------------------------------------------------------------
// The source's validators
// ---------------------------------------------------------------------------------------------

/// Refuses every request that no other fake answers, for as long as it is held. **A dropped fake restores real
/// requests**, so each test that syncs from the national source holds this one from start to end.
fn offline() -> client::HttpFake {
    client::fake().prevent_stray_requests()
}

/// What the faked source has: the national entry's time, and the archive with its names.
fn source(updated: &str, archive: client::Sequence) -> client::HttpFake {
    let entry = format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?><feed xmlns=\"http://www.w3.org/2005/Atom\">\
         <title>Turrutebasen</title><updated>2026-12-21T13:58Z</updated>\
         <entry><category term=\"EPSG:25833\" label=\"x\"/>\
         <content type=\"html\">Se &lt;a href=\"{ARCHIVE_URL}\"&gt;her&lt;\\a&gt;</content>\
         <id>{ARCHIVE_URL}_x</id><link rel=\"alternate\" href=\"{ARCHIVE_URL}\"/>\
         <published>2026-12-21T14:58:10+01:00</published><updated>{updated}</updated></entry></feed>"
    );

    client::fake()
        .with(FEED_URL, served(entry.into_bytes()))
        .with(ARCHIVE_URL, archive)
        .prevent_stray_requests()
}

fn served(body: Vec<u8>) -> client::FakeResponse {
    client::response()
        .header("content-length", &body.len().to_string())
        .body(body)
}

fn file_called(trails: &[Trail], etag: &str) -> client::Sequence {
    client::sequence().push(
        served(zipped(trails))
            .header("etag", etag)
            .header("last-modified", "Sun, 20 Dec 2026 05:47:00 GMT"),
    )
}

/// The `if-none-match` of each request for the archive.
fn asked_with(http: &client::HttpFake) -> Vec<Option<String>> {
    http.recorded()
        .iter()
        .filter(|(request, _)| request.url() == ARCHIVE_URL)
        .map(|(request, _)| request.header("if-none-match").map(str::to_owned))
        .collect()
}

async fn validators() -> (String, String) {
    let row = db::query!("SELECT etag, entry_updated FROM route_source_state")
        .select_one()
        .await
        .expect("a query")
        .expect("accepted");

    (row.try_get(0).expect("text"), row.try_get(1).expect("text"))
}

const MONDAY: &str = "2026-12-14T06:00:00";
const TUESDAY: &str = "2026-12-15T06:00:00";
const WEDNESDAY: &str = "2026-12-16T06:00:00";

/// Publishes from the faked source, as Tuesday's file under the name `"a"`.
async fn published_from_source(scratch: &Scratch) {
    let _first = source(TUESDAY, file_called(&catalogue(3), "\"a\""));
    let generation = held(run(&scratch.options(Source::National)).await, &["first_publication"]);
    // A held run accepts nothing: the next one asks for the whole file again.
    assert_eq!(count("route_source_state").await, 0);
    by_hand(generation, &["first_publication"]).await;
    let http = source(TUESDAY, file_called(&catalogue(3), "\"a\""));
    assert_eq!(run(&scratch.options(Source::National)).await, Outcome::Unchanged);
    assert_eq!(asked_with(&http), [None]);
    assert_eq!(validators().await, ("\"a\"".to_owned(), TUESDAY.to_owned()));
}

#[laravel::test]
async fn an_unmodified_answer_for_the_same_entry_is_unchanged_and_writes_nothing(_app: Application) {
    let _offline = offline();
    let scratch = Scratch::new();
    published_from_source(&scratch).await;
    let before = written().await;

    let http = source(TUESDAY, client::sequence().push(304));
    assert_eq!(run(&scratch.options(Source::National)).await, Outcome::Unchanged);

    assert_eq!(asked_with(&http), [Some("\"a\"".to_owned())]);
    assert_eq!(written().await, before);
}

#[laravel::test]
async fn the_file_is_compared_when_the_entry_and_the_archive_disagree(_app: Application) {
    let _offline = offline();
    let scratch = Scratch::new();
    published_from_source(&scratch).await;
    let options = scratch.options(Source::National);

    // A newer time, and the old bytes under the old name: an archive that has not caught up with its feed.
    let http = source(WEDNESDAY, file_called(&catalogue(3), "\"a\""));
    assert_eq!(run(&options).await, Outcome::Unchanged);
    assert_eq!(
        asked_with(&http),
        [None],
        "the names are not asked with when the entry differs"
    );
    assert_eq!(validators().await, ("\"a\"".to_owned(), WEDNESDAY.to_owned()));

    // The same entry, and the file has arrived since.
    let http = source(WEDNESDAY, file_called(&renamed(3, "Stien"), "\"b\""));
    published(run(&options).await);
    assert_eq!(asked_with(&http), [Some("\"a\"".to_owned())]);
    assert_eq!(validators().await, ("\"b\"".to_owned(), WEDNESDAY.to_owned()));

    // The same bytes under a new name.
    let publications = count("route_publications").await;
    let _renamed = source(WEDNESDAY, file_called(&renamed(3, "Stien"), "\"c\""));
    assert_eq!(run(&options).await, Outcome::Unchanged);
    assert_eq!(count("route_publications").await, publications);
    assert_eq!(validators().await.0, "\"c\"");
}

#[laravel::test]
async fn without_both_names_the_whole_file_is_compared(_app: Application) {
    let _offline = offline();
    let scratch = Scratch::new();
    published_from_source(&scratch).await;
    let options = scratch.options(Source::National);
    // An answer with no `last-modified`.
    let unnamed = client::sequence().push(served(zipped(&catalogue(3))).header("etag", "\"d\""));
    let _unnamed = source(WEDNESDAY, unnamed);
    assert_eq!(run(&options).await, Outcome::Unchanged);

    let http = source(WEDNESDAY, file_called(&catalogue(3), "\"e\""));
    assert_eq!(run(&options).await, Outcome::Unchanged);

    assert_eq!(asked_with(&http), [None]);
}

#[laravel::test]
async fn an_older_publication_is_held_and_leaves_the_names_as_they_were(_app: Application) {
    let _offline = offline();
    let scratch = Scratch::new();
    published_from_source(&scratch).await;
    let active = generation_shown().await;

    let _older = source(MONDAY, file_called(&renamed(3, "Gammel"), "\"old\""));
    held(run(&scratch.options(Source::National)).await, &["older_publication"]);

    assert_eq!(generation_shown().await, active);
    assert_eq!(validators().await, ("\"a\"".to_owned(), TUESDAY.to_owned()));
}

#[laravel::test]
async fn a_failed_run_changes_nothing_and_is_told_apart(app: Application) {
    let _offline = offline();
    let scratch = Scratch::new();
    published_from_source(&scratch).await;
    let active = generation_shown().await;
    let cut = client::sequence().push(client::response().header("content-length", "1000").body("short"));
    let _cut = source(WEDNESDAY, cut.when_empty(503));

    app.command("routes:sync")
        .await
        .assert_exit_code(1)
        .assert_output_contains("outcome: failed");

    assert_eq!(generation_shown().await, active);
    assert_eq!(validators().await, ("\"a\"".to_owned(), TUESDAY.to_owned()));
}

#[laravel::test]
async fn a_run_stops_before_it_asks_when_the_disk_is_too_full(_app: Application) {
    let scratch = Scratch::new();
    let http = client::fake().prevent_stray_requests();
    let mut options = scratch.options(Source::National);
    options.min_free_bytes = u64::MAX;

    let synced = sync(&options, laravel::now().timestamp())
        .await
        .expect("the lock is free");

    assert_eq!(synced.outcome.expect_err("no room").reason, Reason::LowDisk);
    http.assert_nothing_sent();
}

// ---------------------------------------------------------------------------------------------
// Held and refused
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn a_mass_disappearance_is_held_and_nothing_public_changes(_app: Application) {
    let scratch = Scratch::new();
    scratch.publish(&catalogue(40)).await;
    let (sequence, active) = {
        let publication = shown().await.expect("shown");
        (publication.sequence, publication.generation_id)
    };

    let generation = held(
        scratch.sync(&catalogue(18)).await,
        &["activity_drop:walking", "withdrawals=22"],
    );
    assert_eq!(shown().await.expect("shown").sequence, sequence);
    assert_eq!(generation_shown().await, Some(active));

    // One reason of two, and one too many.
    for wrong in [
        &["activity_drop:walking"][..],
        &["activity_drop:walking", "withdrawals=22", "older_publication"],
        &["activity_drop:walking", "withdrawals=21"],
    ] {
        assert!(
            matches!(verdict(generation, wrong).await, Verdict::Held { .. }),
            "{wrong:?}"
        );
    }
    assert_eq!(generation_shown().await, Some(active));

    by_hand(generation, &["withdrawals=22", "activity_drop:walking"]).await;
    assert_eq!(generation_shown().await, Some(generation));
}

#[laravel::test]
async fn a_tenth_of_an_activity_may_go_and_no_more(_app: Application) {
    let scratch = Scratch::new();
    scratch.publish(&catalogue(30)).await;

    published(scratch.sync(&catalogue(27)).await);
    held(scratch.sync(&catalogue(23)).await, &["activity_drop:walking"]);
}

#[laravel::test]
async fn a_region_that_loses_its_line_is_held(_app: Application) {
    let scratch = Scratch::new();
    let mut both = catalogue(10);
    both.extend((11..=14).map(|at| Trail {
        north: 7_250_000,
        ..foot(at)
    }));
    scratch.publish(&both).await;
    let mut options = scratch.options(Source::File(scratch.file(&catalogue(10))));
    // The made-up trails are metres long, not kilometres.
    options.gates = Gates {
        region_floor_m: 100.0,
        ..Gates::default()
    };

    held(run(&options).await, &["region_drop:2E72N"]);
}

#[laravel::test]
async fn an_incomplete_candidate_is_refused_whatever_is_said(app: Application) {
    let scratch = Scratch::new();
    scratch.publish(&catalogue(3)).await;
    let active = generation_shown().await;
    let without_cycling: Vec<Trail> = catalogue(3).into_iter().filter(|trail| trail.family != CYCLE).collect();

    let file = scratch.file(&without_cycling);
    app.command_args(["routes:sync", "--file", file.to_str().expect("UTF-8")])
        .await
        .assert_exit_code(1)
        .assert_output_contains("outcome: refused")
        .assert_output_contains("refused for  family_missing:cycle");
    assert_eq!(generation_shown().await, active);

    // The run removed it; staged by hand, it is refused also with every other reason overridden.
    let candidate = stage_by_hand(&scratch, &without_cycling, active).await;
    match verdict(candidate, &["memberships_drop:cycle"]).await {
        Verdict::Refused(refusals) => assert_eq!(refusals, ["family_missing:cycle"]),
        other => panic!("refused, not {other:?}"),
    }
    assert_eq!(generation_shown().await, active);
}

#[laravel::test]
async fn a_rejected_feature_refuses_the_candidate(_app: Application) {
    let scratch = Scratch::new();
    let mut trails = catalogue(3);
    trails.push(Trail {
        broken: true,
        ..foot(4)
    });

    match scratch.sync(&trails).await {
        Outcome::Refused { refusals, .. } => assert_eq!(refusals, ["incomplete_parse"]),
        other => panic!("refused, not {other:?}"),
    }
    assert_eq!(shown().await, None);
}

#[laravel::test]
async fn a_candidate_without_previews_or_drawn_by_other_rules_is_refused(_app: Application) {
    let scratch = Scratch::new();
    scratch.publish(&catalogue(3)).await;
    let candidate = stage_by_hand(&scratch, &renamed(3, "Ny"), generation_shown().await).await;

    db::query!("DELETE FROM route_previews WHERE generation_id = {candidate}")
        .delete()
        .await
        .expect("removed");
    assert_eq!(
        verdict(candidate, &[]).await,
        Verdict::Refused(vec!["previews_missing".to_owned()])
    );

    db::query!("UPDATE route_derivations SET version = 0 WHERE generation_id = {candidate}")
        .update()
        .await
        .expect("changed");
    assert_eq!(
        verdict(candidate, &[]).await,
        Verdict::Refused(vec!["not_derived".to_owned()])
    );
}

#[laravel::test]
async fn an_empty_candidate_or_one_that_has_lost_an_identity_is_refused(_app: Application) {
    let scratch = Scratch::new();
    scratch.publish(&catalogue(3)).await;
    let candidate = stage_by_hand(&scratch, &catalogue(2), generation_shown().await).await;
    let refused = |reason: &str| Verdict::Refused(vec![reason.to_owned()]);

    // The third walk is gone: without its tombstone nothing knows it any more.
    db::query!("DELETE FROM route_tombstones WHERE generation_id = {candidate}")
        .delete()
        .await
        .expect("removed");
    assert_eq!(verdict(candidate, &[]).await, refused("identities_unknown"));

    let candidate = stage_by_hand(&scratch, &renamed(3, "Ny"), generation_shown().await).await;
    db::query!("DELETE FROM route_summaries WHERE generation_id = {candidate}")
        .delete()
        .await
        .expect("removed");
    assert_eq!(verdict(candidate, &[]).await, refused("catalogue_empty"));
}

/// The same ground with neither a name nor a number of its maintainer's: a path, which is drawn and never found.
fn path_of(trail: &Trail) -> Trail {
    Trail {
        number: format!("F_{}", trail.number),
        name: "",
        ..trail.clone()
    }
}

#[laravel::test]
async fn paths_are_not_counted_as_routes_by_the_gates(_app: Application) {
    let scratch = Scratch::new();
    scratch.publish(&catalogue(20)).await;

    // Three of twenty walks lose what they are found by and keep their ground.
    let mut nameless = catalogue(20);
    for trail in &mut nameless[..3] {
        *trail = path_of(trail);
    }
    held(scratch.sync(&nameless).await, &["activity_drop:walking"]);

    // A catalogue of paths alone, of every family, has nothing to find.
    let paths: Vec<Trail> = catalogue(3).iter().map(path_of).collect();
    let candidate = stage_by_hand(&scratch, &paths, generation_shown().await).await;
    assert_eq!(
        verdict(candidate, &[]).await,
        Verdict::Refused(vec!["catalogue_empty".to_owned()])
    );
}

#[laravel::test]
async fn a_family_that_loses_its_memberships_is_held(_app: Application) {
    let scratch = Scratch::new();
    scratch.publish(&catalogue(10)).await;
    let mut options = scratch.options(Source::File(scratch.file(&catalogue(8))));
    // Ten made-up segments stand for a hundred.
    options.gates = Gates {
        memberships_floor: 10,
        ..Gates::default()
    };

    held(run(&options).await, &["memberships_drop:foot"]);
}

/// Stages and derives, as `routes:sync --stage-candidate --against` does.
async fn stage_by_hand(scratch: &Scratch, trails: &[Trail], baseline: Option<i64>) -> i64 {
    let staged = stage(
        Source::File(scratch.file(trails)),
        &scratch.0.join("downloads"),
        Limits::default(),
        baseline,
    )
    .await
    .expect("staged");
    derive(staged.generation_id, Ceilings::default())
        .await
        .expect("derived");

    staged.generation_id
}

/// The share of a column's values that are empty as the planner knows it, or `None` when it has not looked.
async fn empty_share(table: &str, column: &str) -> Option<f64> {
    db::query!(
        "SELECT null_frac::float8 FROM pg_stats
          WHERE schemaname = current_schema() AND tablename = {table} AND attname = {column}"
    )
    .scalar::<f64>()
    .await
    .expect("a query")
}

/// A search, a preview and a whole line join these by these columns. A plan made from statistics older than a table's
/// last large write takes it to hold next to nothing there, and goes through one table once for each row of another.
#[laravel::test]
async fn what_a_visitor_reads_is_analyzed_when_it_is_published(app: Application) {
    let scratch = Scratch::new();
    let generation = stage_by_hand(&scratch, &catalogue(3), None).await.to_string();
    app.command_args([
        "routes:publish",
        &generation,
        "--reference=test",
        "--override=first_publication",
    ])
    .await
    .assert_exit_code(0);

    for (table, column) in [
        ("route_features", "id"),
        ("route_parts", "feature_id"),
        ("route_edges", "group_id"),
        // Filled in after the rest of its row, when it is known which route each is.
        ("route_groups", "identity_id"),
        ("route_identities", "public_id"),
        ("route_summaries", "group_id"),
        ("route_names", "group_id"),
        ("route_previews", "group_id"),
    ] {
        assert_eq!(empty_share(table, column).await, Some(0.0), "{table}.{column}");
    }
}

#[laravel::test]
async fn identity_questions_hold_and_an_answer_after_staging_holds_again(app: Application) {
    let scratch = Scratch::new();
    let first = scratch.publish(&catalogue(5)).await;
    let known = identity(first, "5").await;
    let mut reused = catalogue(5);
    // Number 5, on other ground: the same route, or another one with its number?
    reused[4] = Trail {
        id: "moved".to_owned(),
        north: 6_700_000,
        ..foot(5)
    };

    let candidate = held(scratch.sync(&reused).await, &["identity_questions=1"]);
    let asked = questions::questions(candidate).await.expect("a query");
    assert_eq!(asked.len(), 1);
    assert_eq!(asked[0].identity, known);
    app.command(&format!("routes:questions {candidate}"))
        .await
        .assert_successful()
        .assert_output_contains("waiting      1");
    app.command(&format!("routes:answer {} yes --reference=call", asked[0].id))
        .await
        .assert_successful();

    // The candidate was staged before the answer, so what was to be overridden no longer is all there is.
    match verdict(candidate, &["identity_questions=1"]).await {
        Verdict::Held { holds, .. } => {
            assert_eq!(holds, ["yes_not_applied=1", "answers_after_staging=1"]);
        }
        other => panic!("held, not {other:?}"),
    }
    assert_eq!(generation_shown().await, Some(first));

    let (_, generation) = published(scratch.sync(&reused).await);
    assert_ne!(generation, candidate, "staged again, with the answer");
    assert_eq!(identity(generation, "5").await, known);
}

#[laravel::test]
async fn a_corrected_identity_applies_to_the_next_candidate(app: Application) {
    let scratch = Scratch::new();
    let first = scratch.publish(&catalogue(3)).await;
    let wrong = identity(first, "2").await;

    app.command(&format!("routes:correct {wrong} --own --reference=report"))
        .await
        .assert_successful();
    assert_eq!(identity(first, "2").await, wrong, "no generation changes");

    // The file is the same, and there is something to apply.
    let second = publish_corrected(&scratch, &catalogue(3), 1).await;
    let own = identity(second, "2").await;
    assert_ne!(own, wrong);
    assert_eq!(scratch.sync(&catalogue(3)).await, Outcome::Unchanged);

    // And back: that route is the identity it had.
    questions::correct(own, Correction::Is(wrong), "report")
        .await
        .expect("corrected");
    let third = publish_corrected(&scratch, &catalogue(3), 1).await;
    assert_eq!(identity(third, "2").await, wrong);

    let refused = questions::correct(wrong, Correction::Is(wrong), "report").await;
    assert_eq!(refused.expect_err("nothing to say").reason, Reason::IdentityUnchanged);
    let refused = questions::correct(Uuid::new_v4(), Correction::Own, "report").await;
    assert_eq!(refused.expect_err("no route").reason, Reason::RouteMissing);
    let refused = questions::correct(wrong, Correction::Is(Uuid::new_v4()), "report").await;
    assert_eq!(refused.expect_err("never published").reason, Reason::IdentityMissing);
    let refused = questions::answer(i64::MAX, true, "report").await;
    assert_eq!(refused.expect_err("never asked").reason, Reason::QuestionMissing);
}

#[laravel::test]
async fn of_two_corrections_that_claim_one_identity_the_earlier_is_told_as_not_followed(app: Application) {
    let scratch = Scratch::new();
    let first = scratch.publish(&catalogue(3)).await;
    let [claimed, two, three_] = three(first).await;
    // One identity for two routes: the later word wins, and the earlier is not followed.
    for route in [two, three_] {
        corrected(route, Correction::Is(claimed)).await;
    }

    held(scratch.sync(&catalogue(3)).await, &["corrections=2"]);

    assert_eq!(generation_shown().await, Some(first));
    app.command("routes:status")
        .await
        .assert_output_contains(&format!("route {three_} is {claimed}: here it is {claimed}, followed"))
        .assert_output_contains(&format!(
            "route {two} is {claimed}: here it is {two}, not followed, something said later goes before it"
        ));
}

// ---------------------------------------------------------------------------------------------
// Reviews
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn a_change_of_reviews_alone_publishes_the_active_generation_again(_app: Application) {
    let scratch = Scratch::new();
    let generation = scratch.publish(&catalogue(3)).await;
    let before = shown().await.expect("shown");
    assert!(before.reviews.is_empty());
    let outing = review(generation, 2, None).await;
    assert!(
        shown().await.expect("shown").reviews.is_empty(),
        "a stored review is not published"
    );
    let attempts = count("route_import_attempts").await;

    let (sequence, again) = published(scratch.sync(&catalogue(3)).await);

    assert_eq!(again, generation);
    assert!(sequence > before.sequence);
    assert_eq!(count("route_import_attempts").await, attempts, "nothing staged");
    assert_eq!(count("route_derivations").await, 1);
    let publication = shown().await.expect("shown");
    assert_eq!(publication.reviews.len(), 1);
    assert_eq!(publication.reviews[0].outing, outing);
    assert_eq!(publication.reviews[0].eligibility, Ok(()));
    assert_eq!(scratch.sync(&catalogue(3)).await, Outcome::Unchanged);

    // Read live: nothing is published for it.
    suspend(outing, "call").await.expect("suspended");
    let publication = shown().await.expect("shown");
    assert_eq!(publication.sequence, sequence);
    assert_eq!(publication.reviews[0].eligibility, Err(Lapse::Suspended));

    let long_after = laravel::now().timestamp() + std::time::Duration::from_secs(400 * 24 * 3600);
    let publication = publish::active(long_after).await.expect("a query").expect("shown");
    assert_eq!(publication.reviews[0].eligibility, Err(Lapse::Suspended));
}

#[laravel::test]
async fn a_held_candidate_does_not_hold_back_a_change_of_reviews(_app: Application) {
    let scratch = Scratch::new();
    let generation = scratch.publish(&catalogue(30)).await;
    review(generation, 2, None).await;

    // The source has a file that is held, for as long as nobody has looked at it.
    held(scratch.sync(&catalogue(20)).await, &["activity_drop:walking"]);

    let publication = shown().await.expect("shown");
    assert_eq!(publication.generation_id, generation);
    assert_eq!(publication.reviews.len(), 1);
}

#[laravel::test]
async fn a_review_that_runs_out_is_read_live(_app: Application) {
    let scratch = Scratch::new();
    let generation = scratch.publish(&catalogue(3)).await;
    review(generation, 2, None).await;
    published(scratch.sync(&catalogue(3)).await);

    let long_after = laravel::now().timestamp() + std::time::Duration::from_secs(400 * 24 * 3600);
    let publication = publish::active(long_after).await.expect("a query").expect("shown");

    assert_eq!(publication.reviews[0].eligibility, Err(Lapse::Expired));
}

#[laravel::test]
async fn a_candidate_that_loses_a_followable_outing_is_held(_app: Application) {
    let scratch = Scratch::new();
    let generation = scratch.publish(&catalogue(3)).await;
    let outing = review(generation, 2, None).await;
    published(scratch.sync(&catalogue(3)).await);
    let mut moved = catalogue(3);
    // The same segment, drawn elsewhere: what was reviewed is not there any more.
    moved[1].north += 3;

    let candidate = held(scratch.sync(&moved).await, &[&format!("review_lost:{outing}")]);

    assert_ne!(generation_shown().await, Some(candidate));
}

// ---------------------------------------------------------------------------------------------
// Rollback, closing and pruning
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn a_rollback_shows_the_previous_good_generation_and_holds_it(app: Application) {
    let scratch = Scratch::new();
    let first = scratch.publish(&catalogue(3)).await;
    app.command("routes:rollback --reference=call")
        .await
        .assert_exit_code(1)
        .assert_error_output_contains("nothing_to_roll_back_to");
    app.command("routes:resume --reference=call")
        .await
        .assert_exit_code(1)
        .assert_error_output_contains("not_pinned");
    let (sequence, second) = published(scratch.sync(&renamed(3, "Ny")).await);

    app.command("routes:rollback --reference=call")
        .await
        .assert_successful()
        .assert_output_contains("pinned");

    let publication = shown().await.expect("shown");
    assert_eq!(publication.generation_id, first);
    assert!(publication.sequence > sequence, "a rollback is a new sequence");

    // The source still has the second file, and then a third: neither is published.
    let attempts = count("route_import_attempts").await;
    let outcome = scratch.sync(&renamed(3, "Ny")).await;
    assert_eq!(
        outcome,
        Outcome::Pinned {
            generation_id: Some(second),
            holds: Vec::new()
        }
    );
    assert_eq!(count("route_import_attempts").await, attempts, "it is there already");
    assert_eq!(
        generations().await,
        [first, second],
        "the candidate it tells of is kept"
    );
    let file = scratch.file(&renamed(3, "Enda nyere"));
    app.command_args(["routes:sync", "--file", file.to_str().expect("UTF-8")])
        .await
        .assert_exit_code(5)
        .assert_output_contains("outcome: pinned");
    assert_eq!(generation_shown().await, Some(first));
    let newest = *generations().await.last().expect("the candidate");
    assert!(matches!(verdict(newest, &[]).await, Verdict::Pinned { .. }));
    assert_eq!(generation_shown().await, Some(first));

    app.command("routes:resume --reference=call").await.assert_successful();
    assert_eq!(generation_shown().await, Some(first), "a resume shows nothing new");
    let (_, third) = published(scratch.sync(&renamed(3, "Enda nyere")).await);
    assert!(third > second);
}

#[laravel::test]
async fn what_was_rolled_back_from_is_shown_again_without_staging_it_again(_app: Application) {
    let scratch = Scratch::new();
    scratch.publish(&catalogue(3)).await;
    let (_, second) = published(scratch.sync(&renamed(3, "Ny")).await);
    publish::rollback("call").await.expect("rolled back");
    prune::prune().await.expect("pruned");
    publish::resume("call").await.expect("resumed");
    let attempts = count("route_import_attempts").await;

    let (_, again) = published(scratch.sync(&renamed(3, "Ny")).await);

    assert_eq!(again, second);
    assert_eq!(count("route_import_attempts").await, attempts);
}

#[laravel::test]
async fn a_pin_holds_back_a_change_of_reviews_too(_app: Application) {
    let scratch = Scratch::new();
    let first = scratch.publish(&catalogue(3)).await;
    published(scratch.sync(&renamed(3, "Ny")).await);
    publish::rollback("call").await.expect("rolled back");
    let sequence = shown().await.expect("shown").sequence;
    review(first, 2, None).await;

    let outcome = scratch.sync(&catalogue(3)).await;

    assert!(matches!(outcome, Outcome::Pinned { .. }), "{outcome:?}");
    let publication = shown().await.expect("shown");
    assert_eq!(publication.sequence, sequence);
    assert!(publication.reviews.is_empty());
}

#[laravel::test]
async fn a_rollback_leaves_out_a_review_that_was_corrected(_app: Application) {
    let scratch = Scratch::new();
    let first = scratch.publish(&catalogue(3)).await;
    let outing = review(first, 2, None).await;
    published(scratch.sync(&catalogue(3)).await);
    published(scratch.sync(&renamed(3, "Ny")).await);
    let second = generation_shown().await.expect("shown");

    publish::rollback("call").await.expect("rolled back");
    assert_eq!(shown().await.expect("shown").reviews.len(), 1, "with its reviews");

    publish::resume("call").await.expect("resumed");
    published(scratch.sync(&renamed(3, "Ny")).await);
    review(second, 2, Some(outing)).await;
    published(scratch.sync(&renamed(3, "Ny")).await);
    publish::rollback("call").await.expect("rolled back");

    assert!(
        shown().await.expect("shown").reviews.is_empty(),
        "the old version is not served again"
    );
}

#[laravel::test]
async fn an_older_rule_is_rolled_back_to_only_when_it_can_be_read(_app: Application) {
    let scratch = Scratch::new();
    scratch.publish(&catalogue(3)).await;
    published(scratch.sync(&renamed(3, "Ny")).await);
    // As if the first had been made by other rules; the table refuses it outside this test.
    db::query!("ALTER TABLE route_publications DISABLE TRIGGER kept")
        .statement()
        .await
        .expect("disabled");
    db::query!(
        "UPDATE route_publications SET derivation_version = 0 WHERE id = (SELECT min(id) FROM route_publications)"
    )
    .update()
    .await
    .expect("changed");

    let refused = publish::rollback("call").await.expect_err("not readable");

    assert_eq!(refused.reason, Reason::UnreadableVersion);
    db::query!("UPDATE route_publications SET derivation_version = 0")
        .update()
        .await
        .expect("changed");
    assert_eq!(shown().await, None, "nor is it served");
}

#[laravel::test]
async fn a_published_generation_is_never_derived_again(_app: Application) {
    let scratch = Scratch::new();
    let first = scratch.publish(&catalogue(3)).await;
    published(scratch.sync(&renamed(3, "Ny")).await);
    let drawn = count("route_summaries").await;
    // As after a change of the rules.
    db::query!("UPDATE route_derivations SET version = 0")
        .update()
        .await
        .expect("changed");

    let refused = derive(first, Ceilings::default()).await.expect_err("refused");

    assert_eq!(refused.reason, Reason::PublishedGeneration);
    assert_eq!(count("route_summaries").await, drawn);
}

#[laravel::test]
async fn publications_are_only_added(_app: Application) {
    let scratch = Scratch::new();
    scratch.publish(&catalogue(3)).await;

    for statement in [
        "UPDATE route_publications SET reference = 'other'",
        "DELETE FROM route_publications",
    ] {
        let refused = db::transaction(async |tx| {
            tx.query(statement).statement().await?;
            Ok(())
        })
        .await;

        assert!(refused.is_err(), "{statement}");
    }
}

#[laravel::test]
async fn closing_takes_everything_out_of_view_until_it_is_reopened(app: Application) {
    let scratch = Scratch::new();
    let first = scratch.publish(&catalogue(3)).await;
    published(scratch.sync(&renamed(3, "Ny")).await);
    let before = shown().await.expect("shown");
    let generations = count("route_generations").await;

    app.command("routes:reopen --reference=call")
        .await
        .assert_exit_code(1)
        .assert_error_output_contains("not_closed");
    app.command("routes:close --reference=licence")
        .await
        .assert_successful();

    assert_eq!(shown().await, None);
    assert_eq!(count("route_generations").await, generations, "nothing is deleted");
    let http = client::fake().prevent_stray_requests();
    app.command("routes:sync")
        .await
        .assert_exit_code(6)
        .assert_output_contains("outcome: closed");
    http.assert_nothing_sent();
    app.command("routes:rollback --reference=call")
        .await
        .assert_exit_code(6);
    assert!(matches!(verdict(first, &[]).await, Verdict::Closed));
    assert_eq!(shown().await, None);
    app.command("routes:status")
        .await
        .assert_output_contains("state        closed");

    app.command("routes:reopen --reference=call").await.assert_successful();
    let after = shown().await.expect("shown");
    assert_eq!(after.generation_id, before.generation_id);
    assert!(after.sequence > before.sequence);
}

#[laravel::test]
async fn a_catalogue_closed_before_anything_was_published_stays_closed(_app: Application) {
    let scratch = Scratch::new();
    publish::close("licence").await.expect("closed");

    assert_eq!(scratch.sync(&catalogue(3)).await, Outcome::Closed);
    assert_eq!(count("route_generations").await, 0);
}

async fn generations() -> Vec<i64> {
    db::query!("SELECT id FROM route_generations ORDER BY id")
        .select_as::<i64>()
        .await
        .expect("a query")
}

/// Found by the walk: the run told of a candidate, with what a person is to look at, and removed it at once, for a
/// newer one that a person had staged by hand and tried to publish.
#[laravel::test]
async fn what_a_run_has_just_held_is_not_pruned_for_a_newer_candidate_staged_by_hand(_app: Application) {
    let scratch = Scratch::new();
    let first = scratch.publish(&catalogue(3)).await;
    corrected(identity(first, "2").await, Correction::Own).await;
    let waiting = held(scratch.sync(&catalogue(3)).await, &["corrections=1"]);
    let apart = stage_by_hand(&scratch, &renamed(3, "Ny"), Some(first)).await;
    assert!(matches!(verdict(apart, &[]).await, Verdict::Held { .. }));

    let again = held(scratch.sync(&catalogue(3)).await, &["corrections=1"]);

    assert_eq!(again, waiting);
    assert_eq!(generations().await, [first, waiting, apart]);
}

#[laravel::test]
async fn pruning_keeps_what_is_shown_the_one_before_and_the_held_candidate(app: Application) {
    let scratch = Scratch::new();
    let first = scratch.publish(&catalogue(30)).await;
    let (_, second) = published(scratch.sync(&renamed(30, "To")).await);
    let (_, third) = published(scratch.sync(&renamed(30, "Tre")).await);
    assert_eq!(generations().await, [second, third], "{first} went with the third");
    let candidate = held(scratch.sync(&renamed(20, "Fire")).await, &["activity_drop:walking"]);
    // As a run that was killed leaves it.
    db::query!("INSERT INTO route_import_attempts (source) VALUES ({SOURCE})")
        .insert()
        .await
        .expect("a row");
    let identities = count("route_identities").await;

    app.command("routes:prune")
        .await
        .assert_successful()
        .assert_output_contains("abandoned    1");

    assert_eq!(generations().await, [second, third, candidate]);
    assert_eq!(count("route_identities").await, identities);
    assert_eq!(count("route_publications").await, 3);
    let left: i64 = db::query!("SELECT count(*) FROM route_import_attempts WHERE reason = 'abandoned'")
        .scalar()
        .await
        .expect("a query")
        .expect("a count");
    assert_eq!(left, 1);
}

/// Five walks, the fifth under a name it did not have. **Its content is new**, so it gets an old identity only if
/// what it was is remembered: the same content would be given the same one from the registry anyway.
fn fifth_renamed() -> Vec<Trail> {
    let mut trails = catalogue(5);
    trails[4].name = "Tilbake";

    trails
}

/// Syncs [`fifth_renamed`], says yes to the question whether the fifth is `known`, and syncs again.
async fn the_fifth_returns_as(scratch: &Scratch, known: Uuid) {
    let candidate = held(scratch.sync(&fifth_renamed()).await, &["identity_questions=1"]);
    let asked = questions::questions(candidate).await.expect("a query");
    assert_eq!((asked[0].kind.as_str(), asked[0].identity), ("returned", known));
    questions::answer(asked[0].id, true, "call").await.expect("answered");

    let (_, generation) = published(scratch.sync(&fifth_renamed()).await);

    assert_eq!(identity(generation, "5").await, known);
}

#[laravel::test]
async fn a_withdrawn_route_is_known_after_the_generation_that_had_it_is_gone(_app: Application) {
    let scratch = Scratch::new();
    let first = scratch.publish(&catalogue(5)).await;
    let gone = identity(first, "5").await;
    for name in ["Uten", "Fortsatt uten", "Ennå uten"] {
        published(scratch.sync(&renamed(4, name)).await);
    }
    assert!(!generations().await.contains(&first), "pruned");

    the_fifth_returns_as(&scratch, gone).await;
}

#[laravel::test]
async fn a_route_that_was_rolled_back_from_is_still_known(_app: Application) {
    let scratch = Scratch::new();
    scratch.publish(&catalogue(4)).await;
    let (_, second) = published(scratch.sync(&catalogue(5)).await);
    let added = identity(second, "5").await;
    publish::rollback("call").await.expect("rolled back");
    publish::resume("call").await.expect("resumed");
    prune::prune().await.expect("pruned");

    // Compared with the first, which never knew the fifth route.
    the_fifth_returns_as(&scratch, added).await;
}

#[laravel::test]
async fn a_candidate_staged_against_another_generation_is_refused(_app: Application) {
    let scratch = Scratch::new();
    let first = scratch.publish(&catalogue(3)).await;
    published(scratch.sync(&renamed(3, "Ny")).await);
    let stale = stage_by_hand(&scratch, &renamed(3, "Gren"), Some(first)).await;

    match verdict(stale, &[]).await {
        Verdict::Refused(refusals) => assert_eq!(refusals, ["baseline_not_active"]),
        other => panic!("refused, not {other:?}"),
    }
}

// ---------------------------------------------------------------------------------------------
// One writer
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn while_one_run_holds_the_catalogue_others_are_busy_and_suspending_is_not(app: Application) {
    let scratch = Scratch::new();
    let generation = scratch.publish(&catalogue(3)).await;
    let outing = review(generation, 2, None).await;
    let lock = RunLock::take().await.expect("free");
    let file = scratch.file(&renamed(3, "Ny"));
    let file = file.to_str().expect("UTF-8");

    for command in [
        vec!["routes:sync", "--file", file],
        vec!["routes:prune"],
        vec!["routes:rollback", "--reference=call"],
        vec!["routes:resume", "--reference=call"],
        vec!["routes:publish", "1", "--reference=call"],
    ] {
        app.command_args(command.clone())
            .await
            .assert_exit_code(75)
            .assert_output_contains("outcome: busy");
    }
    app.command_args(["routes:sync", "--stage-candidate", "--file", file])
        .await
        .assert_exit_code(1)
        .assert_error_output_contains("busy");
    // Neither of these waits for a run.
    suspend(outing, "call").await.expect("suspended at once");
    publish::close("licence").await.expect("closed at once");

    lock.release().await;
    publish::reopen("call").await.expect("free again");
}

// ---------------------------------------------------------------------------------------------
// Identity before anything is published
// ---------------------------------------------------------------------------------------------

/// Three walks, the first of them on three segments: without two of them it is in doubt whether it is the same.
fn long_first() -> Vec<Trail> {
    let mut trails = catalogue(3);
    for (id, north) in [("x1", 6_700_000), ("x2", 6_710_000)] {
        trails.push(Trail {
            id: id.to_owned(),
            north,
            ..foot(1)
        });
    }

    trails
}

async fn compared_with(generation: i64) -> Option<i64> {
    db::query!("SELECT baseline_id FROM route_generations WHERE id = {generation}")
        .scalar::<Option<i64>>()
        .await
        .expect("a query")
        .expect("the generation")
}

/// The one question about a candidate.
async fn asked_of(candidate: i64) -> questions::Question {
    let mut asked = questions::questions(candidate).await.expect("a query");
    assert_eq!(asked.len(), 1);

    asked.remove(0)
}

#[laravel::test]
async fn a_yes_given_before_the_first_publication_is_followed(_app: Application) {
    let scratch = Scratch::new();
    let first = held(scratch.sync(&catalogue(5)).await, &["first_publication"]);
    let known = identity(first, "5").await;
    let mut reused = catalogue(5);
    reused[4] = Trail {
        id: "moved".to_owned(),
        north: 6_700_000,
        ..foot(5)
    };
    let waiting = ["first_publication", "identity_questions=1"];
    let second = held(scratch.sync(&reused).await, &waiting);
    assert_eq!(
        compared_with(second).await,
        Some(first),
        "kept: an answer is given against it"
    );
    questions::answer(asked_of(second).await.id, true, "call")
        .await
        .expect("answered");

    let third = held(scratch.sync(&reused).await, &["first_publication"]);
    by_hand(third, &["first_publication"]).await;

    assert_eq!(identity(third, "5").await, known);
}

#[laravel::test]
async fn a_no_given_before_the_first_publication_is_followed(_app: Application) {
    let scratch = Scratch::new();
    let first = held(scratch.sync(&long_first()).await, &["first_publication"]);
    let known = identity(first, "1").await;
    let waiting = ["first_publication", "identity_questions=1"];
    let second = held(scratch.sync(&catalogue(3)).await, &waiting);
    assert_eq!(identity(second, "1").await, known, "kept until a person says otherwise");
    questions::answer(asked_of(second).await.id, false, "call")
        .await
        .expect("answered");

    let third = held(scratch.sync(&catalogue(3)).await, &["first_publication"]);
    by_hand(third, &["first_publication"]).await;

    assert_ne!(identity(third, "1").await, known);
}

#[laravel::test]
async fn an_answer_holds_for_a_later_file_before_the_first_publication(_app: Application) {
    let scratch = Scratch::new();
    let first = held(scratch.sync(&long_first()).await, &["first_publication"]);
    let known = identity(first, "1").await;
    let waiting = ["first_publication", "identity_questions=1"];
    let second = held(scratch.sync(&catalogue(3)).await, &waiting);
    questions::answer(asked_of(second).await.id, false, "call")
        .await
        .expect("answered");

    // Another file, the same about the route in doubt.
    let mut later = catalogue(3);
    later[1].name = "Ny";
    let third = held(scratch.sync(&later).await, &["first_publication"]);
    assert_eq!(compared_with(third).await, Some(first));
    assert_ne!(identity(third, "1").await, known);

    // Nothing has been said since, so the newest is continued.
    later[2].name = "Nyere";
    let fourth = held(scratch.sync(&later).await, &["first_publication"]);
    assert_eq!(compared_with(fourth).await, Some(third));
    assert_eq!(identity(fourth, "1").await, identity(third, "1").await);
}

#[laravel::test]
async fn a_question_that_a_newer_file_left_behind_can_not_be_answered_to_no_effect(_app: Application) {
    let scratch = Scratch::new();
    held(scratch.sync(&long_first()).await, &["first_publication"]);
    let waiting = ["first_publication", "identity_questions=1"];
    let second = held(scratch.sync(&catalogue(3)).await, &waiting);
    let left = asked_of(second).await.id;
    let mut later = catalogue(3);
    later[1].name = "Ny";

    let third = held(scratch.sync(&later).await, &["first_publication"]);

    assert_eq!(compared_with(third).await, Some(second), "nobody had said anything");
    assert_eq!(generations().await, [second, third]);
    let refused = questions::answer(left, false, "call").await;
    assert_eq!(
        refused.expect_err("its baseline is gone").reason.code(),
        "question_stale"
    );
    assert_eq!(count("route_identity_answers").await, 0);
}

#[laravel::test]
async fn a_source_that_goes_back_before_the_first_publication_is_staged_anew(_app: Application) {
    let scratch = Scratch::new();
    let first = held(scratch.sync(&catalogue(3)).await, &["first_publication"]);
    let second = held(scratch.sync(&renamed(3, "Ny")).await, &["first_publication"]);

    let third = held(scratch.sync(&catalogue(3)).await, &["first_publication"]);

    assert!(third > second, "{first} is kept to be compared with, not to be shown");
    assert_eq!(compared_with(third).await, Some(second));
}

#[laravel::test]
async fn a_question_about_what_is_no_longer_active_can_not_be_answered(_app: Application) {
    let scratch = Scratch::new();
    scratch.publish(&catalogue(5)).await;
    let mut reused = catalogue(5);
    reused[4] = Trail {
        id: "moved".to_owned(),
        north: 6_700_000,
        ..foot(5)
    };
    let candidate = held(scratch.sync(&reused).await, &["identity_questions=1"]);
    let asked = asked_of(candidate).await.id;
    published(scratch.sync(&renamed(5, "Ny")).await);

    let refused = questions::answer(asked, true, "call").await;

    assert_eq!(
        refused.expect_err("answers count until then").reason.code(),
        "question_stale"
    );
}

#[laravel::test]
async fn the_models_answers_are_held_to_the_same(_app: Application) {
    let scratch = Scratch::new();
    held(scratch.sync(&long_first()).await, &["first_publication"]);
    let waiting = ["first_publication", "identity_questions=1"];
    let second = held(scratch.sync(&catalogue(3)).await, &waiting);
    let generation = app::models::RouteGeneration::find_or_fail(second.cast_unsigned())
        .await
        .expect("the generation");
    let asked = generation.questions().await.expect("a query");

    assert!(asked[0].confirm(" ").await.is_err(), "nothing to look up");

    assert_eq!(count("route_identity_answers").await, 0);
}

#[laravel::test]
async fn the_questions_of_a_generation_that_is_not_there_are_not_none(app: Application) {
    app.command("routes:questions 999")
        .await
        .assert_exit_code(1)
        .assert_error_output_contains("generation_missing");
}

// ---------------------------------------------------------------------------------------------
// Taking a correction back
// ---------------------------------------------------------------------------------------------

/// What the routes 1, 2 and 3 of a generation are known as.
async fn three(generation: i64) -> [Uuid; 3] {
    [
        identity(generation, "1").await,
        identity(generation, "2").await,
        identity(generation, "3").await,
    ]
}

async fn corrected(route: Uuid, correction: Correction) {
    questions::correct(route, correction, "report")
        .await
        .expect("corrected");
}

#[laravel::test]
async fn publishing_over_what_was_said_since_takes_the_candidate_as_it_was_staged(_app: Application) {
    let scratch = Scratch::new();
    let [one, two, _] = three(scratch.publish(&catalogue(3)).await).await;

    // Route 1 is said to be route 2, a candidate is staged with that, and then it is said to be its own instead.
    corrected(one, Correction::Is(two)).await;
    let candidate = held(scratch.sync(&catalogue(3)).await, &["corrections=1"]);
    corrected(one, Correction::Own).await;
    by_hand(candidate, &["answers_after_staging=1", "corrections=1"]).await;

    // The candidate as it was staged: route 1 has route 2's identity, and route 2 one that is new.
    let [now_one, now_two, _] = three(candidate).await;
    assert_eq!(now_one, two);
    assert!(now_two != one && now_two != two);

    // The way back: each is said to be what it was, and one sync gives both their own again.
    corrected(now_one, Correction::Is(one)).await;
    corrected(now_two, Correction::Is(two)).await;
    let back = publish_corrected(&scratch, &catalogue(3), 2).await;
    let [back_one, back_two, _] = three(back).await;
    assert_eq!([back_one, back_two], [one, two]);
}

#[laravel::test]
async fn a_correction_taken_back_corrects_nothing(_app: Application) {
    let scratch = Scratch::new();
    let [one, two, _] = three(scratch.publish(&catalogue(3)).await).await;

    for mistake in [Correction::Own, Correction::Is(one)] {
        corrected(two, mistake).await;
        corrected(two, Correction::Is(two)).await;
        let again = questions::correct(two, Correction::Is(two), "report").await;
        assert_eq!(
            again.expect_err("nothing to take back").reason,
            Reason::IdentityUnchanged
        );
        assert_eq!(scratch.sync(&catalogue(3)).await, Outcome::Unchanged);
    }
}

#[laravel::test]
async fn the_last_correction_of_a_route_replaces_the_earlier_ones(_app: Application) {
    let scratch = Scratch::new();
    let [one, two, three_] = three(scratch.publish(&catalogue(3)).await).await;

    corrected(two, Correction::Is(one)).await;
    corrected(two, Correction::Is(three_)).await;
    let second = publish_corrected(&scratch, &catalogue(3), 1).await;

    let now = three(second).await;
    assert_eq!([now[0], now[1]], [one, three_]);
}

#[laravel::test]
async fn own_after_a_wrong_identity_gives_the_route_one_of_its_own(_app: Application) {
    let scratch = Scratch::new();
    let [one, two, _] = three(scratch.publish(&catalogue(3)).await).await;

    corrected(two, Correction::Is(one)).await;
    corrected(two, Correction::Own).await;
    let second = publish_corrected(&scratch, &catalogue(3), 1).await;

    let now = three(second).await;
    assert_eq!(now[0], one);
    assert!(now[1] != one && now[1] != two, "neither: {now:?}");
}

#[laravel::test]
async fn a_route_of_its_own_gets_back_none_it_has_been_denied(_app: Application) {
    let scratch = Scratch::new();
    let [_, first, _] = three(scratch.publish(&catalogue(3)).await).await;
    corrected(first, Correction::Own).await;
    let generation = publish_corrected(&scratch, &catalogue(3), 1).await;
    let second = identity(generation, "2").await;

    corrected(second, Correction::Own).await;
    let generation = publish_corrected(&scratch, &catalogue(3), 1).await;

    let third = identity(generation, "2").await;
    assert!(third != first && third != second, "a third identity, not {third}");
}

// ---------------------------------------------------------------------------------------------
// What the operator is told
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn a_rollback_tells_what_the_next_sync_would_show_again(app: Application) {
    let scratch = Scratch::new();
    scratch.publish(&catalogue(3)).await;
    let (_, second) = published(scratch.sync(&renamed(3, "To")).await);
    let told = format!("next sync    shows generation {second} again");
    app.command("routes:status").await.assert_output_missing("next sync");

    publish::rollback("call").await.expect("rolled back");
    app.command("routes:status")
        .await
        .assert_output_contains(&told)
        .assert_output_contains("once resumed")
        .assert_output_contains("rolled back from");
    app.command("routes:resume --reference=call")
        .await
        .assert_successful()
        .assert_output_contains(&told)
        .assert_output_contains("rolled back from");
    app.command("routes:status")
        .await
        .assert_output_contains(&told)
        .assert_output_missing("once resumed");

    // Another file has come instead: that is what would be shown.
    let held_back = stage_by_hand(&scratch, &renamed(3, "Fire"), generation_shown().await).await;
    assert!(matches!(verdict(held_back, &["x"]).await, Verdict::Held { .. }));
    app.command("routes:status").await.assert_output_missing("next sync");
}

#[laravel::test]
async fn neither_resume_nor_status_promises_a_generation_that_waits_held(app: Application) {
    let scratch = Scratch::new();
    scratch.publish(&catalogue(30)).await;
    let second = held(scratch.sync(&catalogue(20)).await, &["activity_drop:walking"]);
    by_hand(second, &["activity_drop:walking"]).await;
    publish::rollback("call").await.expect("rolled back");
    // A run under the pin takes it up again, and finds what holds it.
    let outcome = scratch.sync(&catalogue(20)).await;
    assert!(
        matches!(&outcome, Outcome::Pinned { generation_id, holds }
            if *generation_id == Some(second) && *holds == ["activity_drop:walking"]),
        "{outcome:?}"
    );
    app.command("routes:status")
        .await
        .assert_output_contains("held for     activity_drop:walking")
        .assert_output_missing("next sync");

    app.command("routes:resume --reference=call")
        .await
        .assert_successful()
        .assert_output_missing("next sync");

    app.command("routes:status").await.assert_output_missing("next sync");
}

#[laravel::test]
async fn publishing_over_an_older_time_accepts_that_time(_app: Application) {
    let _offline = offline();
    let scratch = Scratch::new();
    published_from_source(&scratch).await;
    // A wrong time, far ahead.
    let _wrong = source("2099-01-01T06:00:00", file_called(&renamed(3, "Feil"), "\"f\""));
    published(run(&scratch.options(Source::National)).await);
    let _right = source(WEDNESDAY, file_called(&renamed(3, "Rett"), "\"g\""));
    let older = held(run(&scratch.options(Source::National)).await, &["older_publication"]);

    by_hand(older, &["older_publication"]).await;

    let _next = source("2026-12-17T06:00:00", file_called(&renamed(3, "Videre"), "\"h\""));
    published(run(&scratch.options(Source::National)).await);
}

#[laravel::test]
async fn a_previous_generation_that_is_gone_is_not_offered(app: Application) {
    let scratch = Scratch::new();
    let first = scratch.publish(&catalogue(3)).await;
    published(scratch.sync(&renamed(3, "To")).await);
    published(scratch.sync(&renamed(3, "Tre")).await);
    publish::rollback("call").await.expect("rolled back");
    prune::prune().await.expect("pruned");
    assert!(!generations().await.contains(&first));

    let status = status(laravel::now().timestamp()).await.expect("a status");

    assert_eq!(status.previous, None);
    app.command("routes:status").await.assert_output_missing("previous");
}

#[laravel::test]
async fn a_catalogue_closed_and_reopened_before_a_publication_has_nothing_published(app: Application) {
    publish::close("licence").await.expect("closed");
    publish::reopen("licence").await.expect("reopened");

    app.command("routes:status")
        .await
        .assert_successful()
        .assert_output_contains("state        nothing published")
        .assert_output_missing("not readable");
}

#[laravel::test]
async fn measuring_the_free_space_makes_no_directory(_app: Application) {
    let scratch = Scratch::new();
    let directory = scratch.0.join("not/there");

    app::support::route_catalogue::sync::space(&directory)
        .await
        .expect("measured where it would be");

    assert!(!scratch.0.join("not").exists());
}

// ---------------------------------------------------------------------------------------------
// What a person said, and what has changed since
// ---------------------------------------------------------------------------------------------

/// The first publication, one route of it corrected to be its own and published so, and that rolled back. The
/// identity the route had, the one the correction made, and the generation that has it.
async fn own_correction_rolled_back(scratch: &Scratch) -> (Uuid, Uuid, i64) {
    let first = scratch.publish(&catalogue(3)).await;
    let had = identity(first, "2").await;
    corrected(had, Correction::Own).await;
    let second = publish_corrected(scratch, &catalogue(3), 1).await;
    let made = identity(second, "2").await;
    assert_ne!(made, had);
    publish::rollback("ticket").await.expect("rolled back");
    publish::resume("ticket").await.expect("resumed");

    (had, made, second)
}

#[laravel::test]
async fn an_own_correction_does_not_deny_the_identity_it_made_after_a_rollback(app: Application) {
    let scratch = Scratch::new();
    let (_, made, second) = own_correction_rolled_back(&scratch).await;
    // The correction still stands against what is shown, and an override is for one publication.
    app.command("routes:status")
        .await
        .assert_output_contains(&format!("takes generation {second} up again"))
        .assert_output_contains("it was published over corrections=1, and is held for those of these that still stand")
        .assert_output_missing(&format!("shows generation {second} again"));

    let again = publish_corrected(&scratch, &catalogue(3), 1).await;

    assert_eq!(again, second, "what resume said comes next");
    assert_eq!(identity(again, "2").await, made);
}

#[laravel::test]
async fn a_route_keeps_the_identity_an_own_correction_made_when_another_file_follows_a_rollback(_app: Application) {
    let scratch = Scratch::new();
    let (had, made, _) = own_correction_rolled_back(&scratch).await;

    let third = publish_corrected(&scratch, &renamed(3, "Ny"), 1).await;

    assert_eq!(identity(third, "2").await, made);
    assert_ne!(identity(third, "1").await, had);
}

/// [`catalogue`] with route 2 on ground that is new to it: its number is reused, which is asked about.
fn moved_second(walks: u32) -> Vec<Trail> {
    let mut trails = catalogue(walks);
    trails[1] = Trail {
        number: "2".to_owned(),
        ..foot(30)
    };

    trails
}

#[laravel::test]
async fn before_the_first_publication_a_candidate_staged_on_something_else_is_left_to_the_person(_app: Application) {
    let scratch = Scratch::new();
    let waiting = ["first_publication", "identity_questions=1"];
    for tried_by_hand in [false, true] {
        for another_file in [false, true] {
            let first = held(scratch.sync(&catalogue(3)).await, &["first_publication"]);
            let known = identity(first, "2").await;
            let second = held(scratch.sync(&moved_second(3)).await, &waiting);
            let apart = stage_by_hand(&scratch, &moved_second(3), None).await;
            // Trying it, which is held, is not publishing it.
            if tried_by_hand {
                assert!(matches!(verdict(apart, &[]).await, Verdict::Held { .. }));
            }
            questions::answer(asked_of(second).await.id, true, "call")
                .await
                .expect("answered");
            let mut next = moved_second(3);
            if another_file {
                next[0].name = "Ny";
            }

            let third = held(scratch.sync(&next).await, &["first_publication"]);

            assert_ne!(third, apart, "tried {tried_by_hand}, another file {another_file}");
            assert_eq!(
                identity(third, "2").await,
                known,
                "tried {tried_by_hand}, another file {another_file}"
            );
            forget_candidates().await;
        }
    }
}

#[laravel::test]
async fn before_the_first_publication_a_new_file_continues_the_candidate_that_waits(_app: Application) {
    let scratch = Scratch::new();
    let first = held(scratch.sync(&catalogue(3)).await, &["first_publication"]);
    let known = identity(first, "2").await;
    let mut other = catalogue(3);
    other[1].name = "Ny";
    // Newer than the one that waits, and compared with nothing: route 2 has another identity there.
    let apart = stage_by_hand(&scratch, &other, None).await;
    assert_ne!(identity(apart, "2").await, known);
    other[0].name = "Ny";

    let second = held(scratch.sync(&other).await, &["first_publication"]);

    assert_eq!(compared_with(second).await, Some(first));
    assert_eq!(identity(second, "2").await, known);
}

/// Removes every candidate, so that a loop's next round starts with nothing staged.
async fn forget_candidates() {
    db::query!(
        "TRUNCATE route_generations, route_identities, route_identity_questions, route_sync_runs,
                  route_import_attempts, route_changes CASCADE"
    )
    .statement()
    .await
    .expect("an empty catalogue");
}

/// Stages a file against what is shown and publishes it by hand, which prunes nothing.
async fn publish_through(scratch: &Scratch, trails: &[Trail]) -> i64 {
    let generation = stage_by_hand(scratch, trails, generation_shown().await).await;
    by_hand(generation, &[]).await;

    generation
}

#[laravel::test]
async fn what_stops_counting_with_a_rollback_is_told(app: Application) {
    let scratch = Scratch::new();
    scratch.publish(&catalogue(3)).await;
    let (_, first) = published(scratch.sync(&renamed(3, "Ny")).await);
    // Route 1 has had another identity, so that the next `--own` denies two and is still one correction.
    corrected(identity(first, "1").await, Correction::Own).await;
    let second = publish_corrected(&scratch, &renamed(3, "Ny"), 1).await;
    let one = identity(second, "1").await;
    // Against the second: a question answered twice, and a route corrected twice.
    let moved = |walks| {
        let mut trails = moved_second(walks);
        trails[0].name = "Ny";

        trails
    };
    let doubted = held(scratch.sync(&moved(3)).await, &["identity_questions=1"]);
    for same in [false, true] {
        questions::answer(asked_of(doubted).await.id, same, "call")
            .await
            .expect("answered");
    }
    corrected(one, Correction::Own).await;
    corrected(one, Correction::Own).await;
    let told = format!("set aside    against generation {second}: 1 answered question, 1 correction");
    app.command("routes:status").await.assert_output_missing("set aside");

    app.command_args(["routes:rollback", "--reference=ticket"])
        .await
        .assert_successful()
        .assert_output_contains(&told);
    app.command("routes:status").await.assert_output_contains(&told);
    // Still so when a newer file waits, and nothing can be said to come back.
    app.command_args(["routes:resume", "--reference=ticket"])
        .await
        .assert_successful();
    // The first generation is shown again, and what was corrected against it stands.
    held(
        scratch.sync(&moved(4)).await,
        &["identity_questions=1", "corrections=1"],
    );
    app.command("routes:status").await.assert_output_contains(&told);
}

#[laravel::test]
async fn nothing_is_told_as_set_aside_once_another_file_is_published(app: Application) {
    let scratch = Scratch::new();
    scratch.publish(&catalogue(3)).await;
    let (_, second) = published(scratch.sync(&renamed(3, "Ny")).await);
    corrected(identity(second, "1").await, Correction::Own).await;
    publish::rollback("ticket").await.expect("rolled back");
    publish::resume("ticket").await.expect("resumed");

    published(scratch.sync(&renamed(3, "Tre")).await);

    app.command("routes:status").await.assert_output_missing("set aside");
}

#[laravel::test]
async fn after_two_rollbacks_the_file_is_spoken_of_and_not_a_generation_that_will_not_be_shown(app: Application) {
    let scratch = Scratch::new();
    scratch.publish(&catalogue(3)).await;
    publish_through(&scratch, &renamed(3, "To")).await;
    let third = publish_through(&scratch, &renamed(3, "Tre")).await;
    publish::rollback("ticket").await.expect("rolled back");
    publish::rollback("ticket").await.expect("rolled back");

    app.command_args(["routes:resume", "--reference=ticket"])
        .await
        .assert_successful()
        .assert_output_missing(&format!("shows generation {third} again"))
        .assert_output_contains(&format!("the file of generation {third} anew"));
    app.command("routes:status")
        .await
        .assert_output_contains(&format!("the file of generation {third} anew"));
    let (_, shown) = published(scratch.sync(&renamed(3, "Tre")).await);
    assert_ne!(shown, third);
}

#[laravel::test]
async fn nothing_is_said_to_come_next_when_the_file_rolled_back_from_is_the_one_shown(app: Application) {
    let scratch = Scratch::new();
    scratch.publish(&catalogue(3)).await;
    publish_through(&scratch, &catalogue(3)).await;
    publish::rollback("ticket").await.expect("rolled back");

    app.command_args(["routes:resume", "--reference=ticket"])
        .await
        .assert_successful()
        .assert_output_missing("next sync");
    app.command("routes:status").await.assert_output_missing("next sync");
    assert_eq!(scratch.sync(&catalogue(3)).await, Outcome::Unchanged);
}

/// Syncs a file that is held for so many standing corrections and nothing else, and publishes it over them.
async fn publish_corrected(scratch: &Scratch, trails: &[Trail], corrections: usize) -> i64 {
    let reason = format!("corrections={corrections}");
    let candidate = held(scratch.sync(trails).await, &[&reason]);
    by_hand(candidate, &[&reason]).await;

    candidate
}

/// Syncs a file that one correction stands against: the candidate, of which `routes:status` says that the `route`
/// that is `said` to be something is, under its `number`, the identity it has there, and what that `came` to.
async fn told_of(
    app: &Application,
    scratch: &Scratch,
    trails: &[Trail],
    (route, said, number): (Uuid, &str, &str),
    came: &str,
) -> i64 {
    let candidate = held(scratch.sync(trails).await, &["corrections=1"]);
    let here = identity(candidate, number).await;
    app.command("routes:status")
        .await
        .assert_output_contains(&format!("route {route} is {said}: here it is {here}, {came}"));

    candidate
}

const OTHER_GROUND: &str = "followed, but its number is on other ground than the route it was said about";

#[laravel::test]
async fn an_ordinary_correction_is_held_told_and_published_over(app: Application) {
    let scratch = Scratch::new();
    let [_, two, _] = three(scratch.publish(&catalogue(3)).await).await;
    corrected(two, Correction::Own).await;
    let start = format!("correction   route {two} is a route of its own: here it is ");

    let file = scratch.file(&catalogue(3));
    app.command_args(["routes:sync", "--file", file.to_str().expect("UTF-8")])
        .await
        .assert_exit_code(4)
        .assert_output_contains("corrections=1")
        .assert_output_contains(&start)
        .assert_output_contains("--override=corrections=1")
        .assert_output_contains("reasons=\"corrections=1\"")
        .assert_output_missing("other ground");
    let candidate = held(scratch.sync(&catalogue(3)).await, &["corrections=1"]);
    let line = format!("{start}{}, followed", identity(candidate, "2").await);
    app.command(&format!("routes:publish {candidate} --reference=call"))
        .await
        .assert_exit_code(4)
        .assert_output_contains(&line)
        .assert_output_contains("not overridden corrections=1");

    app.command(&format!(
        "routes:publish {candidate} --reference=call --override=corrections=1"
    ))
    .await
    .assert_successful();

    assert_ne!(identity(candidate, "2").await, two);
    assert_eq!(scratch.sync(&catalogue(3)).await, Outcome::Unchanged);
}

/// Number 2 moved to other ground, confirmed to be the same route there, and then said to be one of its own.
#[laravel::test]
async fn a_route_of_its_own_whose_number_returns_to_its_old_ground_is_held(app: Application) {
    let scratch = Scratch::new();
    let [_, known, _] = three(scratch.publish(&catalogue(3)).await).await;
    let doubted = held(scratch.sync(&moved_second(3)).await, &["identity_questions=1"]);
    questions::answer(asked_of(doubted).await.id, true, "call")
        .await
        .expect("answered");
    let (_, second) = published(scratch.sync(&moved_second(3)).await);
    assert_eq!(identity(second, "2").await, known);
    corrected(known, Correction::Own).await;

    let of = (known, "a route of its own", "2");
    let candidate = told_of(&app, &scratch, &catalogue(3), of, OTHER_GROUND).await;

    assert_eq!(generation_shown().await, Some(second));
    by_hand(candidate, &["corrections=1"]).await;
    assert_ne!(identity(candidate, "2").await, known);
}

/// The route that had the ground was withdrawn under the number before the one that is corrected took it.
#[laravel::test]
async fn a_route_of_its_own_whose_number_returns_to_a_withdrawn_routes_ground_is_held(app: Application) {
    let scratch = Scratch::new();
    let [_, gone, _] = three(scratch.publish(&catalogue(3)).await).await;
    let mut without = catalogue(3);
    without.remove(1);
    published(scratch.sync(&without).await);
    let doubted = held(scratch.sync(&moved_second(3)).await, &["identity_questions=1"]);
    questions::answer(asked_of(doubted).await.id, false, "call")
        .await
        .expect("answered");
    let (_, third) = published(scratch.sync(&moved_second(3)).await);
    let other = identity(third, "2").await;
    assert_ne!(other, gone);
    corrected(other, Correction::Own).await;

    let of = (other, "a route of its own", "2");
    let candidate = told_of(&app, &scratch, &catalogue(3), of, OTHER_GROUND).await;

    by_hand(candidate, &["corrections=1"]).await;
    let now = identity(candidate, "2").await;
    assert!(now != gone && now != other, "a third identity, not {now}");
}

#[laravel::test]
async fn a_correction_of_a_route_that_is_not_in_the_next_file_is_held(app: Application) {
    let scratch = Scratch::new();
    let [_, _, third] = three(scratch.publish(&catalogue(3)).await).await;
    corrected(third, Correction::Own).await;

    let candidate = held(scratch.sync(&catalogue(2)).await, &["corrections=1"]);

    app.command("routes:status").await.assert_output_contains(&format!(
        "route {third} is a route of its own: its route is not in the file"
    ));

    by_hand(candidate, &["corrections=1"]).await;
}

/// [`catalogue`] with these segments of one name besides, each under the made-up number beside it.
fn batched(pieces: &[(u32, &str)]) -> Vec<Trail> {
    let mut trails = catalogue(3);
    trails.extend(pieces.iter().map(|&(at, number)| Trail {
        number: number.to_owned(),
        name: "Alfastien",
        ..foot(at)
    }));

    trails
}

/// Publishes two routes of one name, under F_1 and F_2, of as many segments each as said; corrects both to be routes
/// of their own; and syncs `next`, in which the two are one route under `number`. The one `follows` says, F_1's (0),
/// F_2's (1) or whichever identity was made first (`None`), is corrected there and the other one nowhere.
async fn joined_and_corrected(app: &Application, segments: [u32; 2], number: &str, follows: Option<usize>) {
    let scratch = Scratch::new();
    let of = |first: &'static str, second: &'static str| {
        let one = (0..segments[0]).map(|at| (10 + at, first));

        one.chain((0..segments[1]).map(|at| (20 + at, second)))
            .collect::<Vec<_>>()
    };
    let first = scratch.publish(&batched(&of("F_1", "F_2"))).await;
    let had = [identity(first, "F_1").await, identity(first, "F_2").await];
    for route in had {
        corrected(route, Correction::Own).await;
    }
    let follows = match follows {
        Some(follows) => follows,
        None => {
            let [one, two] = had;
            let older =
                db::query!("SELECT public_id FROM route_identities WHERE public_id IN ({one}, {two}) ORDER BY id")
                    .scalar::<Uuid>()
                    .await
                    .expect("a query");

            usize::from(older != Some(one))
        }
    };

    let next: Vec<(u32, &str)> = of("F_1", "F_2").into_iter().map(|(at, _)| (at, number)).collect();
    let candidate = held(scratch.sync(&batched(&next)).await, &["corrections=2"]);

    let here = identity(candidate, number).await;
    assert!(!had.contains(&here), "a route of its own, not {here}");
    let status = app.command("routes:status").await;
    status.assert_output_contains(&format!(
        "route {} is a route of its own: here it is {here}, followed",
        had[follows]
    ));
    status.assert_output_contains(&format!(
        "route {} is a route of its own: its route is not in the file",
        had[1 - follows]
    ));
}

#[laravel::test]
async fn a_correction_follows_two_batches_joined_under_the_lower_number(app: Application) {
    joined_and_corrected(&app, [1, 1], "F_1", Some(0)).await;
}

#[laravel::test]
async fn a_correction_follows_two_batches_joined_under_the_other_number(app: Application) {
    joined_and_corrected(&app, [1, 1], "F_2", Some(1)).await;
}

#[laravel::test]
async fn a_correction_follows_the_most_ground_of_two_batches_joined(app: Application) {
    joined_and_corrected(&app, [1, 2], "F_1", Some(1)).await;
}

/// Neither shares more, and the joined route has neither number: the older identity, as identities are compared.
#[laravel::test]
async fn a_correction_of_two_batches_that_tie_is_of_the_older_identity(app: Application) {
    joined_and_corrected(&app, [1, 1], "F_3", None).await;
}

#[laravel::test]
async fn a_correction_of_a_batch_route_stays_with_its_ground_when_its_number_is_another_trails(app: Application) {
    let scratch = Scratch::new();
    let first = scratch.publish(&batched(&[(10, "F_2")])).await;
    let had = identity(first, "F_2").await;
    corrected(had, Correction::Own).await;

    let candidate = held(
        scratch.sync(&batched(&[(10, "F_3"), (30, "F_2")])).await,
        &["corrections=1"],
    );

    let here = identity(candidate, "F_3").await;
    let elsewhere = identity(candidate, "F_2").await;
    assert!(had != here && had != elsewhere && here != elsewhere);
    app.command("routes:status").await.assert_output_contains(&format!(
        "route {had} is a route of its own: here it is {here}, followed"
    ));
}

/// [`catalogue`] with `segments` as its route 1, whatever numbers they came with.
fn with_first(walks: u32, segments: &[Trail]) -> Vec<Trail> {
    let mut trails = catalogue(walks);
    trails.remove(0);
    trails.extend(segments.iter().map(|segment| Trail {
        number: "1".to_owned(),
        ..segment.clone()
    }));

    trails
}

/// Route 3 withdrawn, route 1 said to be what it was, and route 1 then `after` instead of `before` when the next
/// file comes: what is told of the correction must start with `came`. The candidate and route 3's identity.
async fn corrected_and_then_changed(
    app: &Application,
    scratch: &Scratch,
    before: &[Trail],
    after: &[Trail],
    came: &str,
) -> (i64, Uuid) {
    let first = scratch.publish(&with_first(3, before)).await;
    let third = identity(first, "3").await;
    let (_, second) = published(scratch.sync(&with_first(2, before)).await);
    let one = identity(second, "1").await;
    corrected(one, Correction::Is(third)).await;

    let claimed = third.to_string();
    let of = (one, claimed.as_str(), "1");

    (told_of(app, scratch, &with_first(2, after), of, came).await, third)
}

/// The number is where it was, as far as any segment tells.
async fn followed_where_it_was(app: &Application, before: &[Trail], after: &[Trail]) {
    let scratch = Scratch::new();
    let (candidate, third) = corrected_and_then_changed(app, &scratch, before, after, "followed").await;

    app.command("routes:status").await.assert_output_missing("other ground");
    by_hand(candidate, &["corrections=1"]).await;
    assert_eq!(identity(candidate, "1").await, third);
}

#[laravel::test]
async fn a_followed_correction_says_when_the_number_is_on_other_ground(app: Application) {
    let scratch = Scratch::new();
    let (candidate, third) = corrected_and_then_changed(&app, &scratch, &[foot(1)], &[foot(11)], OTHER_GROUND).await;

    by_hand(candidate, &["corrections=1"]).await;

    assert_eq!(identity(candidate, "1").await, third, "the correction still applies");
}

#[laravel::test]
async fn a_corrected_route_that_keeps_one_of_its_segments_is_where_it_was(app: Application) {
    followed_where_it_was(&app, &[foot(1), foot(11)], &[foot(1), foot(12)]).await;
}

#[laravel::test]
async fn a_corrected_route_under_a_new_identifier_on_the_same_ground_is_where_it_was(app: Application) {
    let renamed = Trail {
        id: "other".to_owned(),
        ..foot(1)
    };

    followed_where_it_was(&app, &[foot(1)], &[renamed]).await;
}

#[laravel::test]
async fn a_corrected_route_redrawn_under_its_identifier_is_where_it_was(app: Application) {
    let redrawn = Trail {
        north: 6_650_200,
        ..foot(1)
    };

    followed_where_it_was(&app, &[foot(1)], &[redrawn]).await;
}

#[laravel::test]
async fn a_correction_is_held_again_after_a_rollback_to_what_it_was_said_of(app: Application) {
    let scratch = Scratch::new();
    let (candidate, _) = corrected_and_then_changed(&app, &scratch, &[foot(1)], &[foot(1)], "followed").await;
    by_hand(candidate, &["corrections=1"]).await;
    publish::rollback("ticket").await.expect("rolled back");
    publish::resume("ticket").await.expect("resumed");

    let again = held(scratch.sync(&with_first(2, &[foot(11)])).await, &["corrections=1"]);

    assert_ne!(again, candidate);
    app.command("routes:status").await.assert_output_contains(OTHER_GROUND);
}

#[laravel::test]
async fn a_correction_said_after_a_candidate_was_staged_is_told_as_not_followed(app: Application) {
    let scratch = Scratch::new();
    let first = scratch.publish(&catalogue(3)).await;
    let two = identity(first, "2").await;
    let candidate = stage_by_hand(&scratch, &catalogue(3), Some(first)).await;
    corrected(two, Correction::Own).await;

    app.command(&format!("routes:publish {candidate} --reference=call"))
        .await
        .assert_exit_code(4)
        .assert_output_contains("not overridden answers_after_staging=1")
        .assert_output_contains("not overridden corrections=1")
        .assert_output_contains(&format!(
            "route {two} is a route of its own: here it is {two}, not followed, it was said after this generation \
             was staged"
        ));
}

/// Found by the walk: the candidate has an identity that an earlier word gave it, which the `--own` said since does
/// not deny. That is not a route of its own.
#[laravel::test]
async fn an_earlier_words_identity_is_not_told_as_following_an_own_correction_said_since(app: Application) {
    let scratch = Scratch::new();
    let [one, two, _] = three(scratch.publish(&catalogue(3)).await).await;
    corrected(two, Correction::Is(one)).await;
    let candidate = held(scratch.sync(&catalogue(3)).await, &["corrections=1"]);
    assert_eq!(identity(candidate, "2").await, one);

    corrected(two, Correction::Own).await;

    app.command("routes:status").await.assert_output_contains(&format!(
        "route {two} is a route of its own: here it is {one}, not followed, it was said after this generation was \
         staged"
    ));
}

/// Before anything is published. The answer is about what was compared with the first candidate, and one staged by
/// hand against the second has not heard it.
#[laravel::test]
async fn before_the_first_publication_an_unheard_answer_is_not_left_to_what_was_staged_after_it(_app: Application) {
    let scratch = Scratch::new();
    let waiting = ["first_publication", "identity_questions=1"];
    let first = held(scratch.sync(&catalogue(3)).await, &["first_publication"]);
    let known = identity(first, "2").await;
    let second = held(scratch.sync(&moved_second(3)).await, &waiting);
    questions::answer(asked_of(second).await.id, true, "call")
        .await
        .expect("answered");
    let apart = stage_by_hand(&scratch, &moved_second(3), Some(second)).await;

    let next = held(scratch.sync(&moved_second(3)).await, &["first_publication"]);

    assert_ne!(next, apart);
    assert_eq!(identity(next, "2").await, known);
}

/// [`moved_second`] with route 1 under a new name, so that it is another file with the same question in it.
fn moved_second_renamed() -> Vec<Trail> {
    let mut trails = moved_second(3);
    trails[0].name = "Ny";

    trails
}

#[laravel::test]
async fn before_the_first_publication_an_answer_about_what_was_staged_by_hand_is_heard(_app: Application) {
    let scratch = Scratch::new();
    let first = held(scratch.sync(&catalogue(3)).await, &["first_publication"]);
    let known = identity(first, "2").await;
    let apart = stage_by_hand(&scratch, &moved_second(3), Some(first)).await;
    questions::answer(asked_of(apart).await.id, true, "call")
        .await
        .expect("answered");

    let next = held(scratch.sync(&moved_second(3)).await, &["first_publication"]);

    assert_eq!(identity(next, "2").await, known);
    assert_eq!(compared_with(next).await, Some(first));
}

#[laravel::test]
async fn before_the_first_publication_an_answer_is_heard_that_was_staged_by_hand_against_the_next(_app: Application) {
    let scratch = Scratch::new();
    held(scratch.sync(&catalogue(3)).await, &["first_publication"]);
    let second = held(scratch.sync(&renamed(3, "Ny")).await, &["first_publication"]);
    let known = identity(second, "2").await;
    let apart = stage_by_hand(&scratch, &moved_second_renamed(), Some(second)).await;
    questions::answer(asked_of(apart).await.id, true, "call")
        .await
        .expect("answered");

    let next = held(scratch.sync(&moved_second_renamed()).await, &["first_publication"]);

    assert_eq!(identity(next, "2").await, known);
    assert_eq!(compared_with(next).await, Some(second));
}

/// Another generation staged by hand since, on what the waiting candidate was compared with, is the newest and has
/// heard all that was said of its own comparison. The answer about the waiting candidate is not left for it.
#[laravel::test]
async fn before_the_first_publication_an_answer_is_not_left_for_a_newer_staging_beside_the_waiting_one(
    _app: Application,
) {
    let scratch = Scratch::new();
    let first = held(scratch.sync(&catalogue(3)).await, &["first_publication"]);
    let second = held(scratch.sync(&renamed(3, "Ny")).await, &["first_publication"]);
    let known = identity(second, "2").await;
    let apart = stage_by_hand(&scratch, &moved_second_renamed(), Some(second)).await;
    questions::answer(asked_of(apart).await.id, true, "call")
        .await
        .expect("answered");
    let beside = stage_by_hand(&scratch, &catalogue(3), Some(first)).await;

    let next = held(scratch.sync(&moved_second_renamed()).await, &["first_publication"]);

    assert_ne!(next, beside);
    assert_eq!(identity(next, "2").await, known);
    assert_eq!(compared_with(next).await, Some(second));
}

/// A generation of the very file is there, compared with what the waiting candidate was compared with: taking it
/// again would leave the answer about the waiting candidate unheard.
#[laravel::test]
async fn before_the_first_publication_what_was_staged_beside_the_waiting_one_is_not_reused_over_an_answer(
    _app: Application,
) {
    let scratch = Scratch::new();
    let first = held(scratch.sync(&catalogue(3)).await, &["first_publication"]);
    let second = held(scratch.sync(&renamed(3, "Ny")).await, &["first_publication"]);
    let known = identity(second, "2").await;
    let apart = stage_by_hand(&scratch, &moved_second_renamed(), Some(second)).await;
    questions::answer(asked_of(apart).await.id, true, "call")
        .await
        .expect("answered");
    let beside = stage_by_hand(&scratch, &moved_second_renamed(), Some(first)).await;

    let next = held(scratch.sync(&moved_second_renamed()).await, &["first_publication"]);

    assert_ne!(next, beside);
    assert_eq!(identity(next, "2").await, known);
}

/// Found by the walk: something said again of the comparison the waiting candidate was made with, which it then
/// has "not heard", and after that an answer about what was staged by hand against it. The last word decides.
#[laravel::test]
async fn before_the_first_publication_the_last_of_two_comparisons_spoken_about_is_the_one_made(_app: Application) {
    let scratch = Scratch::new();
    held(scratch.sync(&catalogue(3)).await, &["first_publication"]);
    let doubted = held(
        scratch.sync(&moved_second(3)).await,
        &["first_publication", "identity_questions=1"],
    );
    let question = asked_of(doubted).await.id;
    questions::answer(question, true, "call").await.expect("answered");
    let waiting = held(scratch.sync(&moved_second(3)).await, &["first_publication"]);
    questions::answer(question, true, "call").await.expect("answered");
    let mut also_third = moved_second(3);
    also_third[2] = Trail {
        number: "3".to_owned(),
        ..foot(31)
    };
    let apart = stage_by_hand(&scratch, &also_third, Some(waiting)).await;
    questions::answer(asked_of(apart).await.id, true, "call")
        .await
        .expect("answered");

    let next = held(scratch.sync(&also_third).await, &["first_publication"]);

    assert_eq!(identity(next, "3").await, identity(waiting, "3").await);
    assert_eq!(identity(next, "2").await, identity(waiting, "2").await);
    assert_eq!(compared_with(next).await, Some(waiting));
}

#[laravel::test]
async fn an_answer_about_what_was_staged_by_hand_before_any_run_is_heard(_app: Application) {
    let scratch = Scratch::new();
    let first = stage_by_hand(&scratch, &catalogue(3), None).await;
    let known = identity(first, "2").await;
    let apart = stage_by_hand(&scratch, &moved_second(3), Some(first)).await;
    questions::answer(asked_of(apart).await.id, true, "call")
        .await
        .expect("answered");

    let next = held(scratch.sync(&moved_second(3)).await, &["first_publication"]);

    assert_eq!(identity(next, "2").await, known);
    assert_eq!(compared_with(next).await, Some(first));
}

/// Route 1 gone and its segment on route 2, which a person confirms is route 1 there, and says of route 2, before
/// or after that, that it is one of its own. The yes goes before it, and what to do about that is told.
async fn a_yes_and_an_own_about_one_route(app: &Application, own_first: bool) {
    let scratch = Scratch::new();
    let [one, two, _] = three(scratch.publish(&catalogue(3)).await).await;
    let mut merged = catalogue(3);
    merged.remove(0);
    merged.push(Trail {
        number: "2".to_owned(),
        ..foot(1)
    });
    let doubted = held(scratch.sync(&merged).await, &["identity_questions=1"]);
    let question = asked_of(doubted).await;
    assert_eq!(question.identity, one);
    if own_first {
        corrected(two, Correction::Own).await;
    }
    questions::answer(question.id, true, "call").await.expect("answered");
    if !own_first {
        corrected(two, Correction::Own).await;
    }

    let candidate = held(scratch.sync(&merged).await, &["corrections=1"]);

    assert_eq!(identity(candidate, "2").await, one);
    app.command("routes:status").await.assert_output_contains(&format!(
        "route {two} is a route of its own: here it is {one}, not followed: a yes goes before it, take it back with \
         routes:answer {} no",
        question.id
    ));

    // And it does.
    questions::answer(question.id, false, "call").await.expect("answered");
    let candidate = held(scratch.sync(&merged).await, &["corrections=1"]);
    let now = identity(candidate, "2").await;
    assert!(now != one && now != two, "its own: {now}");
    app.command("routes:status").await.assert_output_contains(&format!(
        "route {two} is a route of its own: here it is {now}, followed"
    ));
}

/// The no that takes the yes back comes after the candidate was staged, which still has the identity the yes gave
/// it: that is not a route of its own either.
#[laravel::test]
async fn a_candidate_staged_before_the_yes_was_taken_back_is_not_told_as_following_an_own_correction(app: Application) {
    let scratch = Scratch::new();
    let [one, two, _] = three(scratch.publish(&catalogue(3)).await).await;
    let mut merged = catalogue(3);
    merged.remove(0);
    merged.push(Trail {
        number: "2".to_owned(),
        ..foot(1)
    });
    let question = asked_of(held(scratch.sync(&merged).await, &["identity_questions=1"])).await;
    questions::answer(question.id, true, "call").await.expect("answered");
    corrected(two, Correction::Own).await;
    held(scratch.sync(&merged).await, &["corrections=1"]);

    questions::answer(question.id, false, "call").await.expect("answered");

    app.command("routes:status").await.assert_output_contains(&format!(
        "route {two} is a route of its own: here it is {one}, not followed, this generation was staged before the no \
         to question {}",
        question.id
    ));
}

#[laravel::test]
async fn a_yes_said_before_an_own_correction_is_told_to_go_before_it(app: Application) {
    a_yes_and_an_own_about_one_route(&app, false).await;
}

#[laravel::test]
async fn a_yes_said_after_an_own_correction_is_told_to_go_before_it(app: Application) {
    a_yes_and_an_own_about_one_route(&app, true).await;
}

/// The reason it was published over is gone by the time the sync looks again.
#[laravel::test]
async fn resume_does_not_promise_a_hold_whose_reason_is_gone(app: Application) {
    let scratch = Scratch::new();
    let first = scratch.publish(&catalogue(3)).await;
    let outing = review(first, 2, None).await;
    published(scratch.sync(&catalogue(3)).await);
    let mut redrawn = catalogue(3);
    redrawn[1] = Trail {
        north: 6_650_200,
        ..foot(2)
    };
    let lost = format!("review_lost:{outing}");
    let candidate = held(scratch.sync(&redrawn).await, &[&lost]);
    by_hand(candidate, &[&lost]).await;
    publish::rollback("ticket").await.expect("rolled back");
    suspend(outing, "call").await.expect("suspended");

    app.command_args(["routes:resume", "--reference=ticket"])
        .await
        .assert_successful()
        .assert_output_contains(&format!("takes generation {candidate} up again"))
        .assert_output_contains(&format!(
            "it was published over {lost}, and is held for those of these that still stand"
        ));

    let (_, again) = published(scratch.sync(&redrawn).await);
    assert_eq!(again, candidate);
}

/// The first publication with a review of route 2 that it serves. The generation and the outing.
async fn published_with_a_review(scratch: &Scratch) -> (i64, Uuid) {
    let first = scratch.publish(&catalogue(3)).await;
    let outing = review(first, 2, None).await;
    published(scratch.sync(&catalogue(3)).await);

    (first, outing)
}

#[laravel::test]
async fn reopening_leaves_out_a_review_that_was_corrected_while_closed(_app: Application) {
    let scratch = Scratch::new();
    let (first, outing) = published_with_a_review(&scratch).await;
    publish::close("licence").await.expect("closed");
    review(first, 2, Some(outing)).await;

    publish::reopen("licence").await.expect("reopened");

    assert!(
        shown().await.expect("shown").reviews.is_empty(),
        "the old version is not served again"
    );
    published(scratch.sync(&catalogue(3)).await);
    assert_eq!(shown().await.expect("shown").reviews.len(), 1, "the new one is");
}

#[laravel::test]
async fn resuming_leaves_out_a_review_that_was_corrected_during_the_rollback(_app: Application) {
    let scratch = Scratch::new();
    let (first, outing) = published_with_a_review(&scratch).await;
    published(scratch.sync(&renamed(3, "Ny")).await);
    publish::rollback("call").await.expect("rolled back");
    review(first, 2, Some(outing)).await;
    assert_eq!(
        shown().await.expect("shown").reviews.len(),
        1,
        "what is active already stays as it is"
    );

    publish::resume("call").await.expect("resumed");

    assert!(shown().await.expect("shown").reviews.is_empty());
}

// ---------------------------------------------------------------------------------------------
// The change ledger
// ---------------------------------------------------------------------------------------------

async fn changes_of(generation: i64) -> i64 {
    db::query!("SELECT count(*) FROM route_changes WHERE generation_id = {generation}")
        .scalar()
        .await
        .expect("a query")
        .expect("a count")
}

#[laravel::test]
async fn a_refused_file_leaves_no_rows_in_the_change_ledger(_app: Application) {
    let scratch = Scratch::new();
    scratch.publish(&catalogue(3)).await;
    published(scratch.sync(&renamed(3, "Ny")).await);
    let mut broken = catalogue(3);
    broken.push(Trail {
        broken: true,
        ..foot(9)
    });
    let rows = count("route_changes").await;

    for _ in 0..2 {
        let outcome = scratch.sync(&broken).await;
        assert!(matches!(outcome, Outcome::Refused { .. }), "{outcome:?}");
    }

    assert_eq!(count("route_changes").await, rows);
}

#[laravel::test]
async fn a_candidate_that_was_never_published_takes_its_ledger_rows_with_it(_app: Application) {
    let scratch = Scratch::new();
    let first = scratch.publish(&catalogue(3)).await;
    // Staged and never derived, as one that fails to derive is left.
    let staged = stage(
        Source::File(scratch.file(&renamed(3, "Ny"))),
        &scratch.0.join("downloads"),
        Limits::default(),
        Some(first),
    )
    .await
    .expect("staged")
    .generation_id;
    assert!(changes_of(staged).await > 0);

    prune::prune().await.expect("pruned");

    assert!(!generations().await.contains(&staged));
    assert_eq!(changes_of(staged).await, 0);
}

#[laravel::test]
async fn what_was_published_keeps_its_rows_in_the_change_ledger(_app: Application) {
    let scratch = Scratch::new();
    scratch.publish(&catalogue(3)).await;
    let (_, second) = published(scratch.sync(&renamed(3, "To")).await);
    published(scratch.sync(&renamed(3, "Tre")).await);
    let rows = changes_of(second).await;
    assert!(rows > 0);
    // Asked about by hand when another is active, it is refused, and recorded as such.
    assert!(matches!(verdict(second, &[]).await, Verdict::Refused(_)));

    published(scratch.sync(&renamed(3, "Fire")).await);

    assert!(!generations().await.contains(&second), "pruned");
    assert_eq!(changes_of(second).await, rows);
}

// ---------------------------------------------------------------------------------------------
// The run lock and readers
// ---------------------------------------------------------------------------------------------

/// Whether the run lock can be taken within five seconds, and lets go of it.
async fn becomes_free() -> bool {
    for _ in 0..100 {
        if let Ok(lock) = RunLock::take().await {
            lock.release().await;

            return true;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    false
}

#[laravel::test]
async fn a_run_that_is_cancelled_lets_go_of_the_lock(_app: Application) {
    let mut ran = false;

    let cancelled = tokio::time::timeout(
        Duration::from_secs(1),
        app::support::route_catalogue::lock::alone(async |_| {
            ran = true;
            std::future::pending::<()>().await;

            Ok(())
        }),
    )
    .await;

    assert!(cancelled.is_err() && ran, "cancelled while it held the lock");
    assert!(becomes_free().await);
}

#[laravel::test]
async fn a_busy_answer_leaves_no_connection_behind(_app: Application) {
    let lock = RunLock::take().await.expect("free");
    for _ in 0..40 {
        let busy = RunLock::take().await;
        assert!(matches!(busy, Err(failure) if failure.reason == Reason::Busy));
    }

    // Sessions whose last word was to ask for a run lock. Other tests of this run hold a few of their own.
    let left = async || {
        db::query!(
            "SELECT count(*) FROM pg_stat_activity
              WHERE state = 'idle' AND query LIKE 'SELECT pg_try_advisory_lock(%pg_backend_pid()%'"
        )
        .use_write_connection()
        .scalar::<i64>()
        .await
        .expect("a query")
        .expect("a count")
    };
    for _ in 0..100 {
        if left().await < 25 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    assert!(left().await < 25, "{} of 40 are still open", left().await);
    lock.release().await;
}

fn sendable<T: Send>(future: T) -> T {
    future
}

#[laravel::test]
async fn a_read_can_be_awaited_by_a_web_handler(_app: Application) {
    let read = publish::read(laravel::now().timestamp(), async |publication| {
        assert_eq!(publication, None);

        db::query!("SELECT count(*) FROM route_publications")
            .scalar::<i64>()
            .await
    });

    assert_eq!(sendable(read).await.expect("read"), Some(0));
}

// ---------------------------------------------------------------------------------------------
// Committed databases: two processes, a killed one and a reader beside a writer
// ---------------------------------------------------------------------------------------------

/// A database of this test's own, migrated by the built program, and an application that uses it.
struct Live {
    name: String,
    url: String,
    app: Application,
    scratch: Scratch,
    /// To the test's usual database: it makes and drops this one, and watches the others' sessions.
    server: db::Connection,
}

impl Live {
    async fn new() -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let config = db::default_connection().expect("a connection").configuration().clone();
        let laravel::config::database::Source::Url(slot) = &config.source else {
            panic!("DATABASE_URL is a URL");
        };
        let (base, rest) = slot.rsplit_once('/').expect("a database in the URL");
        let (database, options) = rest.split_at(rest.find('?').unwrap_or(rest.len()));
        // Named after the configured database, so that another checkout's run is not touched.
        let prefix = format!("{database}_live_");
        let name = format!(
            "{prefix}{}_{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        );
        let url = format!("{base}/{name}{options}");
        let server = db::manager().connect(config.clone()).expect("the server");
        remove_leftovers(&server, &prefix).await;
        server
            .query(db::AssertSqlSafe(format!("CREATE DATABASE {name}")))
            .statement()
            .await
            .expect("a database");

        let scratch = Scratch::new();
        let app = app::configure()
            .for_testing(env!("CARGO_MANIFEST_DIR"))
            .with_envs([
                ("APP_ENV", "testing"),
                ("DATABASE_URL", url.as_str()),
                ("CACHE_STORE", "memory"),
                ("FEATURE_STORE", "memory"),
                ("OTEL_SDK_DISABLED", "true"),
                ("QUEUE_CONNECTION", "sync"),
                ("SESSION_DRIVER", "memory"),
            ])
            .create();
        let live = Self {
            name,
            url,
            app,
            scratch,
            server,
        };
        live.succeed(&["migrate", "--force"]);

        live
    }

    async fn drop_database(self) {
        let name = &self.name;
        self.server
            .query(db::AssertSqlSafe(format!("DROP DATABASE {name} WITH (FORCE)")))
            .statement()
            .await
            .expect("dropped");
    }

    fn command(&self, arguments: &[&str]) -> Command {
        let mut command = Command::new(env!("CARGO_BIN_EXE_turlink-web"));
        command
            .args(arguments)
            .current_dir(env!("CARGO_MANIFEST_DIR"))
            .env("APP_ENV", "testing")
            .env("DATABASE_URL", &self.url)
            .env("ROUTE_CATALOGUE_PATH", self.scratch.0.join("downloads"))
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        command
    }

    fn run(&self, arguments: &[&str]) -> Output {
        self.command(arguments).output().expect("the program runs")
    }

    fn succeed(&self, arguments: &[&str]) {
        let output = self.run(arguments);
        assert!(output.status.success(), "{arguments:?}: {output:?}");
    }

    fn sync(&self, trails: &[Trail]) -> Output {
        let file = self.scratch.file(trails);

        self.run(&["routes:sync", "--file", file.to_str().expect("UTF-8")])
    }

    fn spawn_sync(&self, trails: &[Trail]) -> Child {
        let file = self.scratch.file(trails);

        self.command(&["routes:sync", "--file", file.to_str().expect("UTF-8")])
            .spawn()
            .expect("the program starts")
    }

    fn publish_first(&self) {
        assert_eq!(self.sync(&catalogue(3)).status.code(), Some(4));
        self.succeed(&[
            "routes:publish",
            "1",
            "--reference=test",
            "--override=first_publication",
        ]);
    }

    /// Sessions of this database that are waiting for a lock, or have a transaction open.
    async fn sessions(&self, condition: &str) -> i64 {
        let name = self.name.as_str();
        self.server
            .query(db::AssertSqlSafe(format!(
                "SELECT count(*) FROM pg_stat_activity WHERE datname = '{name}' AND {condition}"
            )))
            .use_write_connection()
            .scalar::<i64>()
            .await
            .expect("a query")
            .expect("a count")
    }

    /// Waits until the program is stopped by a lock of this test's.
    async fn until_blocked(&self, child: &mut Child) {
        for _ in 0..600 {
            if self.sessions("wait_event_type = 'Lock'").await > 0 {
                return;
            }
            assert!(
                child.try_wait().expect("a child").is_none(),
                "it ended before it was stopped"
            );
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("it was never stopped");
    }

    /// Waits until what a killed process had open has been rolled back, and its lock let go of.
    async fn until_quiet(&self) {
        for _ in 0..600 {
            if self.sessions("xact_start IS NOT NULL").await == 0
                && let Ok(lock) = RunLock::take().await
            {
                lock.release().await;

                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("something is still held");
    }
}

/// Drops what an earlier run of this suite left behind when a test of it failed: the databases that nobody is
/// connected to, of processes that are gone. A test beside this one may be a process of its own, and its database is
/// without a connection between two of its commands.
async fn remove_leftovers(server: &db::Connection, prefix: &str) {
    let left = server
        .query(db::AssertSqlSafe(format!(
            "SELECT datname::text FROM pg_database d
              WHERE starts_with(datname, '{prefix}')
                AND NOT EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.datname = d.datname)"
        )))
        .use_write_connection()
        .select_as::<String>()
        .await
        .expect("a query");
    for name in left {
        let maker = name[prefix.len()..].split('_').next().and_then(|id| id.parse().ok());
        let is_gone = maker
            .and_then(Pid::from_raw)
            .is_none_or(|maker| matches!(test_kill_process(maker), Err(Errno::SRCH)));
        if !is_gone {
            continue;
        }
        // Another test of this run may have dropped it first.
        let _ = server
            .query(db::AssertSqlSafe(format!("DROP DATABASE IF EXISTS {name}")))
            .statement()
            .await;
    }
}

/// Runs `statement` in a transaction of this test's, and `meanwhile` before it ends.
async fn holding(statement: &'static str, meanwhile: impl AsyncFnOnce()) {
    db::transaction(async |tx| {
        tx.query(statement).select().await?;
        meanwhile().await;
        Ok(())
    })
    .await
    .expect("the lock is taken and let go of");
}

async fn holding_table(table: &str, meanwhile: impl AsyncFnOnce()) {
    db::transaction(async |tx| {
        tx.query(db::AssertSqlSafe(format!("LOCK TABLE {table} IN EXCLUSIVE MODE")))
            .statement()
            .await?;
        meanwhile().await;
        Ok(())
    })
    .await
    .expect("the lock is taken and let go of");
}

async fn routes_of(generation: i64) -> i64 {
    db::query!("SELECT count(*) FROM route_groups WHERE generation_id = {generation}")
        .scalar()
        .await
        .expect("a query")
        .expect("a count")
}

#[laravel::test]
async fn a_reader_sees_one_publication_while_others_are_published_and_pruned(_app: Application) {
    let live = Live::new().await;
    let inner = live.app.clone();
    inner
        .scope(async || {
            live.publish_first();

            publish::read(laravel::now().timestamp(), async |publication| {
                let publication = publication.expect("published");
                let routes = routes_of(publication.generation_id).await;
                assert_eq!(routes, 6);
                for (walks, name) in [(4, "To"), (5, "Tre")] {
                    assert_eq!(live.sync(&renamed(walks, name)).status.code(), Some(0));
                }
                assert_eq!(routes_of(publication.generation_id).await, routes, "not disturbed");
                assert_eq!(shown().await.expect("shown"), publication, "one snapshot");
                Ok(())
            })
            .await
            .expect("read");

            assert_eq!(routes_of(1).await, 0, "and then it is gone");
            assert_eq!(shown().await.expect("shown").generation_id, 3);
        })
        .await;
    live.drop_database().await;
}

#[laravel::test]
async fn a_read_of_its_own_stops_the_statement_that_asks_what_is_published(_app: Application) {
    let live = Live::new().await;
    let inner = live.app.clone();
    inner
        .scope(async || {
            live.publish_first();
            // Every look at what is published takes three seconds.
            for statement in [
                "ALTER TABLE route_publication_pointer RENAME TO route_publication_pointer_held",
                "CREATE VIEW route_publication_pointer AS
                 SELECT * FROM route_publication_pointer_held WHERE pg_sleep(3)::text IS NOT NULL",
            ] {
                db::transaction(async |tx| tx.query(statement).statement().await)
                    .await
                    .expect("slowed");
            }

            let error = publish::read(laravel::now().timestamp(), async |_| Ok(()))
                .await
                .expect_err("stopped");

            assert!(ran_out_of_time(&error), "{error:?}");
        })
        .await;
    live.drop_database().await;
}

#[laravel::test]
async fn two_processes_never_write_at_once(_app: Application) {
    let live = Live::new().await;
    let inner = live.app.clone();
    inner
        .scope(async || {
            live.publish_first();
            let mut child = None;

            holding("SELECT 1 FROM route_publication_pointer FOR UPDATE", async || {
                let mut running = live.spawn_sync(&renamed(3, "Ny"));
                live.until_blocked(&mut running).await;
                assert_eq!(
                    RunLock::take().await.err().expect("held").reason,
                    Reason::Busy,
                    "before and after its download, and while it decides"
                );
                let second = live.sync(&renamed(3, "Annen"));
                assert_eq!(second.status.code(), Some(75), "{second:?}");
                child = Some(running);
            })
            .await;

            let first = child.expect("spawned").wait_with_output().expect("it ends");
            assert_eq!(first.status.code(), Some(0), "{first:?}");
        })
        .await;
    live.drop_database().await;
}

#[laravel::test]
async fn a_run_killed_just_before_activation_changes_nothing_and_runs_again(_app: Application) {
    let live = Live::new().await;
    let inner = live.app.clone();
    inner
        .scope(async || {
            live.publish_first();
            let before = shown().await.expect("shown");
            let identities = count("route_published_identities").await;

            // It has decided and written the identities, and waits to add the publication.
            holding_table("route_publications", async || {
                let mut child = live.spawn_sync(&renamed(5, "Ny"));
                live.until_blocked(&mut child).await;
                child.kill().expect("killed");
                child.wait().expect("reaped");
            })
            .await;
            live.until_quiet().await;

            assert_eq!(shown().await.expect("shown"), before);
            assert_eq!(count("route_publications").await, 1);
            assert_eq!(count("route_published_identities").await, identities);

            let again = live.sync(&renamed(5, "Ny"));
            assert_eq!(again.status.code(), Some(0), "{again:?}");
            assert_eq!(routes_of(shown().await.expect("shown").generation_id).await, 8);
        })
        .await;
    live.drop_database().await;
}

#[laravel::test]
async fn a_run_killed_just_after_activation_leaves_the_publication_whole(_app: Application) {
    let live = Live::new().await;
    let inner = live.app.clone();
    inner
        .scope(async || {
            live.publish_first();
            assert_eq!(live.sync(&renamed(3, "To")).status.code(), Some(0));

            // The third makes the first one go: the pruning after its activation waits for this row.
            holding("SELECT 1 FROM route_generations WHERE id = 1 FOR UPDATE", async || {
                let mut child = live.spawn_sync(&renamed(3, "Tre"));
                live.until_blocked(&mut child).await;
                child.kill().expect("killed");
                child.wait().expect("reaped");
            })
            .await;
            live.until_quiet().await;

            let publication = shown().await.expect("shown");
            assert_eq!(publication.generation_id, 3);
            assert_eq!(routes_of(3).await, 6);
            assert_eq!(routes_of(1).await, 6, "the pruning was not committed");

            let again = live.sync(&renamed(3, "Tre"));
            assert_eq!(again.status.code(), Some(3), "{again:?}");
            assert_eq!(routes_of(1).await, 0);
        })
        .await;
    live.drop_database().await;
}

#[laravel::test]
async fn a_run_that_loses_its_lock_activates_nothing(_app: Application) {
    let live = Live::new().await;
    let inner = live.app.clone();
    inner
        .scope(async || {
            live.publish_first();
            let before = shown().await.expect("shown");
            let mut child = None;

            holding("SELECT 1 FROM route_publication_pointer FOR UPDATE", async || {
                let mut running = live.spawn_sync(&renamed(3, "Ny"));
                live.until_blocked(&mut running).await;
                // As the server or an operator may end a session. The run's lock goes with it.
                let ended: i64 = db::query!(
                    "SELECT count(pg_terminate_backend(pid)) FROM pg_locks
                      WHERE locktype = 'advisory' AND objsubid = 1 AND granted
                        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
                        AND pid NOT IN (SELECT pid FROM pg_stat_activity WHERE wait_event_type = 'Lock')"
                )
                .scalar()
                .await
                .expect("a query")
                .expect("a count");
                assert_eq!(ended, 1);
                child = Some(running);
            })
            .await;

            let output = child.expect("spawned").wait_with_output().expect("it ends");
            assert_eq!(output.status.code(), Some(1), "{output:?}");
            assert!(
                String::from_utf8_lossy(&output.stderr).contains("lock_lost"),
                "{output:?}"
            );
            assert_eq!(shown().await.expect("shown"), before);
        })
        .await;
    live.drop_database().await;
}

#[laravel::test]
async fn a_catalogue_closed_while_a_run_decides_stays_closed(_app: Application) {
    let live = Live::new().await;
    let inner = live.app.clone();
    inner
        .scope(async || {
            live.publish_first();
            let mut child = None;

            holding("SELECT 1 FROM route_publication_pointer FOR UPDATE", async || {
                let mut running = live.spawn_sync(&renamed(3, "Ny"));
                live.until_blocked(&mut running).await;
                publish::close("licence").await.expect("closed");
                child = Some(running);
            })
            .await;

            let output = child.expect("spawned").wait_with_output().expect("it ends");
            assert_eq!(output.status.code(), Some(6), "{output:?}");
            assert_eq!(shown().await, None);
            assert_eq!(count("route_publications").await, 2);
        })
        .await;
    live.drop_database().await;
}

/// Whether the program ends by itself within `limit`.
async fn ends_within(child: &mut Child, limit: Duration) -> bool {
    let started = std::time::Instant::now();
    while started.elapsed() < limit {
        if child.try_wait().expect("a child").is_some() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    false
}

#[laravel::test]
async fn closing_waits_for_no_activation_that_is_writing_identities(_app: Application) {
    let live = Live::new().await;
    let inner = live.app.clone();
    inner
        .scope(async || {
            assert_eq!(live.sync(&catalogue(3)).status.code(), Some(4));
            let mut spawned = None;

            // The activation stops where it writes its identities.
            holding_table("route_published_identities", async || {
                let mut publishing = live
                    .command(&[
                        "routes:publish",
                        "1",
                        "--reference=test",
                        "--override=first_publication",
                    ])
                    .spawn()
                    .expect("the program starts");
                live.until_blocked(&mut publishing).await;
                let mut closing = live
                    .command(&["routes:close", "--reference=licence"])
                    .spawn()
                    .expect("the program starts");
                let at_once = ends_within(&mut closing, Duration::from_secs(10)).await;
                spawned = Some((publishing, closing, at_once));
            })
            .await;

            let (publishing, closing, at_once) = spawned.expect("spawned");
            let closed = closing.wait_with_output().expect("it ends");
            let published = publishing.wait_with_output().expect("it ends");
            assert!(at_once, "the close waited for the activation");
            assert!(closed.status.success(), "{closed:?}");
            assert_eq!(published.status.code(), Some(6), "{published:?}");
            assert_eq!(count("route_publications").await, 1, "the close alone");
            assert_eq!(count("route_published_identities").await, 0);
        })
        .await;
    live.drop_database().await;
}

// ---------------------------------------------------------------------------------------------
// The switches, and what needs somebody
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn imports_switched_off_fetch_and_stage_nothing_until_they_are_on_again(app: Application) {
    let _offline = offline();
    let scratch = Scratch::new();
    published_from_source(&scratch).await;
    let active = generation_shown().await;

    app.command("routes:imports off --reference=licence-question")
        .await
        .assert_successful()
        .assert_output_contains("Imports are off.");
    app.command("routes:imports off --reference=again")
        .await
        .assert_exit_code(1)
        .assert_error_output_contains("already_off");

    let http = source(WEDNESDAY, file_called(&renamed(3, "Ny"), "\"b\""));
    // A run that is recorded, and a generation that is kept.
    let kept = async || (count("route_sync_runs").await, count("route_generations").await);
    let before = kept().await;
    app.command("routes:sync")
        .await
        .assert_exit_code(7)
        .assert_output_contains("outcome: off");
    let file = scratch.file(&renamed(3, "Ny"));
    let file = file.to_str().expect("UTF-8");
    app.command_args(["routes:sync", "--stage-candidate", "--file", file])
        .await
        .assert_exit_code(7)
        .assert_output_contains("outcome: off");
    http.assert_nothing_sent();
    assert_eq!(kept().await, before, "a run that looks at nothing is no run");
    assert_eq!(generation_shown().await, active);

    // What somebody reviews is no import, and is published as before.
    review(active.expect("shown"), 2, None).await;
    app.command("routes:sync").await.assert_exit_code(7);
    assert_eq!(shown().await.expect("shown").reviews.len(), 1);

    // A dry run writes nothing, and may look.
    app.command("routes:sync --dry-run").await.assert_successful();
    assert!(!http.recorded().is_empty());
    assert_eq!(kept().await, before);

    app.command("routes:imports on --reference=answered")
        .await
        .assert_successful()
        .assert_output_contains("Imports are on.");
    app.command("routes:imports on --reference=again")
        .await
        .assert_exit_code(1)
        .assert_error_output_contains("already_on");
    let _again = source(WEDNESDAY, file_called(&renamed(3, "Ny"), "\"b\""));
    published(run(&scratch.options(Source::National)).await);
    assert_ne!(generation_shown().await, active);
}

#[laravel::test]
async fn the_imports_switch_waits_for_no_run_and_the_follow_switch_needs_none(app: Application) {
    let lock = RunLock::take().await.expect("free");

    // Once "off" is said, nothing is importing: so it is not said beside a run.
    app.command("routes:imports off --reference=call")
        .await
        .assert_exit_code(75)
        .assert_output_contains("outcome: busy");
    assert!(switches::off(Switch::Imports).await.expect("a query").is_none());
    // New starts are stopped at once, whatever runs.
    app.command("routes:follow off --reference=call")
        .await
        .assert_successful();
    assert!(switches::off(Switch::Follow).await.expect("a query").is_some());
    drop(lock);

    app.command("routes:follow maybe --reference=call")
        .await
        .assert_exit_code(2);
    app.command_args(["routes:follow", "on", "--reference", ""])
        .await
        .assert_exit_code(1);
    assert!(switches::off(Switch::Follow).await.expect("a query").is_some());
}

/// What `routes:status` lists as needing somebody, `hours` from now.
async fn needs(hours: u64) -> Vec<String> {
    let moment = laravel::now().timestamp() + Duration::from_secs(3600 * hours);

    status(moment).await.expect("a status").needs(None)
}

#[track_caller]
fn says(lines: &[String], words: &str) {
    assert!(lines.iter().any(|line| line.contains(words)), "{words:?} in {lines:?}");
}

#[laravel::test]
async fn status_asks_for_nobody_until_two_daily_checks_are_missed(app: Application) {
    let _offline = offline();
    let scratch = Scratch::new();
    says(&needs(0).await, "Nothing has been published");
    published_from_source(&scratch).await;

    assert_eq!(needs(0).await, Vec::<String>::new());
    assert_eq!(needs(49).await, Vec::<String>::new());
    let late = needs(51).await;
    assert_eq!(late.len(), 1, "{late:?}");
    says(&late, "two daily checks are missed");
    // How long the file has been the same is measured to the last check: nothing is known of it since.
    assert_eq!(needs(24 * 15).await.len(), 1, "{:?}", needs(24 * 15).await);

    app.command("routes:status --check")
        .await
        .assert_successful()
        .assert_output_contains("needs somebody: nothing");
    app.travel(3.days());
    app.command("routes:status --check")
        .await
        .assert_exit_code(8)
        .assert_output_contains("two daily checks are missed");
    // Without the flag it is told, and is no failure.
    app.command("routes:status").await.assert_successful();

    // Nobody is meant to look while a person has stopped it: that is said, and asks for nobody.
    switches::turn(Switch::Imports, true, "licence-question")
        .await
        .expect("off");
    assert_eq!(needs(24 * 15).await, Vec::<String>::new());
    app.command("routes:status --check")
        .await
        .assert_successful()
        .assert_output_contains("Imports are off since")
        .assert_output_contains("licence-question");
    switches::turn(Switch::Imports, false, "answered").await.expect("on");
    publish::close("licence-gone").await.expect("closed");
    assert_eq!(needs(24 * 15).await, Vec::<String>::new());
    app.command("routes:status --check")
        .await
        .assert_successful()
        .assert_output_contains("The catalogue is closed since");
}

#[laravel::test]
async fn status_tells_of_a_refused_file_failed_runs_and_what_waits(app: Application) {
    let _offline = offline();
    let scratch = Scratch::new();
    scratch.publish(&catalogue(30)).await;
    let failing = || source(WEDNESDAY, client::sequence().push(503).when_empty(503));

    let _one = failing();
    app.command("routes:sync").await.assert_exit_code(1);
    assert_eq!(needs(0).await, Vec::<String>::new(), "one failure is the weather");
    app.command("routes:sync").await.assert_exit_code(1);
    assert_eq!(needs(0).await, Vec::<String>::new(), "and so are two of one day");
    db::query!(
        "UPDATE route_sync_runs SET started_at = started_at - interval '1 day'
          WHERE id = (SELECT min(id) FROM route_sync_runs WHERE outcome = 'failed')"
    )
    .update()
    .await
    .expect("aged");
    let lines = needs(0).await;
    says(
        &lines,
        "Runs have failed on 2 days since the source last answered (http_status)",
    );
    says(&lines, "run routes:sync");

    // An answer in between starts the count anew.
    assert_eq!(scratch.sync(&catalogue(30)).await, Outcome::Unchanged);
    app.command("routes:sync").await.assert_exit_code(1);
    assert_eq!(needs(0).await, Vec::<String>::new());

    let without_cycling: Vec<Trail> = catalogue(30)
        .into_iter()
        .filter(|trail| trail.family != CYCLE)
        .collect();
    assert!(matches!(scratch.sync(&without_cycling).await, Outcome::Refused { .. }));
    let lines = needs(0).await;
    assert_eq!(lines.len(), 1, "{lines:?}");
    says(&lines, "refused the source's file (family_missing:cycle)");

    held(scratch.sync(&catalogue(20)).await, &["activity_drop:walking"]);
    let lines = needs(0).await;
    assert_eq!(lines.len(), 1, "{lines:?}");
    says(&lines, "held for: activity_drop:walking");
    // The source has what is shown again: no run would take the held one up, so nobody is asked for.
    assert_eq!(scratch.sync(&catalogue(30)).await, Outcome::Unchanged);
    assert_eq!(needs(0).await, Vec::<String>::new());
    held(scratch.sync(&catalogue(20)).await, &["activity_drop:walking"]);
    app.command("routes:status")
        .await
        .assert_output_contains("rejected     0 features left out of what is shown, 1 runs refused in 30 days");
}

#[laravel::test]
async fn an_operator_reads_an_outing_by_what_the_page_calls_its_route_and_paths_apart(app: Application) {
    let scratch = Scratch::new();
    // Number 1 has its name on one segment and none on the other, number 2 none at all, and there is a path under a
    // made-up number.
    let rest = Trail {
        id: "x1".to_owned(),
        name: "",
        north: 6_660_000,
        ..foot(1)
    };
    let numbered = Trail { name: "", ..foot(2) };
    let path = Trail {
        id: "p1".to_owned(),
        number: "F_1".to_owned(),
        name: "",
        ..foot(7)
    };
    let mut trails = catalogue(1);
    trails.extend([numbered.clone(), rest.clone(), path]);
    let generation = scratch.publish(&trails).await;
    let (named, by_number) = (identity(generation, "1").await, identity(generation, "2").await);
    let mut outings = Vec::new();
    // Two over the same segment: there, and there and back.
    for (trail, route, is_back) in [
        (&rest, named, false),
        (&rest, named, true),
        (&numbered, by_number, false),
    ] {
        let mut document = walk(trail, route, None, None);
        if is_back {
            (document.finish, document.end) = (Finish::ReturnSameWay, None);
        }
        let stored = store(&document, generation, &Ceilings::default(), laravel::now().timestamp()).await;
        outings.push(stored.unwrap_or_else(|unfit| panic!("stored: {unfit}")).outing);
    }
    published(scratch.sync(&trails).await);

    app.command("routes:status")
        .await
        .assert_output_contains("walking      2")
        .assert_output_contains("paths        1")
        .assert_output_contains("reviewed     2 of 5 routes have an outing that may be followed");
    // The way of the first two has no name of its own: the name is its route's.
    app.command_args(["routes:outings", &generation.to_string()])
        .await
        .assert_successful()
        .assert_output_contains("\"Testløypa\"")
        .assert_output_contains("called by its number \"2\"")
        .assert_output_missing("no name");
    app.command_args(["routes:suspend", &outings[0].to_string(), "--reference=call"])
        .await
        .assert_successful()
        .assert_output_contains(&format!("outing {} \"Testløypa\"", outings[1]));
    let moment = laravel::now().timestamp() + Duration::from_secs(86_400 * 400);
    let lines = status(moment).await.expect("a status").needs(None);
    says(&lines, &format!("outing {} (\"Testløypa\")", outings[1]));
    says(&lines, &format!("outing {} (called by its number \"2\")", outings[2]));
}

#[laravel::test]
async fn status_names_each_review_that_runs_out_and_counts_what_is_covered(app: Application) {
    let scratch = Scratch::new();
    let generation = scratch.publish(&catalogue(3)).await;
    let outing = review(generation, 2, None).await;
    published(scratch.sync(&catalogue(3)).await);

    assert_eq!(needs(0).await, Vec::<String>::new());
    let (database,) = db::query!("SELECT current_database()::text")
        .select_one_as::<(String,)>()
        .await
        .expect("answered")
        .expect("one row");
    app.command("routes:status")
        .await
        .assert_output_contains(&format!("database     {database}, APP_ENV testing"))
        .assert_output_contains("coverage     0 km of line in 2 squares of 100 km")
        .assert_output_contains("reviewed     1 of 6 routes have an outing that may be followed")
        .assert_output_contains("last file    staged at");

    let status_in = async |days: u64| {
        let moment = laravel::now().timestamp() + Duration::from_secs(86_400 * days);

        status(moment).await.expect("a status")
    };
    let far = status_in(400).await;
    let named = far.expiring.first().expect("the review");
    assert_eq!(named.outing, outing);
    let lines = far.needs(None);
    says(&lines, &format!("The review of outing {outing}"));
    says(&lines, &format!("ran out on {}", named.recheck_on));
    assert_eq!(far.coverage.followable, 0);

    // A suspended outing, and one whose review no longer holds in what is shown, ask nobody: a new review would
    // change nothing for them. Both stay among the facts.
    suspend(outing, "call").await.expect("suspended");
    let suspended = status_in(400).await;
    assert!(
        !suspended.needs(None).iter().any(|line| line.contains("review of")),
        "{:?}",
        suspended.needs(None)
    );
    assert_eq!(suspended.expiring.len(), 1);
    lift(outing, "call").await.expect("lifted");
    says(&status_in(400).await.needs(None), "The review of outing");
    db::query!("DELETE FROM route_outing_outcomes")
        .delete()
        .await
        .expect("deleted");
    db::query!(
        "INSERT INTO route_outing_outcomes (generation_id, review_id, lapse)
         SELECT {generation}, id, 'changed' FROM route_reviews"
    )
    .insert()
    .await
    .expect("lapsed");
    let lapsed = status_in(400).await;
    assert!(
        !lapsed.needs(None).iter().any(|line| line.contains("review of")),
        "{:?}",
        lapsed.needs(None)
    );
    assert_eq!(lapsed.expiring.len(), 1);

    switches::turn(Switch::Follow, true, "call").await.expect("off");
    app.command("routes:status")
        .await
        .assert_output_contains("Follow is off since")
        .assert_output_contains("none while Follow is off");
}

#[laravel::test]
async fn status_asks_for_room_and_for_the_maps_paths(_app: Application) {
    let scratch = Scratch::new();
    let generation = scratch.publish(&catalogue(3)).await;
    let room = |free_bytes| Space {
        free_bytes,
        catalogue_bytes: 0,
    };
    let shown = status(laravel::now().timestamp()).await.expect("a status");

    assert_eq!(shown.needs(Some(room(3 << 30))), Vec::<String>::new());
    says(&shown.needs(Some(room(5 << 20))), "Only 5 MiB are free");

    db::query!("DELETE FROM route_tile_sets WHERE generation_id = {generation}")
        .delete()
        .await
        .expect("deleted");
    says(&needs(0).await, "run routes:tiles");
}

#[laravel::test]
async fn status_asks_for_a_held_file_that_was_published_before(app: Application) {
    let scratch = Scratch::new();
    scratch.publish(&catalogue(30)).await;
    let second = held(scratch.sync(&catalogue(20)).await, &["activity_drop:walking"]);
    by_hand(second, &["activity_drop:walking"]).await;
    assert_eq!(needs(0).await, Vec::<String>::new(), "published since it was told of");
    publish::rollback("call").await.expect("rolled back");
    assert_eq!(needs(0).await, Vec::<String>::new(), "rolled back on purpose");
    publish::resume("call").await.expect("resumed");
    assert_eq!(needs(0).await, Vec::<String>::new(), "no run has held it since");
    app.command("routes:status")
        .await
        .assert_output_contains("  next sync    takes generation");

    // The run takes the generation that was rolled back from up again, and holds it.
    assert_eq!(
        held(scratch.sync(&catalogue(20)).await, &["activity_drop:walking"]),
        second
    );
    // What holds it is what a sync leads to now.
    app.command("routes:status").await.assert_output_missing("next sync");

    let lines = needs(0).await;
    assert_eq!(lines.len(), 1, "{lines:?}");
    says(
        &lines,
        &format!("Candidate generation {second} waits for a person, held for: activity_drop:walking"),
    );
    app.command("routes:status --check")
        .await
        .assert_exit_code(8)
        .assert_output_contains(&format!("candidate    {second}\n"))
        .assert_output_contains("held for     activity_drop:walking");
}

#[laravel::test]
async fn status_asks_for_no_candidate_while_a_person_has_said_to_wait(app: Application) {
    let scratch = Scratch::new();
    scratch.publish(&catalogue(30)).await;
    published(scratch.sync(&renamed(30, "Ny")).await);
    publish::rollback("the-rollback").await.expect("rolled back");
    let Outcome::Pinned {
        generation_id: Some(waiting),
        ..
    } = scratch.sync(&catalogue(20)).await
    else {
        panic!("a candidate behind the pin");
    };
    let candidate = format!("candidate    {waiting}\n");
    let waits = format!("Candidate generation {waiting} waits");

    // Behind the pin it is a fact.
    assert_eq!(needs(0).await, Vec::<String>::new());
    app.command("routes:status --check")
        .await
        .assert_successful()
        .assert_output_contains(&candidate);
    // Closing and reopening keep the pin, and it is still told by the rollback's own word.
    publish::close("a-rights-question").await.expect("closed");
    assert_eq!(needs(0).await, Vec::<String>::new());
    publish::reopen("answered").await.expect("reopened");
    app.command("routes:status")
        .await
        .assert_output_contains("A rollback holds what is shown since ")
        .assert_output_contains(": the-rollback. No sync publishes until routes:resume.");

    publish::resume("call").await.expect("resumed");
    says(&needs(0).await, &waits);
    // Held for reasons, it can be published by hand also while imports are off.
    switches::turn(Switch::Imports, true, "call").await.expect("off");
    says(&needs(0).await, &waits);
    switches::turn(Switch::Imports, false, "call").await.expect("on");
    publish::close("call").await.expect("closed");
    assert_eq!(needs(0).await, Vec::<String>::new());
    app.command("routes:status").await.assert_output_contains(&candidate);
}

#[laravel::test]
async fn status_asks_for_no_sync_of_a_candidate_while_imports_are_off(app: Application) {
    let scratch = Scratch::new();
    scratch.publish(&catalogue(30)).await;
    published(scratch.sync(&renamed(30, "Ny")).await);
    publish::rollback("call").await.expect("rolled back");
    let Outcome::Pinned {
        generation_id: Some(waiting),
        ..
    } = scratch.sync(&renamed(30, "Nyere")).await
    else {
        panic!("a candidate behind the pin");
    };
    publish::resume("call").await.expect("resumed");
    says(
        &needs(0).await,
        &format!("Candidate generation {waiting} waits to be published: run routes:sync."),
    );

    // Nothing holds it, so only a sync publishes it, and that fetches nothing now.
    switches::turn(Switch::Imports, true, "call").await.expect("off");

    assert_eq!(needs(0).await, Vec::<String>::new());
    app.command("routes:status")
        .await
        .assert_output_contains(&format!("candidate    {waiting}\n"));
}

#[laravel::test]
async fn status_says_that_a_correction_waits_for_a_sync(app: Application) {
    let scratch = Scratch::new();
    let generation = scratch.publish(&catalogue(3)).await;
    let route = identity(generation, "1").await;
    corrected(route, Correction::Own).await;
    let fact = format!("  not synced   correction of route {route}\n");
    let waits = format!("A correction of route {route} is not taken up: run routes:sync.");

    let lines = needs(0).await;
    assert_eq!(lines.len(), 1, "{lines:?}");
    says(&lines, &waits);
    app.command("routes:status").await.assert_output_contains(&fact);

    // A fact while a sync cannot take it up, or would publish nothing.
    switches::turn(Switch::Imports, true, "call").await.expect("off");
    assert_eq!(needs(0).await, Vec::<String>::new());
    app.command("routes:status").await.assert_output_contains(&fact);
    switches::turn(Switch::Imports, false, "call").await.expect("on");
    publish::close("call").await.expect("closed");
    assert_eq!(needs(0).await, Vec::<String>::new());
    app.command("routes:status").await.assert_output_contains(&fact);
    publish::reopen("call").await.expect("reopened");

    let candidate = held(scratch.sync(&catalogue(3)).await, &["corrections=1"]);

    let lines = needs(0).await;
    assert_eq!(lines.len(), 1, "{lines:?}");
    says(&lines, &format!("Candidate generation {candidate} waits for a person"));
    app.command("routes:status").await.assert_output_missing("not synced");
}

#[laravel::test]
async fn status_names_the_step_that_comes_before_a_sync(app: Application) {
    // Taking a person's word back is never among what needs somebody.
    let never = |lines: &[String]| {
        assert!(
            !lines
                .iter()
                .any(|line| line.contains("routes:resume") || line.contains("routes:reopen")),
            "{lines:?}"
        );
    };
    switches::turn(Switch::Imports, true, "call").await.expect("off");
    says(
        &needs(0).await,
        "Nothing has been published: run routes:imports on, then routes:sync",
    );
    switches::turn(Switch::Imports, false, "call").await.expect("on");

    let scratch = Scratch::new();
    let first = scratch.publish(&catalogue(3)).await;
    review(first, 3, None).await;
    published(scratch.sync(&catalogue(3)).await);
    published(scratch.sync(&renamed(3, "Ny")).await);
    publish::rollback("call").await.expect("rolled back");
    // A review stored now is served by no publication until a sync, which a pin does not let publish: a fact.
    let outing = review(first, 2, None).await;
    let fact = format!("  not synced   review of outing {outing}\n");
    assert_eq!(needs(0).await, Vec::<String>::new());
    app.command("routes:status").await.assert_output_contains(&fact);
    // The one that is served runs out in its time: the work of a new review can be done under the pin.
    let lines = needs(24 * 400).await;
    says(
        &lines,
        "it cannot be followed. A new review is shown only once the pin of the rollback is lifted.",
    );
    never(&lines);
    let soon = needs(24 * 150).await;
    says(
        &soon,
        "review it again before that day. A new review is shown only once the pin of the rollback is lifted.",
    );
    never(&soon);

    // Made by other rules than this program's.
    db::query!("ALTER TABLE route_publications DISABLE TRIGGER kept")
        .statement()
        .await
        .expect("disabled");
    db::query!("UPDATE route_publications SET derivation_version = 0")
        .update()
        .await
        .expect("older");
    let lines = needs(0).await;
    says(&lines, "is not shown, and no sync publishes while a rollback holds it");
    never(&lines);
    publish::resume("call").await.expect("resumed");
    db::query!("UPDATE route_publications SET derivation_version = 0")
        .update()
        .await
        .expect("older");
    says(&needs(0).await, "is not shown: run routes:sync.");
    switches::turn(Switch::Imports, true, "call").await.expect("off");
    says(
        &needs(0).await,
        "is not shown: run routes:imports on, then routes:sync.",
    );
    switches::turn(Switch::Imports, false, "call").await.expect("on");

    // Closed, neither the review that runs out nor the one that is not published asks for anybody.
    publish::close("call").await.expect("closed");
    db::query!("UPDATE route_publications SET derivation_version = 0")
        .update()
        .await
        .expect("older");
    let lines = needs(24 * 400).await;
    assert!(
        !lines
            .iter()
            .any(|line| line.contains("not shown") || line.contains("review")),
        "{lines:?}"
    );
    never(&lines);
    app.command("routes:status")
        .await
        .assert_output_contains(&fact)
        .assert_output_contains("made by other rules than this program's: after routes:reopen, run routes:sync.");
}

#[laravel::test]
async fn status_only_notes_older_rules_whose_publication_is_still_shown(app: Application) {
    // Of derivation 4, which this program still reads (`publish::READABLE_DERIVATIONS`).
    let of_the_rules_before = || async {
        db::query!("UPDATE route_publications SET derivation_version = 4")
            .update()
            .await
            .expect("older");
    };
    let note = "made by older rules than this program's and is shown";

    let scratch = Scratch::new();
    scratch.publish(&catalogue(3)).await;
    published(scratch.sync(&renamed(3, "Ny")).await);
    db::query!("ALTER TABLE route_publications DISABLE TRIGGER kept")
        .statement()
        .await
        .expect("disabled");
    of_the_rules_before().await;

    assert_eq!(needs(0).await, Vec::<String>::new());
    app.command("routes:status --check")
        .await
        .assert_successful()
        .assert_output_contains(&format!("{note}: run routes:sync when you can."))
        .assert_output_missing("is not shown");
    switches::turn(Switch::Imports, true, "call").await.expect("off");
    app.command("routes:status").await.assert_output_contains(&format!(
        "{note}: run routes:imports on, then routes:sync when you can."
    ));
    switches::turn(Switch::Imports, false, "call").await.expect("on");

    // Held by a rollback, it is shown all the same: nothing asks for the pin to be lifted.
    publish::rollback("call").await.expect("rolled back");
    of_the_rules_before().await;
    assert_eq!(needs(0).await, Vec::<String>::new());
    app.command("routes:status --check")
        .await
        .assert_successful()
        .assert_output_contains(&format!("{note}: a rollback holds it, which is no reason to lift it."))
        .assert_output_missing("is not shown");

    publish::close("call").await.expect("closed");
    of_the_rules_before().await;
    app.command("routes:status")
        .await
        .assert_output_contains(
            "made by older rules than this program's: after routes:reopen, run routes:sync when you can.",
        )
        .assert_output_missing("and is shown");
}

#[laravel::test]
async fn status_asks_for_a_sync_when_a_stored_review_is_not_published(_app: Application) {
    let scratch = Scratch::new();
    let generation = scratch.publish(&catalogue(3)).await;
    let outing = review(generation, 2, None).await;

    let lines = needs(0).await;
    assert_eq!(lines.len(), 1, "{lines:?}");
    says(
        &lines,
        &format!("A stored review of outing {outing} is not published: run routes:sync."),
    );
    // Reviews are published also while imports are off.
    switches::turn(Switch::Imports, true, "call").await.expect("off");
    says(&needs(0).await, "is not published: run routes:sync.");
    switches::turn(Switch::Imports, false, "call").await.expect("on");

    published(scratch.sync(&catalogue(3)).await);
    assert_eq!(needs(0).await, Vec::<String>::new());
    // A later version of the same outing is another review to publish.
    review(generation, 2, Some(outing)).await;
    says(&needs(0).await, "is not published: run routes:sync.");
}

/// Makes every run so far this much older.
async fn aged(days: i32) {
    db::query!("UPDATE route_sync_runs SET started_at = started_at - make_interval(days => {days})")
        .update()
        .await
        .expect("aged");
}

#[laravel::test]
async fn a_file_that_stays_the_same_is_counted_from_when_the_source_last_took_it_up(_app: Application) {
    let scratch = Scratch::new();
    scratch.publish(&catalogue(30)).await;
    aged(20).await;
    assert_eq!(scratch.sync(&catalogue(30)).await, Outcome::Unchanged);
    let same = "the same for 20 days at the last check";
    says(&needs(0).await, same);

    // Another file comes and is held, and the source goes back: it counts from when it came back.
    held(scratch.sync(&catalogue(20)).await, &["activity_drop:walking"]);
    assert_eq!(scratch.sync(&catalogue(30)).await, Outcome::Unchanged);
    assert!(!needs(0).await.iter().any(|line| line.contains("the same for")));
    aged(20).await;
    assert_eq!(scratch.sync(&catalogue(30)).await, Outcome::Unchanged);
    says(&needs(0).await, same);

    // And when the other was published, the first is a new file when it returns.
    published(scratch.sync(&renamed(30, "Ny")).await);
    aged(20).await;
    published(scratch.sync(&catalogue(30)).await);
    assert!(!needs(0).await.iter().any(|line| line.contains("the same for")));
}

#[laravel::test]
async fn a_file_that_the_source_went_back_to_counts_from_then(_app: Application) {
    let scratch = Scratch::new();
    scratch.publish(&catalogue(30)).await;
    let other = held(scratch.sync(&catalogue(20)).await, &["activity_drop:walking"]);
    aged(20).await;
    let same = |lines: &[String]| lines.iter().any(|line| line.contains("the same for"));

    // The other file again after the first: its generation is taken up, not staged anew.
    assert_eq!(scratch.sync(&catalogue(30)).await, Outcome::Unchanged);
    assert_eq!(
        held(scratch.sync(&catalogue(20)).await, &["activity_drop:walking"]),
        other
    );
    assert!(!same(&needs(0).await), "{:?}", needs(0).await);
    aged(20).await;
    held(scratch.sync(&catalogue(20)).await, &["activity_drop:walking"]);
    says(&needs(0).await, "the same for 20 days at the last check");

    // Under a pin a run names a candidate, or none when the source has what is shown.
    published(scratch.sync(&renamed(30, "Ny")).await);
    publish::rollback("call").await.expect("rolled back");
    let back = scratch.sync(&renamed(30, "Ny")).await;
    assert!(matches!(back, Outcome::Pinned { .. }), "{back:?}");
    aged(20).await;
    scratch.sync(&catalogue(30)).await;
    scratch.sync(&renamed(30, "Ny")).await;

    assert!(!same(&needs(0).await), "{:?}", needs(0).await);
    aged(20).await;
    scratch.sync(&renamed(30, "Ny")).await;
    says(&needs(0).await, "the same for 20 days at the last check");
}

#[laravel::test]
async fn what_is_kept_of_a_pruning_is_what_is_there(app: Application) {
    let scratch = Scratch::new();
    let first = scratch.publish(&catalogue(3)).await;
    published(scratch.sync(&renamed(3, "Ny")).await);
    published(scratch.sync(&renamed(3, "Nyere")).await);
    // What a rollback from here goes to is kept, and what it would go to after that is gone already.
    publish::rollback("call").await.expect("rolled back");
    let there = db::query!("SELECT id FROM route_generations ORDER BY id")
        .select_as::<i64>()
        .await
        .expect("a query");
    assert!(!there.contains(&first), "{there:?}");

    let result = app.command("routes:prune").await;

    let left = db::query!("SELECT id FROM route_generations ORDER BY id")
        .select_as::<i64>()
        .await
        .expect("a query");
    let left: Vec<String> = left.iter().map(ToString::to_string).collect();
    result
        .assert_successful()
        .assert_output_contains(&format!("  kept         {}\n", left.join(", ")));
}

#[laravel::test]
async fn a_suspension_is_listed_also_when_the_route_is_gone(app: Application) {
    let scratch = Scratch::new();
    let generation = scratch.publish(&catalogue(3)).await;
    let outing = review(generation, 3, None).await;
    published(scratch.sync(&catalogue(3)).await);
    let without = held(scratch.sync(&catalogue(2)).await, &[&format!("review_lost:{outing}")]);
    app.command(&format!("routes:outings {without}"))
        .await
        .assert_output_contains("walking, one_way, withdrawn, holds until");

    suspend(outing, "call").await.expect("suspended");

    app.command(&format!("routes:outings {without}"))
        .await
        .assert_output_contains("walking, one_way, withdrawn, suspended, holds until");
    // Where the route is, it is the one reason, said once.
    app.command(&format!("routes:outings {generation}"))
        .await
        .assert_output_contains("walking, one_way, suspended, holds until");
}

#[laravel::test]
async fn suspending_and_lifting_name_the_other_outings_over_the_same_way(app: Application) {
    let scratch = Scratch::new();
    let generation = scratch.publish(&catalogue(3)).await;
    // Two outings over one way, and one elsewhere. (A correction leaves two that go exactly alike, under two ids of
    // the route; on one route the second has to differ, so it comes back.)
    let first = review(generation, 2, None).await;
    let mut back = walk(&foot(2), identity(generation, "2").await, None, None);
    back.finish = Finish::ReturnSameWay;
    back.end = None;
    let second = store(&back, generation, &Ceilings::default(), laravel::now().timestamp())
        .await
        .expect("stored")
        .outing;
    let elsewhere = review(generation, 3, None).await;
    published(scratch.sync(&catalogue(3)).await);
    let name = foot(2).name;
    let named = format!("  outing {second} \"{name}\"");
    let still = "Not suspended, and over some of the same segments. Suspend each that is the same way:";

    app.command(&format!("routes:suspend {first} --reference=call"))
        .await
        .assert_successful()
        .assert_output_contains(still)
        .assert_output_contains(&named)
        .assert_output_missing(&elsewhere.to_string());
    app.command(&format!("routes:suspend {second} --reference=call"))
        .await
        .assert_successful()
        .assert_output_missing(still);
    app.command(&format!("routes:lift {first} --reference=call"))
        .await
        .assert_successful()
        .assert_output_contains("Still suspended, and over some of the same segments. Lift each that is the same way:")
        .assert_output_contains(&named);
    app.command(&format!("routes:lift {second} --reference=call"))
        .await
        .assert_successful()
        .assert_output_missing("Still suspended");

    app.command(&format!("routes:outings {generation}"))
        .await
        .assert_successful()
        .assert_output_contains(&format!("  \"{name}\"\n"));
}

#[laravel::test]
async fn a_route_found_while_the_catalogue_is_closed_is_not_said_to_be_followable_now(app: Application) {
    let scratch = Scratch::new();
    let generation = scratch.publish(&catalogue(3)).await;
    review(generation, 2, None).await;
    published(scratch.sync(&catalogue(3)).await);
    let name = foot(2).name;
    app.command_args(["routes:find", name])
        .await
        .assert_output_contains("follow       can be followed\n");

    publish::close("call").await.expect("closed");

    app.command_args(["routes:find", name])
        .await
        .assert_output_contains("follow       can be followed once the catalogue is reopened\n")
        .assert_output_missing("follow       can be followed\n");
}

#[laravel::test]
async fn the_practice_files_give_the_answers_their_document_says(app: Application) {
    let bin = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("bin");
    let table = fs::read_to_string(bin.join("../docs/route-catalogue-practice.md")).expect("the document");
    // What `make routes-practice` runs, and twice: the same bytes, or a file given again would not be unchanged.
    let scratch = Scratch::new();
    let [folder, again] = ["practice", "again"].map(|name| scratch.0.join(name));
    for into in [&folder, &again] {
        let made = std::process::Command::new("bash")
            .arg(bin.join("routes-practice.sh"))
            .arg(into)
            .output()
            .expect("bash runs");
        assert!(made.status.success(), "{}", String::from_utf8_lossy(&made.stderr));
    }
    // The words between backticks of a cell.
    let quoted = |cell: &str| -> Vec<String> { cell.split('`').skip(1).step_by(2).map(str::to_owned).collect() };
    let rows: Vec<(String, Vec<String>)> = table
        .lines()
        .filter(|line| {
            line.strip_prefix("| ")
                .is_some_and(|rest| rest.starts_with(char::is_numeric))
        })
        .map(|line| {
            let cells: Vec<&str> = line.split('|').collect();

            (cells[2].trim().to_owned(), quoted(cells[3]))
        })
        .collect();
    assert_eq!(rows.len(), 10);

    let mut held_for: Vec<String> = Vec::new();
    for (give, answer) in rows {
        let file = quoted(&give).into_iter().find(|word| word.ends_with(".zip"));
        if give.starts_with("answer `yes`") {
            let question = db::query!("SELECT max(id) FROM route_identity_questions")
                .scalar::<i64>()
                .await
                .expect("a question")
                .expect("asked");
            app.command(&format!("routes:answer {question} yes --reference=practice"))
                .await
                .assert_successful();
        }
        let mut arguments = vec!["routes:sync".to_owned(), "--reference=practice".to_owned()];
        if let Some(file) = &file {
            assert_eq!(
                fs::read(folder.join(file)).expect("an archive"),
                fs::read(again.join(file)).expect("an archive"),
                "{file}"
            );
            let file = folder.join(file);
            arguments.extend(["--file".to_owned(), file.to_str().expect("UTF-8").to_owned()]);
        } else {
            assert!(give.starts_with("publish it"), "{give}");
            let generation = db::query!("SELECT max(id) FROM route_generations")
                .scalar::<i64>()
                .await
                .expect("a generation")
                .expect("staged");
            arguments = vec![
                "routes:publish".to_owned(),
                generation.to_string(),
                "--reference=practice".to_owned(),
            ];
            arguments.extend(held_for.iter().map(|reason| format!("--override={reason}")));
        }

        let result = app.command_args(arguments).await;

        let said = result.output();
        let told: Vec<String> = said
            .lines()
            .filter_map(|line| {
                line.strip_prefix("  held for ")
                    .or_else(|| line.strip_prefix("  refused for "))
            })
            .map(|reason| reason.trim().to_owned())
            .collect();
        let (outcome, reasons) = answer.split_first().expect("an outcome");
        assert!(said.contains(&format!("outcome: {outcome}\n")), "{give}: {said}");
        if outcome == "failed" {
            result.assert_error_output_contains(&reasons[0]);
        } else {
            assert_eq!(told, reasons, "{give}: {said}");
        }
        held_for = told;
    }
}

#[laravel::test]
async fn status_says_in_words_that_the_migrations_have_not_run(app: Application) {
    // As before this program's newest migration: undone again when the test ends.
    db::query!("DROP TABLE route_switch_events")
        .statement()
        .await
        .expect("dropped");

    app.command("routes:status")
        .await
        .assert_exit_code(1)
        .assert_output_contains("run the migrations");
    app.command("routes:status --check").await.assert_exit_code(8);
}

// ---------------------------------------------------------------------------------------------
// Two names under one number, stretches, and the change of the rules that tell routes apart
// ---------------------------------------------------------------------------------------------

/// The public identity of the route of a generation with this name.
async fn identity_named(generation: i64, name: &str) -> Uuid {
    // A name is kept in the form it is compared in.
    let name = name.to_lowercase();
    db::query!(
        "SELECT i.public_id FROM route_groups g JOIN route_identities i ON i.id = g.identity_id
          WHERE g.generation_id = {generation} AND g.name_key = {name}"
    )
    .scalar()
    .await
    .expect("a query")
    .expect("the route")
}

#[laravel::test]
async fn two_names_under_one_number_are_two_routes_wherever_one_is_read(app: Application) {
    let scratch = Scratch::new();
    // The second begins where the first ends.
    let alfa = Trail {
        name: "Alfastien",
        ..foot(3)
    };
    let beta = Trail {
        number: "3".to_owned(),
        name: "Betastien",
        east: alfa.east + 50,
        north: alfa.north + 20,
        ..foot(4)
    };
    let mut trails = catalogue(2);
    trails.extend([alfa.clone(), beta.clone()]);
    let generation = scratch.publish(&trails).await;
    let (one, other) = (
        identity_named(generation, "Alfastien").await,
        identity_named(generation, "Betastien").await,
    );
    assert_ne!(one, other);

    let [west, south] = to_longitude_latitude([262_000.0, 6_649_000.0]);
    let [east, north] = to_longitude_latitude([263_000.0, 6_651_000.0]);
    let search = app
        .post("/api/routes/search")
        .json(serde_json::json!({
            "box": [west, south, east, north], "activities": ["walking"], "limit": 10, "text": "betastien"
        }))
        .await;
    search.assert_status(200);
    let answer = search.json();
    let [found] = &answer["results"].as_array().expect("results")[..] else {
        panic!("one route: {answer}");
    };
    assert_eq!(
        (&found["id"], &found["name"]),
        (&other.to_string().into(), &"Betastien".into())
    );

    let preview = app.get(format!("/api/routes/{other}")).await;
    preview.assert_status(200);
    assert_eq!(preview.json()["result"]["name"], "Betastien");

    let line = app.get(format!("/api/routes/{other}/line")).await;
    line.assert_status(200);
    let lines = line.json()["lines"].clone();
    let [only] = &lines.as_array().expect("lines")[..] else {
        panic!("one line: {lines}");
    };
    assert_eq!(only.as_array().expect("places").len(), 3, "its own segment alone");

    // An outing along one of them holds; on into the other it does not.
    let mut document = walk(&alfa, one, None, None);
    store(&document, generation, &Ceilings::default(), laravel::now().timestamp())
        .await
        .unwrap_or_else(|unfit| panic!("stored: {unfit}"));
    let onwards = walk(&beta, one, None, None);
    document.segments.extend(onwards.segments);
    document.end = onwards.end;
    let refused = store(&document, generation, &Ceilings::default(), laravel::now().timestamp()).await;
    let Unfit::Refused(refusals) = refused.expect_err("two routes") else {
        panic!("refused");
    };
    let codes: Vec<Code> = refusals.iter().map(|refusal| refusal.code).collect();
    assert_eq!(codes, [Code::SegmentOfAnotherRoute]);
}

#[laravel::test]
async fn a_stretch_takes_no_correction(_app: Application) {
    let scratch = Scratch::new();
    let stretch = Trail {
        number: "F_1".to_owned(),
        name: "",
        ..foot(7)
    };
    let mut trails = catalogue(2);
    trails.push(stretch);
    let generation = scratch.publish(&trails).await;
    let (stretch, route) = (identity(generation, "F_1").await, identity(generation, "1").await);

    for said in [Correction::Own, Correction::Is(route)] {
        let refused = questions::correct(stretch, said, "report").await;
        assert_eq!(refused.expect_err("no key").reason, Reason::RouteWithoutKey, "{said:?}");
    }
}

/// The database as it is after the migration: all of it read and derived by the program before this one.
async fn as_before_the_rules_change() {
    db::query!("UPDATE route_generations SET parser_version = 1")
        .statement()
        .await
        .expect("as before");
    // A publication and the registry are only added to, so their guards are set aside for this. The parser before
    // this one hashed a key otherwise, so that no identity of it is found again by its key.
    for sql in [
        "ALTER TABLE route_publications DISABLE TRIGGER USER",
        "UPDATE route_publications SET parser_version = 1, derivation_version = 2",
        "ALTER TABLE route_publications ENABLE TRIGGER USER",
        "ALTER TABLE route_identities DISABLE TRIGGER USER",
        "UPDATE route_identities SET key_hash = substr(sha256(key_hash), 1, 16)",
        "ALTER TABLE route_identities ENABLE TRIGGER USER",
    ] {
        db::transaction(async |tx| tx.query(db::AssertSqlSafe(sql.to_owned())).statement().await)
            .await
            .expect("as before");
    }
    db::query!("DELETE FROM route_published_identities")
        .statement()
        .await
        .expect("as the migration leaves them");
}

#[laravel::test]
async fn the_first_publication_after_the_rules_change_is_held_once(app: Application) {
    let scratch = Scratch::new();
    let generation = scratch.publish(&catalogue(22)).await;
    let id = identity(generation, "1").await;
    as_before_the_rules_change().await;

    // It is not shown, and the same file is read again. All of its routes are new ones, so all that were published
    // are withdrawn.
    app.get(format!("/api/routes/{id}")).await.assert_status(503);
    let generation = held(scratch.sync(&catalogue(22)).await, &["withdrawals=25"]);
    app.command("routes:status")
        .await
        .assert_output_missing("identities to review");
    by_hand(generation, &["withdrawals=25"]).await;

    published(scratch.sync(&renamed(22, "Ny")).await);
}

#[laravel::test]
async fn the_rules_change_holds_a_catalogue_below_the_floor_of_withdrawals(_app: Application) {
    let scratch = Scratch::new();
    scratch.publish(&catalogue(2)).await;
    as_before_the_rules_change().await;

    let generation = held(scratch.sync(&catalogue(2)).await, &["withdrawals=5"]);
    by_hand(generation, &["withdrawals=5"]).await;

    published(scratch.sync(&renamed(2, "Ny")).await);
}

#[laravel::test]
async fn a_correction_holds_though_the_name_is_corrected_in_the_same_file(app: Application) {
    let scratch = Scratch::new();
    let first = scratch.publish(&catalogue(3)).await;
    let wrong = identity(first, "1").await;
    corrected(wrong, Correction::Own).await;

    // Its number is one route, so it is the same route under the new name.
    let generation = held(scratch.sync(&renamed(3, "Rettet navn")).await, &["corrections=1"]);
    assert_ne!(identity(generation, "1").await, wrong);
    app.command("routes:status")
        .await
        .assert_output_contains(&format!("route {wrong} is a route of its own"))
        .assert_output_missing("not in the file");
    by_hand(generation, &["corrections=1"]).await;
}

#[laravel::test]
async fn an_own_identity_is_none_the_number_had_under_another_name(_app: Application) {
    let scratch = Scratch::new();
    let named = |name| renamed(30, name);
    let first = scratch.publish(&named("Alfastien")).await;
    let had = identity(first, "1").await;
    published(scratch.sync(&named("Alfastien")[1..]).await);
    // Back under another name, which is asked about and left as it is.
    let back = held(scratch.sync(&named("Betastien")).await, &["identity_questions=1"]);
    by_hand(back, &["identity_questions=1"]).await;
    let has = identity(back, "1").await;
    assert_ne!(has, had);
    corrected(has, Correction::Own).await;

    // Under the first name again it is exactly the route that was withdrawn.
    let generation = held(scratch.sync(&named("Alfastien")).await, &["corrections=1"]);

    let is = identity(generation, "1").await;
    assert!(is != had && is != has);
}
