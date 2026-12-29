//! A trip someone else owns, read through a share (`docs/app-api.md`, "Reading a trip that someone else owns" and
//! "By link or view code (no account)"): the answer a friend and a code both get, and the two routes of a code,
//! which need no account.
//!
//! **Everything in an answer comes from the cut** (`models::Cut`): the points are cut once, from the trip's whole
//! track, and the track, the numbers, the box, the first and last time and the GPX are made from what is left. A
//! share's answer holds a point's `t`, `lat`, `lon` and `ele` and the segment starts, and no sensor, no `seq`.

use laravel::http::{Response, StatusCode};
use laravel::prelude::*;
use laravel::task;
use serde_json::json;
use turlink_core::Fix;

use crate::http::handlers::admin::mark::MARK;
use crate::http::handlers::api::private_json;
use crate::http::handlers::api::trip_gpx;
use crate::http::handlers::api::trips::{ShowQuery, Track, TrackQuery};
use crate::models::{Cut, Owner, SharedSummary, Sharing, Trip, TripPlace, TripPoint, TripPolicy, User};
use crate::support::locale::text_key;

/// The trip and its cut track, as `sharing` allows: the answer of `GET trips/{uuid}` for a friend and of
/// `GET shared/{code}`. `wanted` has no extra fields (the callers refuse them): a share has no sensors to give.
///
/// `preview` says that the caller has verified the trip as a made-up walk on a developer's site
/// (`mark_preview::eligible`). The answer then says `mark_preview: true`, and is otherwise the same.
pub async fn answer(trip: &Trip, sharing: Sharing, wanted: &TrackQuery, preview: bool) -> laravel::Result<Response> {
    let owner = User::find(trip.user_id).await?.or_abort(404)?;
    // A friend is shown the sharer's name and username, a code the name only.
    let owner = if sharing.access == "friend" {
        Owner::for_friend(&owner)
    } else {
        Owner::for_code(&owner)
    };

    let rows = TripPoint::track_of(trip.id, &[]).await?;
    // The cut folds and simplifies every point that is left, and the track may be thinned after it: work for a thread
    // that serves no requests.
    let (hide_ends_m, wanted) = (sharing.hide_ends_m, wanted.clone());
    let mut places = TripPlace::of(trip).await?;
    let (cut, track, places) = task::spawn_blocking(move || {
        let fixes: Vec<Fix> = rows.iter().map(Fix::from).collect();
        let cut = Cut::of(&fixes, hide_ends_m);
        let track = Track::build(cut.shown(&rows), &wanted);

        TripPolicy::visible_places(&mut places, hide_ends_m, cut.shown(&fixes));
        (cut, track, places)
    })
    .await?;

    // The owner must also be Mark, the made-up friend of a developer's site, so that nobody's own walk is marked as
    // simulated. An empty cut has nothing to replay.
    let certified = preview && owner.username.as_deref() == Some(MARK) && !cut.is_empty();
    let mut body = json!({ "trip": SharedSummary::of(trip, &cut, sharing.access, owner, sharing.gpx), "track": track });
    TripPlace::attach(trip, &places, false, &mut body);
    if certified {
        body["mark_preview"] = json!(true);
    }

    Ok(tell_time_left(private_json(StatusCode::OK, body), &sharing))
}

/// `answer` with how long the share still reads, in whole milliseconds, when it ends at all. A duration by the clock
/// the policy itself uses, so that a phone whose own clock is wrong is right about the end.
pub fn tell_time_left(answer: Response, sharing: &Sharing) -> Response {
    let Some(end) = sharing.expires_at else {
        return answer;
    };
    let left = (end.as_millisecond() - laravel::now().timestamp().as_millisecond()).max(0);

    answer.with_header("X-Share-Remaining-Ms", left.to_string())
}

/// The GPX file of the cut trip, or `403 api.error.share_no_gpx` when the share does not allow it.
pub async fn gpx(trip: &Trip, sharing: Sharing) -> laravel::Result<Response> {
    if !sharing.gpx {
        return Ok(private_json(
            StatusCode::FORBIDDEN,
            json!({ "message": text_key("api.error.share_no_gpx") }),
        ));
    }

    let stored = TripPoint::fixes_of(trip.id).await?;
    let fixes: Vec<Fix> = stored.iter().map(Fix::from).collect();
    let left = Cut::left(&fixes, sharing.hide_ends_m);

    let mut places = TripPlace::of(trip).await?;
    TripPolicy::visible_places(&mut places, sharing.hide_ends_m, &fixes[left.clone()]);
    Ok(trip_gpx::file(trip, &fixes[left], places))
}

/// `GET shared/{code}`: no token, no cookie. A code that is unknown, withdrawn, expired or of a trip that is not
/// finished is a `404`, every one the same.
pub async fn show(Params(code): Params<String>, Query(query): Query<ShowQuery>) -> laravel::Result<Response> {
    let wanted = TrackQuery::parse(&query)?;
    let (trip, sharing) = TripPolicy::reading_by_code(&code).await?.or_abort(404)?;
    if !wanted.fields.is_empty() {
        laravel::validation::invalid!("fields" => "api.error.invalid");
    }

    answer(&trip, sharing, &wanted, false).await
}
