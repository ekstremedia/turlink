//! The cursor of a route search (`docs/app-api.md`, "The route catalogue"): where the next page begins, and what
//! it may be used for.
//!
//! It is **encrypted with the application's key**, so it shows nothing of the area or the text that was searched
//! and cannot be made or changed by anyone else. It is still read as a stranger's: the same key seals other
//! things, and a cursor outlives the program that made it.

use laravel::crypt;
use laravel::str::Uuid;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::support::hex;
use crate::support::route_catalogue::publish::Publication;
use crate::support::route_catalogue::review::Lapse;
use crate::support::route_catalogue::search::{Position, Search};

/// The longest text that is opened. One this server makes is about two thirds of it.
pub const MAX_LENGTH: usize = 1024;

/// Tells a cursor from whatever else the key has sealed, and from a cursor of an older shape.
const PURPOSE: &str = "route-search/1";

/// Part of what a cursor is bound to: a place in another order is none in this one. One made before the order began
/// with whether a result is elsewhere still opens, and is stale.
const ORDER: &str = "elsewhere-first";

/// What a position is a position in. A cursor goes on only where all three still are what they were.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Binding {
    /// The publication's sequence.
    publication: i64,
    /// The area, the text and the activities, as a hash.
    search: String,
    /// What each review the publication serves may be used for now, as a hash. A suspension or midnight in Norway
    /// changes the order without a new publication.
    reviews: String,
}

impl Binding {
    pub fn of(publication: Option<&Publication>, search: &Search, source: &str, versions: &[i64]) -> Self {
        let area = search.area;
        let corners = [area.west, area.south, area.east, area.north].map(f64::to_bits);
        let activities: Vec<&str> = search.activities.iter().map(|activity| activity.code()).collect();
        let reviews: Vec<(i64, Option<&str>)> = publication
            .into_iter()
            .flat_map(|p| &p.reviews)
            .map(|review| (review.review_id, review.eligibility.err().map(Lapse::code)))
            .collect();

        Self {
            publication: publication.map_or(0, |p| p.sequence),
            search: if !search.grades.is_empty() {
                hash(&(
                    ORDER,
                    corners,
                    &search.text,
                    activities,
                    &search.grades,
                    source,
                    versions,
                    search.paths,
                ))
            } else if search.paths {
                hash(&(ORDER, corners, &search.text, activities, source, versions, "paths"))
            } else if source == "catalogue" {
                hash(&(ORDER, corners, &search.text, activities))
            } else {
                hash(&(ORDER, corners, &search.text, activities, source, versions))
            },
            reviews: hash(&reviews),
        }
    }
}

fn hash(of: &impl Serialize) -> String {
    let bytes = serde_json::to_vec(of).expect("numbers and texts are JSON");

    hex::encode(&Sha256::digest(bytes))
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Sealed {
    purpose: String,
    binding: Binding,
    #[serde(default)]
    elsewhere: bool,
    rank: i32,
    tier: i32,
    metres: i64,
    id: Uuid,
}

/// The cursor that goes on after `position`.
pub fn seal(binding: &Binding, position: Position) -> laravel::Result<String> {
    let Position {
        elsewhere,
        rank,
        tier,
        metres,
        id,
    } = position;

    crypt::encrypt_string(&serde_json::to_string(&Sealed {
        purpose: PURPOSE.to_owned(),
        binding: binding.clone(),
        elsewhere,
        rank,
        tier,
        metres,
        id,
    })?)
}

/// What a cursor was bound to and where it goes on, or `None` for a text that is no cursor of this server's.
pub fn open(text: &str) -> Option<(Binding, Position)> {
    if text.len() > MAX_LENGTH {
        return None;
    }
    let sealed: Sealed = serde_json::from_str(&crypt::decrypt_string(text).ok()?).ok()?;
    let is_position = (-1..=3).contains(&sealed.rank) && (0..=3).contains(&sealed.tier) && sealed.metres >= 0;
    let Sealed {
        binding,
        elsewhere,
        rank,
        tier,
        metres,
        id,
        ..
    } = (sealed.purpose == PURPOSE && is_position).then_some(sealed)?;

    Some((
        binding,
        Position {
            elsewhere,
            rank,
            tier,
            metres,
            id,
        },
    ))
}
