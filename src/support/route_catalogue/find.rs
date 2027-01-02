//! The operator's way from a route's name to its id (`docs/route-catalogue.md`, "Operating"), for a person who reports
//! a mistake names a route as the page shows it. It is **the public search itself** ([`super::search`]), of every
//! activity and by default of everywhere, so that the two agree on what words find. It only reads, and it also reads
//! what a closed catalogue was showing.

use std::collections::BTreeMap;
use std::fmt::{self, Display, Formatter};
use std::time::Duration;

use laravel::db::{self, FromRow};
use laravel::str::Uuid;
use laravel::time::Timestamp;

use super::closing::{Closer, closes};
use super::describe::Activity;
use super::fold::fold;
use super::publish::{self, Publication};
use super::review::Lapse;
use super::search::{Area, Bounds, Hit, NoFollow, Outcome, Search, search};

/// The most results that are shown. How many there are is told whatever this is.
pub const MOST: usize = 50;

/// How long the look may take. A visitor's search has less: somebody waits for this one.
const TIME: Duration = Duration::from_secs(30);

/// What the words came to.
#[derive(Debug)]
pub enum Found {
    /// There is no publication that this program shows.
    Nothing,
    /// The words match more than the search tells apart.
    TooBroad,
    Matches {
        words: String,
        /// The catalogue is closed: this is what it was showing.
        closed: bool,
        total: i64,
        results: Vec<Match>,
    },
}

/// One result, as the public search tells it.
#[derive(Debug)]
pub struct Match {
    pub hit: Hit,
    /// Of a route, the reviewed outings it has that the publication shows something of.
    pub outings: Vec<Uuid>,
    /// The catalogue is closed: no visitor can follow anything now.
    pub closed: bool,
    /// Of a route, the suspensions that close it.
    pub closed_by: Vec<Closer>,
    /// Of what is suspended, the routes its suspension closes.
    pub closes: Vec<Uuid>,
}

/// Looks for `words` in an area.
pub async fn find(words: &str, area: Area, moment: Timestamp) -> laravel::Result<Found> {
    publish::read_also_closed(moment, async |publication| {
        let Some(publication) = publication else {
            return Ok(Found::Nothing);
        };
        let closed = publish::head().await?.is_some_and(|head| head.is_closed());
        let asked = Search {
            paths: false,
            area,
            text: Some(fold(words)),
            activities: Activity::ALL.to_vec(),
            grades: Vec::new(),
        };
        let bounds = Bounds {
            time: TIME,
            ..Bounds::default()
        };
        let found = match search(&publication, &asked, None, MOST, bounds).await? {
            Outcome::TooBroad => return Ok(Found::TooBroad),
            Outcome::Found(found) => found,
        };
        let outings = outings_by_route(&publication).await?;
        let closing = closes(publication.generation_id).await?;

        Ok(Found::Matches {
            words: words.to_owned(),
            closed,
            total: found.total,
            results: found
                .results
                .into_iter()
                .map(|(_, hit)| {
                    let id = hit.summary.id;
                    let outings = outings.get(&id).cloned().unwrap_or_default();
                    let closed_by = closing
                        .iter()
                        .filter(|(_, routes)| routes.iter().any(|closed| closed.route == id))
                        .map(|(&closer, _)| closer)
                        .collect();
                    let closes = closing
                        .get(&Closer::Outing(id))
                        .or_else(|| closing.get(&Closer::Route(id)))
                        .into_iter()
                        .flatten()
                        .map(|closed| closed.route)
                        .collect();

                    Match {
                        hit,
                        outings,
                        closed,
                        closed_by,
                        closes,
                    }
                })
                .collect(),
        })
    })
    .await
}

/// The outings of each route that has any, by the route's public id: those a visitor is shown something of.
async fn outings_by_route(publication: &Publication) -> laravel::Result<BTreeMap<Uuid, Vec<Uuid>>> {
    #[derive(FromRow)]
    struct Row {
        route: Uuid,
        outing: Uuid,
    }

    let shown: Vec<i64> = publication
        .reviews
        .iter()
        .filter(|review| matches!(review.eligibility, Ok(()) | Err(Lapse::Expired | Lapse::Suspended)))
        .map(|review| review.review_id)
        .collect();
    let shown = serde_json::to_string(&shown)?;
    let generation = publication.generation_id;
    let rows = db::query!(
        "SELECT i.public_id AS route, o.public_id AS outing
           FROM route_reviews r
           JOIN route_outings o ON o.id = r.outing_id
           JOIN route_identities i ON i.id = o.identity_id
           JOIN route_outing_outcomes c ON c.generation_id = {generation} AND c.review_id = r.id AND c.lapse IS NULL
          WHERE r.id IN (SELECT jsonb_array_elements_text({shown}::jsonb)::bigint)
          ORDER BY o.id"
    )
    .select_as::<Row>()
    .await?;
    let mut outings: BTreeMap<Uuid, Vec<Uuid>> = BTreeMap::new();
    for row in rows {
        outings.entry(row.route).or_default().push(row.outing);
    }

    Ok(outings)
}

impl Display for Found {
    fn fmt(&self, out: &mut Formatter) -> fmt::Result {
        match self {
            Self::Nothing => write!(
                out,
                "Nothing found: no publication is shown here. routes:status says why."
            ),
            Self::TooBroad => write!(
                out,
                "Too many match to list: give more of the name, or --area=west,south,east,north."
            ),
            Self::Matches {
                words,
                closed,
                total,
                results,
            } => {
                if *closed {
                    writeln!(
                        out,
                        "The catalogue is closed, so visitors find nothing. This is what it was showing."
                    )?;
                }
                let shown = i64::try_from(results.len()).unwrap_or(i64::MAX);
                if results.is_empty() {
                    return write!(out, "Nothing found for \"{words}\".");
                }
                if *total > shown {
                    write!(
                        out,
                        "{total} found for \"{words}\", the first {shown} shown. Give more of the name; \
                         --area=west,south,east,north lists those there first."
                    )?;
                } else {
                    write!(out, "{total} found for \"{words}\".")?;
                }
                for found in results {
                    write!(out, "\n\n{found}")?;
                }

                Ok(())
            }
        }
    }
}

impl Display for Match {
    fn fmt(&self, out: &mut Formatter) -> fmt::Result {
        let summary = &self.hit.summary;
        writeln!(out, "{} {}", summary.kind, summary.id)?;

        let name = match (&summary.name, &summary.number) {
            (Some(name), _) => format!("\"{name}\""),
            (None, Some(number)) => format!("none, called by its number \"{number}\""),
            (None, None) => "none".to_owned(),
        };
        writeln!(out, "  name         {name}")?;

        // A route's length is that of its one marked line, an outing's is all of it as it is gone.
        let length = match summary.total_m.or(summary.length_m) {
            Some(metres) if metres < 1000 => format!("{metres} m"),
            Some(metres) => format!("{:.1} km", metres as f64 / 1000.0),
            None => "no one length".to_owned(),
        };
        writeln!(out, "  activity     {}, {length}", summary.activity)?;

        match summary.route_id {
            Some(route) => writeln!(out, "  of route     {route}")?,
            None if self.outings.is_empty() => writeln!(out, "  outings      none")?,
            None => {
                let outings: Vec<String> = self.outings.iter().map(Uuid::to_string).collect();
                writeln!(out, "  outings      {}", outings.join(" "))?;
            }
        }

        let when = if self.closed {
            " once the catalogue is reopened"
        } else {
            ""
        };
        match summary.follow_reason {
            None => writeln!(out, "  follow       can be followed{when}")?,
            Some(reason) if summary.follow_lines => {
                writeln!(
                    out,
                    "  follow       can be followed as its lines{when}: {}",
                    why(reason)
                )?;
            }
            Some(reason) if NoFollow::NO_ONE_LINE.map(NoFollow::key).contains(&reason) => {
                writeln!(out, "  follow       no: {}, and is over the limits", why(reason))?;
            }
            Some(reason) => writeln!(out, "  follow       no: {}", why(reason))?,
        }
        for closer in &self.closed_by {
            writeln!(out, "  closed by    {closer}")?;
        }
        if !self.closes.is_empty() {
            let routes: Vec<String> = self.closes.iter().map(Uuid::to_string).collect();
            writeln!(out, "  closes       {}", routes.join(" "))?;
        }

        // The middle of all of it, to tell two of one name apart.
        let [west, south, east, north] = summary.bounds;
        write!(
            out,
            "  about        latitude {:.2}, longitude {:.2}",
            f64::midpoint(south, north),
            f64::midpoint(west, east)
        )
    }
}

/// Why something cannot be followed, in the operator's words.
fn why(reason: &str) -> &str {
    match reason {
        key if key == NoFollow::Network.key() => "it has several branches",
        key if key == NoFollow::Sections.key() => "it is in parts that are not joined",
        key if key == NoFollow::Unclear.key() => "it is not clear how it hangs together",
        key if key == NoFollow::TooLong.key() => "it is over the limits",
        key if key == NoFollow::PartClosed.key() => "a suspension closes part of it",
        key if key == NoFollow::TooShort.key() => "its line is too short",
        key if key == NoFollow::Expired.key() => "its review has run out",
        key if key == NoFollow::Suspended.key() => "it is suspended",
        key if key == NoFollow::Off.key() => "Follow is switched off",
        key => key,
    }
}
