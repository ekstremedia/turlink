//! `GET trips/{uuid}/gpx`: the trip as a GPX file (`docs/app-api.md`, "The GPX file").
//!
//! Written by `turlink_core::write_gpx` from the stored points: GPX 1.1, times and heights, one `<trkseg>`
//! for each segment. The phone's sensors are not in the file beyond what the core writes. The owner gets the
//! whole trip; a friend it is shared with, and a code, get the cut one where the share allows the download
//! (`shared::gpx`).

use laravel::http::{Response, StatusCode};
use laravel::prelude::*;
use turlink_core::{Fix, trip_from_fixes, write_gpx};

use crate::http::handlers::api::trips::trip_uuid;
use crate::http::handlers::api::{is_on, shared};
use crate::models::{Reading, Trip, TripPlace, TripPoint, TripPolicy, User};

/// A file name for `name`: lower case ASCII letters and digits, the other characters of a word turned into a
/// hyphen (`Storetoppen 18. des.` is `storetoppen-18-des`), the Norwegian letters spelt out (`æ` `ae`, `ø` `o`,
/// `å` `a`). No path or header character can get through. A name with nothing left is `trip`.
pub fn file_stem(name: Option<&str>) -> String {
    let mut stem = String::new();
    for character in name.unwrap_or_default().chars().flat_map(char::to_lowercase) {
        match character {
            'a'..='z' | '0'..='9' => stem.push(character),
            'æ' => stem.push_str("ae"),
            'ø' => stem.push('o'),
            'å' => stem.push('a'),
            _ if !stem.is_empty() && !stem.ends_with('-') => stem.push('-'),
            _ => {}
        }
    }
    let stem = stem.trim_end_matches('-');

    if stem.is_empty() {
        "trip".to_owned()
    } else {
        stem.to_owned()
    }
}

/// Importing into the editor loses GPX waypoint privacy flags. Filter before conversion.
#[laravel::query]
pub struct ExportQuery {
    plan: Option<String>,
}

/// `GET trips/{uuid}/gpx`: the owner's whole trip, or the cut one for a friend it is shared with when the share
/// allows the download (`403 api.error.share_no_gpx` when it does not).
pub async fn show(
    Authenticated(user): Authenticated<User>,
    Params(uuid): Params<String>,
    Query(query): Query<ExportQuery>,
) -> laravel::Result<Response> {
    let uuid = trip_uuid(&uuid)?;
    let trip = Trip::with_uuid(uuid).await?.or_abort(404)?;
    if let Reading::Shared(sharing) = TripPolicy::reading(&user, &trip).await?.or_abort(404)? {
        return shared::gpx(&trip, sharing).await;
    }

    let stored = TripPoint::fixes_of(trip.id).await?;
    let fixes: Vec<Fix> = stored.iter().map(Fix::from).collect();

    let mut places = TripPlace::of(&trip).await?;
    if is_on(query.plan.as_deref()) {
        places.retain(|p| p.visible_at(user.share_hide_ends_m));
    }
    Ok(file(&trip, &fixes, places))
}

/// The GPX download of `fixes`, which the caller has cut as far as the reader may see.
pub fn file(trip: &Trip, fixes: &[Fix], places: Vec<TripPlace>) -> Response {
    let mut file = trip_from_fixes(fixes);
    file.name = trip.name.clone();
    file.description = trip.description.clone();
    file.waypoints = places.into_iter().map(Into::into).collect();
    let body = write_gpx(&file);

    Response::new(body)
        .with_status(StatusCode::OK)
        .with_header("content-type", "application/gpx+xml")
        .with_header(
            "content-disposition",
            format!("attachment; filename=\"{}.gpx\"", file_stem(trip.name.as_deref())),
        )
        .with_header("cache-control", "private, no-store")
}

#[cfg(test)]
mod tests {
    use super::file_stem;

    #[test]
    fn a_name_becomes_a_file_name_of_ascii_words() {
        assert_eq!(file_stem(Some("Storetoppen 18. des.")), "storetoppen-18-des");
        assert_eq!(file_stem(Some("Blåbærtoppen på ørret")), "blabaertoppen-pa-orret");
    }

    #[test]
    fn nothing_that_could_leave_the_header_or_the_folder_gets_through() {
        assert_eq!(file_stem(Some("../../etc/passwd\r\nX: y\"")), "etc-passwd-x-y");
    }

    #[test]
    fn a_name_with_no_letters_or_none_is_trip() {
        assert_eq!(file_stem(None), "trip");
        assert_eq!(file_stem(Some("  ...  ")), "trip");
        assert_eq!(file_stem(Some("")), "trip");
    }
}
