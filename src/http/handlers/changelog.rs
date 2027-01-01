//! What is new: one list of released changes, read by everyone on `/oppdateringer` and in both apps.
//!
//! `docs/changelog.md` says how a note gets into `resources/changelog.json` and when it is shown.

use std::collections::BTreeMap;
use std::sync::LazyLock;

use laravel::head;
use laravel::prelude::*;
use laravel::time::civil::Date;
use laravel::view::View;
use serde::{Deserialize, Serialize};

use crate::http::handlers::{profile, sessions};
use crate::support::Locale;
use crate::support::design::{CHANGELOG_CSS, CONTOUR_HEART, ICONS};
use crate::support::public_pages::{PublicPage, REPOSITORY_URL, foot_links};

/// The reading page shares About's header, footer, languages and theme.
pub async fn show(locale: Locale) -> View {
    let page = PublicPage::Changelog;
    head::merge(page.head(locale));
    let history = history(locale).await;
    view(
        "changelog",
        data! {
            locale => locale.code(),
            t => locale.messages(&["nav.", "common.", "landing.github", "changelog.heading", "changelog.intro"]),
            languages => Locale::switcher(page.path()),
            css => CHANGELOG_CSS.as_str(),
            contours => CONTOUR_HEART,
            icons => &*ICONS,
            home_href => locale.path("/"),
            login_href => locale.path(sessions::PATH),
            profile_href => locale.path(profile::PATH),
            foot => foot_links(page, locale),
            repository_href => REPOSITORY_URL,
            releases => history.releases,
        },
    )
}

/// The native Settings screens need only the release labels and bullets in the chosen language.
pub async fn index(locale: Locale) -> Json<History> {
    Json(history(locale).await)
}

/// Published releases, newest first.
#[derive(Serialize)]
pub struct History {
    releases: Vec<Release>,
}

#[derive(Serialize)]
struct Release {
    date: String,
    platform: &'static str,
    version: String,
    notes: Vec<String>,
}

/// `resources/changelog.json`, which is part of the program.
#[derive(Deserialize)]
struct Manifest {
    /// Keys of notes for the website. One is shown once a release has given it a tag.
    web: Vec<String>,
    published: Vec<Record>,
}

/// One release, with the keys of its notes.
#[derive(Clone, Deserialize)]
struct Record {
    /// `web`, `google-play` or `app-store`. A release from anywhere else is not shown.
    channel: String,
    date: String,
    version: String,
    notes: Vec<String>,
}

static MANIFEST: LazyLock<Manifest> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../../resources/changelog.json")).expect("checked release manifest")
});

async fn history(locale: Locale) -> History {
    // A deploy publishes after the binary starts. Read the atomic tag file on demand, never on map or home requests.
    let tags = tokio::fs::read("storage/app/changelog.json")
        .await
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default();
    MANIFEST.history(locale, &tags)
}

impl Manifest {
    fn history(&self, locale: Locale, tags: &BTreeMap<String, String>) -> History {
        let mut records = self.published.clone();
        // Only the manifest can name public text. An unassigned key or a file from a newer build grants nothing.
        for key in &self.web {
            let Some(tag) = tags.get(key) else { continue };
            let Some((date, _)) = web_date(tag) else { continue };
            if let Some(record) = records.iter_mut().find(|r| r.channel == "web" && r.version == *tag) {
                record.notes.push(key.clone());
            } else {
                records.push(Record {
                    channel: "web".into(),
                    date,
                    version: tag.clone(),
                    notes: vec![key.clone()],
                });
            }
        }
        // Date alone would leave the tenth deployment of the day behind the second.
        records.sort_by_cached_key(|r| std::cmp::Reverse((r.date.clone(), web_date(&r.version).map(|v| v.1))));
        let releases = records.into_iter().filter_map(|r| r.localize(locale)).collect();
        History { releases }
    }
}

impl Record {
    fn localize(self, locale: Locale) -> Option<Release> {
        if !valid_date(&self.date) {
            return None;
        }
        let platform = match self.channel.as_str() {
            "web" if web_date(&self.version)?.0 == self.date => locale.t("changelog.web"),
            "google-play" if store_version(&self.version) => locale.t("changelog.android"),
            "app-store" if store_version(&self.version) => locale.t("changelog.iphone"),
            _ => return None,
        };
        let notes: Vec<_> = self
            .notes
            .iter()
            .filter(|key| key.starts_with("changelog.note.") && locale.t(key) != *key)
            .map(|key| locale.t(key).to_owned())
            .collect();
        (!notes.is_empty()).then_some(Release {
            date: self.date,
            platform,
            version: self.version,
            notes,
        })
    }
}

fn store_version(version: &str) -> bool {
    (2..=3).contains(&version.split('.').count())
        && version
            .split('.')
            .all(|part| !part.is_empty() && part.bytes().all(|c| c.is_ascii_digit()))
}

fn valid_date(date: &str) -> bool {
    date.len() == 10
        && date
            .parse::<Date>()
            .is_ok_and(|day| day.year() > 0 && day.to_string() == date)
}

/// Web tags have a calendar day and an optional deployment number, never a tester build suffix.
fn web_date(tag: &str) -> Option<(String, u32)> {
    let mut parts = tag.strip_prefix('v')?.split('.');
    let (year, month, day) = (parts.next()?, parts.next()?, parts.next()?);
    let suffix = parts.next().unwrap_or("1");
    let date = format!("{year}-{month}-{day}");
    if parts.next().is_some() || !suffix.bytes().all(|c| c.is_ascii_digit()) || !valid_date(&date) {
        return None;
    }
    Some((date, suffix.parse().ok()?))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reject_invalid_dates_and_prereleases() {
        assert!(web_date("v2028.02.29.2").is_some());
        for invalid in ["v2026.02.29", "v2026.01.1", "v2026.01.10.2-beta", "v2026.01.10.+2"] {
            assert!(web_date(invalid).is_none());
        }
        assert!(!store_version("1.+2"));
    }

    #[test]
    fn only_public_channels_and_assigned_keys_survive() {
        let manifest: Manifest = serde_json::from_value(serde_json::json!({
            "web": ["changelog.note.heat","changelog.note.layers","changelog.note.live","changelog.note.history"],
            "published": [
                {"channel":"app-store","date":"2026-12-01","version":"1.2","notes":["changelog.note.statistics"]},
                {"channel":"google-play","date":"2026-12-02","version":"2.0.1","notes":["changelog.note.statistics"]},
                {"channel":"app-store","date":"2026-02-30","version":"1.3","notes":["changelog.note.history"]},
                {"channel":"testflight","date":"2026-12-04","version":"1.3","notes":["changelog.note.history"]},
                {"channel":"google-play","date":"2026-12-03","version":"v0.1.0-18","notes":["changelog.note.history"]}
            ]
        }))
        .unwrap();
        let tags = BTreeMap::from([
            ("changelog.note.heat".into(), "v2026.12.10.2".into()),
            ("changelog.note.layers".into(), "v2026.12.10.10".into()),
            ("changelog.note.live".into(), "v2026.12.10.10".into()),
            ("changelog.note.history".into(), "v0.1.0-18".into()),
            ("nav.login".into(), "v2026.12.11".into()),
        ]);
        assert_eq!(manifest.history(Locale::En, &BTreeMap::new()).releases.len(), 2);
        let entries = manifest.history(Locale::En, &tags).releases;
        assert_eq!(
            entries.iter().map(|r| r.version.as_str()).collect::<Vec<_>>(),
            ["v2026.12.10.10", "v2026.12.10.2", "2.0.1", "1.2"]
        );
        assert_eq!(entries[0].notes.len(), 2);
    }
}
