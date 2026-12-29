//! Favourite routes (`docs/app-api.md`, "Favourite routes"): the ids of the route catalogue an account has saved,
//! private to it. What an id shows is the catalogue's to say (`support::route_catalogue::rows`); nothing here reads it.

use std::collections::{HashMap, HashSet};

use laravel::OrAbort;
use laravel::db::{self, FromRow};
use laravel::str::Uuid;
use laravel::time::Timestamp;
use serde::Serialize;

/// The most favourites an account may have. A guest's browser has the same limit.
pub const MAX_FAVOURITES: usize = 500;

/// A saved id, as it is kept.
#[derive(Debug, FromRow)]
pub struct RouteFavourite {
    /// A route's public id, or an outing's where it is not all of its route.
    pub public_id: Uuid,
    /// What the catalogue called it when it was saved, for when it has left it.
    pub name: Option<String>,
    /// The maintainer's number it was called by where it had no name.
    pub number: Option<String>,
    /// When it was saved.
    pub created_at: Timestamp,
}

/// An id to save, with what the catalogue calls it now.
#[derive(Debug)]
pub struct NewFavourite {
    pub public_id: Uuid,
    pub name: Option<String>,
    pub number: Option<String>,
}

#[derive(Serialize)]
struct Added<'a> {
    public_id: Uuid,
    name: Option<&'a str>,
    number: Option<&'a str>,
    /// How long before the moment of saving it is stamped, to keep the order they were given in.
    ago_ms: usize,
}

impl RouteFavourite {
    /// An account's favourites, the newest first.
    pub async fn of(user_id: u64) -> laravel::Result<Vec<Self>> {
        db::query!(
            "SELECT public_id, name, number, created_at FROM route_favourites
              WHERE user_id = {user_id} ORDER BY created_at DESC, public_id"
        )
        .select_as::<Self>()
        .await
    }

    /// Saves those of `new` that are not saved yet, the first of them as the newest, stamped `now`; a repeat changes
    /// nothing. `present` says what a saved id is shown under now, where the caller knows: rows that have come to be
    /// one favourite are one here, to a repeat and to the limit. Answers when each favourite that was there before was
    /// first saved, by its present id, or `None` when the account would have more than [`MAX_FAVOURITES`], and then
    /// none is saved.
    pub async fn keep(
        user_id: u64,
        new: &[NewFavourite],
        present: &HashMap<Uuid, Uuid>,
        now: Timestamp,
    ) -> laravel::Result<Option<HashMap<Uuid, Timestamp>>> {
        db::transaction(async |_| {
            // Two saves at once would each find room: the count is taken under the account's row.
            db::query!("SELECT id FROM users WHERE id = {user_id} FOR NO KEY UPDATE")
                .scalar::<i64>()
                .await?
                .or_abort(401)?;
            // The newest first, so of two that are one the earlier is the one that stays in the map.
            let before: HashMap<Uuid, Timestamp> = Self::of(user_id)
                .await?
                .into_iter()
                .map(|favourite| {
                    let id = present.get(&favourite.public_id).unwrap_or(&favourite.public_id);

                    (*id, favourite.created_at)
                })
                .collect();
            let mut seen = HashSet::new();
            let added: Vec<Added> = new
                .iter()
                .filter(|new| !before.contains_key(&new.public_id) && seen.insert(new.public_id))
                .enumerate()
                .map(|(ago_ms, new)| Added {
                    public_id: new.public_id,
                    name: new.name.as_deref(),
                    number: new.number.as_deref(),
                    ago_ms,
                })
                .collect();
            if added.is_empty() {
                return Ok(Some(before));
            }
            if before.len() + added.len() > MAX_FAVOURITES {
                return Ok(None);
            }

            let added = serde_json::to_string(&added)?;
            db::query!(
                "INSERT INTO route_favourites (user_id, public_id, name, number, created_at, updated_at)
                 SELECT {user_id}, a.public_id, a.name, a.number, t.at, t.at
                   FROM jsonb_to_recordset({added}::jsonb) AS a (public_id uuid, name text, number text, ago_ms int)
                  CROSS JOIN LATERAL (SELECT {now}::timestamp - a.ago_ms * interval '1 millisecond' AS at) t"
            )
            .insert()
            .await?;

            Ok(Some(before))
        })
        .await
    }

    /// Removes what the account has saved under any of `ids`.
    pub async fn remove(user_id: u64, ids: &[Uuid]) -> laravel::Result<()> {
        let ids = serde_json::to_string(ids)?;
        db::query!(
            "DELETE FROM route_favourites
              WHERE user_id = {user_id}
                AND public_id IN (SELECT id::uuid FROM jsonb_array_elements_text({ids}::jsonb) AS asked (id))"
        )
        .delete()
        .await?;

        Ok(())
    }
}
