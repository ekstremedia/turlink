//! Kartverket's Atom download feed for the dataset: which entry is the national archive in EPSG:25833, and
//! when it was made. The feed has one entry for each region and projection.

use std::io::BufRead;

use super::download::ARCHIVE_URL;
use super::xml::{Document, Namespace};
use super::{Failure, Limits, Reason};

const CRS_TERM: &str = "EPSG:25833";

/// The national entry, with its own times kept apart from the feed's: the address is reused, so neither
/// alone says whether the file is new (the digest does).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Entry {
    pub feed_updated: Option<String>,
    pub updated: Option<String>,
    pub published: Option<String>,
}

#[derive(Default)]
struct Listed {
    categories: Vec<String>,
    links: Vec<String>,
    updated: Option<String>,
    published: Option<String>,
}

impl Listed {
    /// Whether it offers a file with the national archive's name, wherever that file is said to be.
    fn offers_the_national_file(&self) -> bool {
        let name = file_name(ARCHIVE_URL);

        self.links.iter().any(|link| file_name(link) == name)
    }
}

/// The one entry that offers the national GML archive in EPSG:25833 at the address we download from. None,
/// two, or another address for it are refusals: the address is never taken from the feed.
pub fn national_entry(source: impl BufRead, limits: &Limits) -> Result<Entry, Failure> {
    let mut document = Document::new(source, limits);

    if !document.root()?.is(Namespace::Atom, "feed") {
        return Err(Reason::FeedInvalid.into());
    }

    let mut feed_updated = None;
    let mut national = Vec::new();

    while let Some(element) = document.child()? {
        if element.is(Namespace::Atom, "entry") {
            let entry = listed(&mut document)?;
            if entry.offers_the_national_file() {
                national.push(entry);
            }
        } else if element.is(Namespace::Atom, "updated") {
            time(&mut feed_updated, document.text()?)?;
        } else {
            document.skip()?;
        }
    }
    document.finish()?;

    let entry = match national.as_slice() {
        [entry] => entry,
        [] => return Err(Reason::FeedEntryMissing.into()),
        _ => return Err(Reason::FeedEntryDuplicate.into()),
    };

    if !entry.categories.iter().any(|term| term == CRS_TERM) {
        return Err(Reason::WrongCrs.into());
    }
    if entry.links.iter().any(|link| link != ARCHIVE_URL) {
        return Err(Reason::FeedUrlRefused.into());
    }

    let given = |time: &Option<String>| time.clone().filter(|time| !time.is_empty());

    Ok(Entry {
        feed_updated: given(&feed_updated),
        updated: given(&entry.updated),
        published: given(&entry.published),
    })
}

fn listed<R: BufRead>(document: &mut Document<R>) -> Result<Listed, Failure> {
    let mut entry = Listed::default();

    while let Some(element) = document.child()? {
        if element.is(Namespace::Atom, "category") {
            entry.categories.extend(element.attribute("term").map(str::to_owned));
            document.skip()?;
        } else if element.is(Namespace::Atom, "link") {
            entry.links.extend(element.attribute("href").map(str::to_owned));
            document.skip()?;
        } else if element.is(Namespace::Atom, "updated") {
            time(&mut entry.updated, document.text()?)?;
        } else if element.is(Namespace::Atom, "published") {
            time(&mut entry.published, document.text()?)?;
        } else {
            document.skip()?;
        }
    }

    Ok(entry)
}

/// Reads one time, which its place has at most once. The report prints these, so only a date and time
/// gets through: nothing that could steer a terminal.
fn time(field: &mut Option<String>, text: String) -> Result<(), Failure> {
    let text = text.trim();

    if text.len() > 40
        || !text
            .bytes()
            .all(|byte| byte.is_ascii_digit() || b"-:.+TZ".contains(&byte))
        || field.replace(text.to_owned()).is_some()
    {
        return Err(Reason::FeedInvalid.into());
    }

    Ok(())
}

fn file_name(url: &str) -> &str {
    url.rsplit('/').next().unwrap_or(url)
}
