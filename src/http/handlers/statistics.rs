//! A private calendar. The first view and its day details travel in the document together.
use crate::models::{User, statistics};
use crate::support::Locale;
use laravel::head::{self, Head};
use laravel::inertia::{self, Page, props};
use laravel::prelude::*;
use laravel::time::civil::Date;

/// The page's address, without the language's prefix.
pub const PATH: &str = "/statistikk";

/// Show the latest month with a walk, or an empty state with any live recording.
pub async fn show(locale: Locale, Authenticated(user): Authenticated<User>) -> laravel::Result<Page> {
    head::merge(Head::new().title(locale.t("nav.stats")).hidden_from_robots());
    let overview = statistics::overview(&user).await?;
    let latest = overview["days"]
        .as_array()
        .and_then(|d| d.last())
        .and_then(|d| d[0].as_str())
        .and_then(|s| s.parse::<Date>().ok());
    let detail = match latest {
        Some(day) => Some(statistics::month(&user, day.first_of_month()).await?),
        None => None,
    };
    Ok(inertia::render(
        "account/Stats",
        props! {
            messages => locale.messages(&["stats.","units.","nav.","common."]),
            languages => Locale::switcher(PATH),
            viewerId => user.id,
            overview => overview,
            detail => detail,
        },
    ))
}
