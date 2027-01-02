//! Public reads of reviewed walks. The database view exposes only the approved version of a visible route.
//! Keep this projection separate from a private walk, a pending edit and the replaceable national catalogue.

pub mod author;
pub mod in_review;

use std::collections::HashMap;

use laravel::db::{self, FromRow, Json as DbJson};
use laravel::http::{Response, StatusCode};
use laravel::prelude::*;
use laravel::str::Uuid;
use serde::Serialize;
use serde_json::{Value, json};
use turlink_core::heights::route_profile;

use super::private_json;
use super::route_answers::{public_id, refusal, stale};
use crate::support::community::{present_changes, report_target};
use crate::support::route_catalogue::{
    draw::{self, Ceilings, Extent},
    review::day,
    rows::{Shown, Told},
    search::{Found, Hit, NoFollow, Position, Search, Summary},
    switches::{self, Switch},
};

/// The lines and card facts the map needs before a search, the same for everyone.
/// Read the approved previews in one snapshot so a withdrawn version cannot linger in a tile or cache.
pub async fn index() -> laravel::Result<Response> {
    #[derive(FromRow, Serialize)]
    struct Path {
        id: Uuid,
        community_revision: String,
        name: String,
        activity: String,
        grade: String,
        total_m: i64,
        walker_path: DbJson<Vec<[f64; 2]>>,
    }

    #[derive(Serialize)]
    struct Paths {
        routes: Vec<Path>,
    }

    let routes = db::query!(
        "SELECT route_id AS id, p.id::text AS community_revision, title AS name, activity,
                metadata->>'grade' AS grade, round((metadata->>'distance_m')::numeric)::bigint AS total_m,
                preview AS walker_path
           FROM public_contributed_routes p ORDER BY p.id"
    )
    .select_as::<Path>()
    .await?;
    Ok(private_json(StatusCode::OK, Paths { routes }))
}

/// A report belongs to the version the walker saw.
#[laravel::query]
pub struct ReportsQuery {
    revision: Option<String>,
}

#[derive(FromRow, Serialize)]
struct Report {
    #[serde(skip_serializing_if = "Option::is_none")]
    photo_ids: Option<laravel::db::Json<Vec<Uuid>>>,
    category: String,
    message: String,
    /// The language of the page it was written on, which is the best that is known of the message's.
    locale: String,
    observed_on: String,
    expires_on: Option<String>,
    lon: Option<f64>,
    lat: Option<f64>,
}

/// Reports for the exact path in a preview, whichever version of it they were made for. A privacy concern is for the
/// moderators alone.
pub async fn reports(Params(id): Params<String>, Query(query): Query<ReportsQuery>) -> laravel::Result<Response> {
    let id = public_id(&id)?;
    let revision = query.revision.filter(|value| !value.is_empty()).or_abort(422)?;
    let target = report_target(id, &revision).await?;
    let today = day(laravel::now().timestamp()).to_string();
    let rows = db::query!(
        "SELECT r.category, r.message, r.locale, r.observed_on::text, r.expires_on::text, r.lon, r.lat,
                  (SELECT jsonb_agg(file_id ORDER BY position) FROM route_report_photos
                    WHERE report_id=r.id) AS photo_ids
           FROM route_reports r JOIN users u ON u.id = r.owner_id AND u.banned_at IS NULL
          WHERE r.route_id = {id}::uuid AND r.status = 'accepted' AND r.line = (SELECT reported_line({target}))
            AND NOT r.private AND r.category <> 'privacy' AND (r.expires_on IS NULL OR r.expires_on >= {today}::date)
          ORDER BY (r.category = 'danger') DESC, r.observed_on DESC, r.id LIMIT 50"
    )
    .select_as::<Report>()
    .await?;
    Ok(private_json(StatusCode::OK, json!({"reports": rows})))
}

/// The small fields common to a row, a favourite and the top of a preview.
#[derive(FromRow)]
struct Walk {
    id: i64,
    route_id: Uuid,
    title: String,
    activity: String,
    grade: String,
    finish: String,
    distance: f64,
    bounds: DbJson<[f64; 4]>,
    preview: DbJson<Vec<[f64; 2]>>,
}

impl Walk {
    fn summary(&self, off: bool) -> Summary {
        let distance = self.distance.round() as i64;
        Summary {
            kind: "outing",
            community_revision: Some(self.id.to_string()),
            id: self.route_id,
            route_id: Some(self.route_id),
            covers_route: None,
            label: "named".to_owned(),
            name: Some(self.title.clone()),
            place: None,
            mapped_m: None,
            number: None,
            activity: self.activity.clone(),
            special_types: vec![],
            grade_state: "graded".to_owned(),
            grade: Some(self.grade.clone()),
            shape: if self.finish == "loop" { "loop" } else { "line" }.to_owned(),
            sections: 1,
            length_m: None,
            marking: None,
            crossing: None,
            crossing_m: None,
            finish: Some(self.finish.clone()),
            one_way_m: (self.finish == "return_same_way").then_some(distance / 2),
            total_m: Some(distance),
            bounds: self.bounds.0,
            start: self.preview.0.first().copied(),
            reviewed_on: None,
            follow: !off,
            follow_reason: off.then_some(NoFollow::Off.key()),
            follow_lines: false,
        }
    }

    fn told(&self, off: bool) -> laravel::Result<Told> {
        Ok(Told {
            summary: self.summary(off),
            drawing: drawing(&self.preview.0)
                .map(serde_json::value::RawValue::from_string)
                .transpose()?,
        })
    }
}

fn drawing(preview: &[[f64; 2]]) -> Option<String> {
    draw::pictures(
        &[Extent::of(preview.iter().copied(), false)],
        |_| preview.to_vec(),
        &Ceilings::default(),
    )
    .drawing
}

/// One indexed read for every community row on a page or in a saved list.
async fn walks(ids: &[Uuid]) -> laravel::Result<Vec<Walk>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let ids = serde_json::to_string(ids)?;
    db::query!(
        "SELECT id, route_id, title, activity, metadata->>'grade' grade, metadata->>'finish' finish,
                (metadata->>'distance_m')::float8 distance, preview,
                jsonb_build_array(ST_XMin(geom), ST_YMin(geom), ST_XMax(geom), ST_YMax(geom)) bounds
           FROM public_contributed_routes
          WHERE route_id IN (SELECT value::uuid FROM jsonb_array_elements_text({ids}::jsonb))"
    )
    .select_as::<Walk>()
    .await
}

/// A saved contributed walk always keeps its own id, even if it follows a marked route exactly.
pub(super) async fn favourites(ids: &[Uuid], off: bool) -> laravel::Result<HashMap<Uuid, Shown>> {
    walks(ids)
        .await?
        .into_iter()
        .map(|walk| {
            let id = walk.route_id;
            Ok((
                id,
                Shown {
                    kept: id,
                    ids: vec![id],
                    told: walk.told(off)?,
                },
            ))
        })
        .collect()
}

/// A withdrawn walk is gone even when the national catalogue cannot answer.
pub(super) async fn unavailable_or_hidden(id: &str) -> laravel::Result<Response> {
    if let Ok(id) = Uuid::parse_str(id)
        && db::query!("SELECT EXISTS(SELECT 1 FROM contributed_routes WHERE id = {id})")
            .scalar::<bool>()
            .await?
            .unwrap_or(false)
    {
        laravel::abort!(404);
    }
    Ok(super::route_answers::unavailable())
}

/// The three ways a selected path can be read. All use the version pinned in the preview.
pub(super) enum Read {
    Preview,
    Line,
    Follow(Option<u64>),
}

/// At most 9,999 public points, shared by the map and the server-rendered elevation profile.
pub(crate) type FollowLine = DbJson<Vec<(f64, f64, Option<f64>)>>;

/// A walk with heights has its profile among its details.
fn height_profile(details: &mut Value, line: &[(f64, f64, Option<f64>)], walk: &Walk) {
    let profile = route_profile(line, walk.distance.round(), walk.finish == "return_same_way");
    if !profile.is_empty() {
        details["profile"] = json!(profile);
    }
}

/// A contributed id works even before an import. The live view must match on both reads in case of withdrawal.
pub(super) async fn read(id: &str, revision: Option<&str>, read: Read) -> laravel::Result<Option<Response>> {
    let Ok(id) = Uuid::parse_str(id) else {
        return Ok(None);
    };
    let Some(walk) = walks(&[id]).await?.pop() else {
        return Ok(None);
    };
    let version = walk.id;
    let current = version.to_string();
    if revision.is_some_and(|asked| asked != current) {
        return Ok(Some(stale()));
    }
    let off = switches::off(Switch::Follow).await?.is_some();
    let mut body = json!({"id":id, "revision":current});
    let preview = matches!(read, Read::Preview);
    let (DbJson(mut details), can_contact, gravatar, heights, has_page) = db::query!(
        "SELECT jsonb_build_object('author', metadata->'author', 'licence', metadata->'licence',
            'description', metadata->'description', 'places', metadata->'places', 'duration_s', metadata->'duration_s',
            'ascent_m', metadata->'ascent_m', 'month', metadata->'month', 'walked_on', metadata->'walked_on',
            'months', metadata->'months', 'revision', revision,
            'editor', CASE WHEN NOT EXISTS (SELECT 1 FROM contributed_route_versions v JOIN users e ON e.id = v.submitted_by
                           WHERE v.id = {version} AND e.banned_at IS NOT NULL) THEN metadata->'editor' END,
            'suitable', metadata->'suitable', 'access', metadata->'access', 'changes', metadata->'changes',
            'locale', (SELECT v.locale FROM contributed_route_versions v WHERE v.id = {version}),
            'credit', route_credit(metadata->'credit', true)), can_contact, CASE WHEN {preview} THEN gravatar END,
            CASE WHEN {preview} AND metadata->>'ascent_m' IS NOT NULL THEN follow_line END,
            {preview} AND EXISTS (SELECT 1 FROM contributed_routes r WHERE r.id=p.route_id AND NOT r.awaiting_search_notice)
           FROM public_contributed_routes p WHERE id = {version}"
    )
    .select_one_as::<(DbJson<Value>, bool, Option<Uuid>, Option<FollowLine>, bool)>()
    .await?
    .or_abort(404)?;
    body["notice"] = json!(super::route_answers::Notice::community(
        details["author"].as_str(),
        details["licence"].as_str()
    ));
    match read {
        Read::Preview => {
            present_changes(&mut details);
            if has_page {
                details["page"] = json!(super::super::route_pages::path(walk.route_id, &walk.title));
            }
            if let Some(DbJson(line)) = heights {
                height_profile(&mut details, &line, &walk);
            }
            if can_contact {
                details["can_contact"] = json!(true);
                if let Some(gravatar) = gravatar {
                    details["gravatar"] = json!(gravatar);
                }
            }
            body["result"] = json!(walk.summary(off));
            body["result"]["end"] = json!(walk.preview.0.last());
            // The walk is all of the route it names. Without this word the apps take a favourite of it for an outing whose
            // review has run out, and open the same id in its place without end. Only here: in a list the word says that
            // the map tiles have the path, and they have no walker's.
            body["result"]["covers_route"] = json!(true);
            body["preview"] = json!({"lines":[walk.preview.0], "partial":false});
            body["community"] = details;
        }
        Read::Line => {
            // Bound display geometry even for a 100k-point GPS recording. Copying retains every original vertex.
            let (line, exact) = line(version).await?;
            body["lines"] = json!([line]);
            body["exact"] = json!(exact);
        }
        Read::Follow(Some(_)) => laravel::abort!(404),
        Read::Follow(None) if off => return Ok(Some(refusal(StatusCode::CONFLICT, NoFollow::Off.key()))),
        Read::Follow(None) => {
            let (mut line, _) = line(version).await?;
            if walk.finish == "return_same_way" {
                let turn = line.len() - 1;
                body["turns_at"] = json!(turn);
                line.extend_from_within(..turn);
                line[turn + 1..].reverse();
            } else if walk.finish == "loop" && line.first() != line.last() {
                line.push(line[0]);
            }
            body["route_id"] = json!(id);
            body["finish"] = json!(walk.finish);
            body["activity"] = json!(walk.activity);
            // The follow client verifies the length of the actual geometry it receives, even after thinning.
            body["total_m"] = json!(Extent::of(line.iter().copied(), false).length_m.round().max(1.));
            body["line"] = json!(line);
        }
    }
    Ok(Some(private_json(StatusCode::OK, body)))
}

async fn line(version: i64) -> laravel::Result<(Vec<[f64; 2]>, bool)> {
    #[derive(FromRow)]
    struct Geometry {
        follow_line: FollowLine,
        exact: bool,
    }
    let row = db::query!(
        "SELECT follow_line, ST_NPoints(geom) = jsonb_array_length(follow_line) AS exact
           FROM public_contributed_routes WHERE id = {version}"
    )
    .select_as::<Geometry>()
    .await?
    .pop()
    .or_abort(404)?;
    Ok((
        row.follow_line.0.into_iter().map(|(lon, lat, _)| [lon, lat]).collect(),
        row.exact,
    ))
}

/// The public versions participating in this search. Cap work before fetching the page's titles and thumbnails.
#[derive(FromRow)]
pub(super) struct Match {
    route_id: Uuid,
    version: i64,
    elsewhere: bool,
    starts_inside: bool,
    metres: i64,
    tier: i32,
    lon: f64,
    lat: f64,
}

impl Match {
    fn position(&self) -> Position {
        // Within contributed results local routes come first. Rank -1 identifies a walker cursor.
        Position {
            elsewhere: self.elsewhere,
            rank: -1,
            tier: self.tier,
            metres: self.metres,
            id: self.route_id,
        }
    }

    /// Binding the cursor to the versions hides newly withdrawn or replaced rows, including after a ban.
    pub(super) fn version(&self) -> i64 {
        self.version
    }
}

/// A blank query uses the GiST area index. Words also look outside the view, with those hits in the second group.
pub(super) async fn matches(search: &Search) -> laravel::Result<Vec<Match>> {
    if search.activities.is_empty() || search.text.as_deref() == Some("") {
        return Ok(vec![]);
    }
    let area = search.area;
    let (w, s, e, n) = (area.west, area.south, area.east, area.north);
    let activities = serde_json::to_string(&search.activities.iter().map(|a| a.code()).collect::<Vec<_>>())?;
    let has_grades = !search.grades.is_empty();
    let grades = serde_json::to_string(&search.grades)?;
    let text = search.text.as_deref().unwrap_or("");
    let first = text.split_whitespace().max_by_key(|word| word.len()).unwrap_or("");
    let mut matches = db::query!(
        "WITH view AS (SELECT ST_MakeEnvelope({w}, {s}, {e}, {n}, 4326) AS box),
          hits AS MATERIALIZED (
              SELECT v.id AS version, v.route_id, v.geom, v.folded, box,
                     NOT ST_Intersects(v.geom, box) AS elsewhere, ST_Covers(box, ST_StartPoint(v.geom)) AS starts_inside
                FROM public_contributed_routes v CROSS JOIN view
               WHERE activity IN (SELECT value FROM jsonb_array_elements_text({activities}::jsonb))
                 AND (NOT {has_grades} OR v.metadata->>'grade' IN (SELECT value FROM jsonb_array_elements_text({grades}::jsonb)))
                 AND (({text}::text = '' AND ST_Intersects(v.geom, box))
                   OR ({text}::text <> '' AND v.folded LIKE '%' || {first}::text || '%'
                     AND NOT EXISTS (SELECT 1 FROM unnest(string_to_array({text}::text, ' ')) AS w(word)
                                     WHERE strpos(v.folded, w.word) = 0)))
               LIMIT 5001)
         SELECT route_id, version, elsewhere, starts_inside,
                CASE WHEN folded = {text}::text THEN 0 WHEN starts_with(folded, {text}::text) THEN 1 ELSE 2 END AS tier,
                round(ST_DistanceSphere(mark, ST_Centroid(box)))::bigint AS metres, ST_X(mark) lon, ST_Y(mark) lat
           FROM hits CROSS JOIN LATERAL (
               SELECT CASE WHEN starts_inside THEN ST_StartPoint(geom)
                           WHEN elsewhere THEN ST_ClosestPoint(geom, ST_Centroid(box))
                           ELSE ST_ClosestPoint(ST_Intersection(geom, box), ST_Centroid(box)) END AS mark OFFSET 0) p"
    )
    .select_as::<Match>()
    .await?;
    matches.sort_unstable_by_key(Match::position);
    Ok(matches)
}

/// Merge both sources before the byte limit and cursor cut. Pages therefore never reorder previously shown results.
pub(super) async fn merge(
    found: &mut Found,
    matches: &[Match],
    after: Option<Position>,
    limit: usize,
    off: bool,
) -> laravel::Result<()> {
    if matches.is_empty() {
        return Ok(());
    }
    let inside = matches.iter().filter(|m| !m.elsewhere).count() as i64;
    if found.in_area.is_some() || inside < matches.len() as i64 {
        found.in_area = Some(found.in_area.unwrap_or(found.total) + inside);
    }
    found.total += matches.len() as i64;
    let page: Vec<_> = matches
        .iter()
        .filter(|row| after.is_none_or(|p| p.rank < 0 && row.position() > p))
        .take(limit)
        .collect();
    let ids: Vec<_> = page.iter().map(|m| m.route_id).collect();
    // A review can replace the public version between the search and this page read. Keep its marker and path together.
    let mut shown: HashMap<_, _> = walks(&ids)
        .await?
        .into_iter()
        .map(|walk| ((walk.route_id, walk.id), walk))
        .collect();
    for m in page {
        let Some(walk) = shown.remove(&(m.route_id, m.version)) else {
            continue;
        };
        let Told { summary, drawing } = walk.told(off)?;
        found.results.push((
            m.position(),
            Hit {
                walker_elsewhere: m.elsewhere,
                walker_path: Some(walk.preview.0),
                summary,
                marker: [m.lon, m.lat],
                starts_inside: m.starts_inside,
                part: 0,
                drawing,
            },
        ));
    }
    found
        .results
        .sort_unstable_by_key(|(position, _)| (position.rank >= 0, *position));
    Ok(())
}
