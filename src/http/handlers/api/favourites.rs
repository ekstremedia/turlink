//! Favourite routes: an account's saved ids of the route catalogue (`docs/app-api.md`, "Favourite routes"). The list
//! answers what a row draws of each, from the current publication, so that no favourite needs a request of its own.
//!
//! Answered under `/api` and `/account` by the same handlers (`routes::favourites`). They are the account's own and
//! nobody else's: there is no route that names another account. **The catalogue is read apart from the account's
//! rows**, inside [`publish::read`], and what is written is written after it.
//!
//! **A favourite is never called gone because the catalogue cannot be read**: that is `503`, and removing still works.
//!
//! **Favourites are the same when they are shown as the same now**, not when their rows say so: an outing saved while
//! it did not cover its route is one with the route once it does again. Nothing is rewritten for that, so that they are
//! two again if the review lapses once more.

use std::collections::{HashMap, HashSet};

use laravel::http::{Response, StatusCode};
use laravel::prelude::*;
use laravel::str::Uuid;
use laravel::time::Timestamp;
use laravel::validation::InvalidInput;
use serde::Serialize;
use serde_json::json;

use super::community_routes;
use super::route_answers::{Notice, public_id, unavailable};
use crate::http::handlers::api::{no_content, private_json};
use crate::models::{MAX_FAVOURITES, NewFavourite, RouteFavourite, User};
use crate::support::route_catalogue::publish::{self, Publication};
use crate::support::route_catalogue::rows::{self, Shown, Told};
use crate::support::route_catalogue::search::ran_out_of_time;
use crate::support::time::iso;

/// What `POST favourites` says: a guest's favourites, the newest first. (At most 500, the account's own limit,
/// written as a number in the rule.)
#[laravel::input]
#[validate(authenticated)]
pub struct MoveFavourites {
    #[validate(
        required.message("api.error.required"),
        max_items(500).message("api.error.out_of_range"),
        each(required.message("api.error.invalid")).invalid("api.error.invalid"),
        invalid = "api.error.invalid"
    )]
    ids: Vec<Uuid>,
}

/// One favourite as it is answered: its row, or that it has none and what it was called.
#[derive(Serialize)]
struct Favourite<'a> {
    id: Uuid,
    saved_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<&'a Told>,
    /// The catalogue shows nothing under the id now.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    gone: bool,
    /// What a gone one was called when it was saved. A row says it itself.
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    number: Option<&'a str>,
}

impl<'a> Favourite<'a> {
    fn of(saved: &'a RouteFavourite, shown: Option<&'a Shown>) -> Self {
        let gone = shown.is_none();

        Self {
            id: shown.map_or(saved.public_id, |shown| shown.kept),
            saved_at: iso(saved.created_at),
            result: shown.map(|shown| &shown.told),
            gone,
            name: saved.name.as_deref().filter(|_| gone),
            number: saved.number.as_deref().filter(|_| gone),
        }
    }
}

/// `GET favourites`: every one, the newest first. Without any, the catalogue is not asked and no notice is given.
pub async fn index(Authenticated(user): Authenticated<User>) -> laravel::Result<Response> {
    let favourites = RouteFavourite::of(user.id).await?;
    if favourites.is_empty() {
        return Ok(private_json(StatusCode::OK, json!({ "favourites": [] })));
    }
    let ids: Vec<Uuid> = favourites.iter().map(|favourite| favourite.public_id).collect();
    let Some((publication, shown)) = read_catalogue(&ids).await? else {
        return Ok(unavailable());
    };
    // From the oldest, so that what is one favourite now stands where the first of it was saved.
    let mut seen = HashSet::new();
    let mut favourites: Vec<Favourite> = favourites
        .iter()
        .rev()
        .map(|saved| Favourite::of(saved, shown.get(&saved.public_id)))
        .filter(|favourite| seen.insert(favourite.id))
        .collect();
    favourites.reverse();

    Ok(private_json(
        StatusCode::OK,
        json!({ "favourites": favourites, "notice": publication.as_ref().map_or_else(||Notice::community(None,None), Notice::of) }),
    ))
}

/// `PUT favourites/{id}`: saves a route or an outing, under the route's id for an outing that is all of it, and
/// answers its row. A repeat changes nothing and is a `200`.
pub async fn update(Authenticated(user): Authenticated<User>, Params(id): Params<String>) -> laravel::Result<Response> {
    let id = public_id(&id)?;
    let ask = to_ask(user.id, &[id]).await?;
    let Some((publication, shown_by_id)) = read_catalogue(&ask).await? else {
        return Ok(unavailable());
    };
    let shown = shown_by_id.get(&id).or_abort(404)?;
    // To the millisecond the database keeps, so that this answer and a later list say the same.
    let now = Timestamp::from_millisecond(laravel::now().timestamp().as_millisecond())?;
    let new = [new_favourite(shown)];
    let Some(before) = RouteFavourite::keep(user.id, &new, &present(&shown_by_id), now).await? else {
        return Err(full("id").into());
    };
    let saved_at = before.get(&shown.kept);
    let status = if saved_at.is_some() {
        StatusCode::OK
    } else {
        StatusCode::CREATED
    };
    let favourite = Favourite {
        id: shown.kept,
        saved_at: iso(saved_at.copied().unwrap_or(now)),
        result: Some(&shown.told),
        gone: false,
        name: None,
        number: None,
    };

    Ok(private_json(
        status,
        json!({ "favourite": favourite, "notice": publication.as_ref().map_or_else(||Notice::community(None,None), Notice::of) }),
    ))
}

/// `POST favourites`: saves many at once, for a guest who signs in. Those the catalogue shows nothing of are not saved
/// and are answered back; with too many for the account none is saved.
pub async fn store(
    Authenticated(user): Authenticated<User>,
    Valid(form): Valid<MoveFavourites>,
) -> laravel::Result<Response> {
    let ask = to_ask(user.id, &form.ids).await?;
    let Some((_, shown)) = read_catalogue(&ask).await? else {
        return Ok(unavailable());
    };
    let (kept, gone): (Vec<Uuid>, Vec<Uuid>) = form.ids.iter().copied().partition(|id| shown.contains_key(id));
    let new: Vec<NewFavourite> = kept.iter().map(|id| new_favourite(&shown[id])).collect();
    let now = laravel::now().timestamp();
    if RouteFavourite::keep(user.id, &new, &present(&shown), now)
        .await?
        .is_none()
    {
        return Err(full("ids").into());
    }

    Ok(private_json(StatusCode::OK, json!({ "gone": gone })))
}

/// `DELETE favourites/{id}`: a `204` also when there was nothing. Removes every row that is this favourite now, and
/// the id itself also when the catalogue cannot be read.
pub async fn destroy(
    Authenticated(user): Authenticated<User>,
    Params(id): Params<String>,
) -> laravel::Result<Response> {
    let id = public_id(&id)?;
    RouteFavourite::remove(user.id, &[id]).await?;
    if let Some((_, shown)) = read_catalogue(&[id]).await?
        && let Some(shown) = shown.get(&id)
        && shown.ids != [id]
    {
        RouteFavourite::remove(user.id, &shown.ids).await?;
    }

    Ok(no_content())
}

/// What the catalogue shows of each of `ids` now, and the publication that says so. `None` when it cannot be read:
/// nothing is published, it is closed or made by other rules, or a statement ran out of time.
async fn read_catalogue(ids: &[Uuid]) -> laravel::Result<Option<(Option<Publication>, HashMap<Uuid, Shown>)>> {
    let read = publish::read(laravel::now().timestamp(), async |publication| {
        let Some(publication) = publication else {
            // A closed national catalogue says nothing about the availability of a walker’s route.
            use crate::support::route_catalogue::switches::{self, Switch};
            let off = switches::off(Switch::Follow).await?.is_some();
            let shown = community_routes::favourites(ids, off).await?;
            if ids.iter().any(|id| !shown.contains_key(id)) {
                let asked = serde_json::to_string(ids)?;
                let unknown = laravel::db::query!(
                    "SELECT EXISTS(SELECT 1 FROM jsonb_array_elements_text({asked}::jsonb)
                      WHERE NOT EXISTS(SELECT 1 FROM contributed_routes WHERE id = value::uuid))"
                )
                .scalar::<bool>()
                .await?
                .unwrap_or(true);
                if unknown {
                    return Ok(None);
                }
            }
            return Ok(Some((None, shown)));
        };
        let mut shown = rows::of(&publication, ids).await?;
        let missing: Vec<_> = ids.iter().copied().filter(|id| !shown.contains_key(id)).collect();
        shown.extend(community_routes::favourites(&missing, publication.follow_off).await?);
        Ok(Some((Some(publication), shown)))
    })
    .await;

    match read {
        Err(error) if ran_out_of_time(&error) => {
            tracing::warn!("a read of the route catalogue ran out of time");

            Ok(None)
        }
        read => read,
    }
}

/// The ids to ask the catalogue about before a save: those to save, and where the account's rows alone might not leave
/// room for them, the saved ones too, since two of those may be one favourite by now.
async fn to_ask(user_id: u64, given: &[Uuid]) -> laravel::Result<Vec<Uuid>> {
    let saved = RouteFavourite::of(user_id).await?;
    let mut ids = given.to_vec();
    if saved.len() + given.len() > MAX_FAVOURITES {
        ids.extend(saved.iter().map(|favourite| favourite.public_id));
    }

    Ok(ids)
}

/// What each id the read told of is shown under now: the asked ones, and every other id of the same things.
fn present(shown: &HashMap<Uuid, Shown>) -> HashMap<Uuid, Uuid> {
    shown
        .iter()
        .flat_map(|(asked, shown)| {
            let ids = std::iter::once(asked).chain(&shown.ids);

            ids.map(|id| (*id, shown.kept))
        })
        .collect()
}

fn new_favourite(shown: &Shown) -> NewFavourite {
    NewFavourite {
        public_id: shown.kept,
        // A withdrawal must leave no copy of the submitted name in another account.
        name: if shown.told.summary.community_revision.is_none() {
            shown.told.summary.name.clone()
        } else {
            None
        },
        number: shown.told.summary.number.clone(),
    }
}

/// The refusal of a save that would take the account over its limit.
fn full(field: &str) -> InvalidInput {
    let mut errors = InvalidInput::new();
    errors.add(field, "api.error.favourites_full");

    errors
}
