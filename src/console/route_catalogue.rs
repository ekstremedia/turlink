//! The national trail import (`support::route_catalogue`, docs/route-catalogue.md):
//!
//! ```shell
//! turlink-web routes:sync                    # the whole run, which publishes (console/route_publication.rs)
//! turlink-web routes:sync --dry-run          # report on a publication
//! turlink-web routes:sync --stage-candidate  # stage it as a candidate generation, and derive it
//! turlink-web routes:derive <generation>     # derive a staged one again, after a change of the rules
//! turlink-web routes:tiles [generation]      # make its map tiles, or those of what is published
//! turlink-web routes:report <generation>     # count a derived one, or list a part of it with --area or --route
//! turlink-web routes:review <generation> <file>  # hold a review of an outing against it, and --store it
//! turlink-web routes:outings <generation>    # the reviewed outings, and whether each may be followed
//! turlink-web routes:find "<words>"          # the ids of what the public search finds by those words
//! turlink-web routes:suspend <outing> --reference=…  # stop one at once; routes:lift takes it back
//! ```

use std::fmt::Display;
use std::path::PathBuf;

use laravel::config::Section;
use laravel::console::{Console, command};
use laravel::str::Uuid;

use super::route_publication::{fail, full_sync};
use crate::config::route_catalogue::RouteCatalogue;
use crate::support::route_catalogue::closing::{self, Closer, Suspension};
use crate::support::route_catalogue::derive::derive;
use crate::support::route_catalogue::draw::Ceilings;
use crate::support::route_catalogue::find::{Found, find};
use crate::support::route_catalogue::listing::listing;
use crate::support::route_catalogue::outings::{self, Shared, Unfit, outings, settle};
use crate::support::route_catalogue::report::SAMPLE;
use crate::support::route_catalogue::search::{Area, NotAnArea, ran_out_of_time};
use crate::support::route_catalogue::stage::stage;
use crate::support::route_catalogue::survey::{self, Bounds, survey};
use crate::support::route_catalogue::switches::{self, Switch};
use crate::support::route_catalogue::tiles;
use crate::support::route_catalogue::{Failure, Limits, Reason, Source, inspect};

/// Fetch the national trail publication and publish it, or hold it for a person. With a flag, only report on it or
/// stage it.
#[command("routes:sync")]
pub async fn sync_routes(
    /// Report only, without a database.
    #[arg(long)]
    dry_run: bool,
    /// Write the publication into the database as a candidate generation that nothing shows, and derive it.
    #[arg(long)]
    stage_candidate: bool,
    /// Compare the candidate with this generation, whose identities it then continues. Without it, it is compared
    /// with nothing.
    #[arg(long, value_name = "GENERATION", requires = "stage_candidate")]
    against: Option<i64>,
    /// Read this downloaded archive instead of fetching Kartverket's.
    #[arg(long, value_name = "ZIP")]
    file: Option<PathBuf>,
    /// Recorded with what the run publishes.
    #[arg(long, conflicts_with_all = ["dry_run", "stage_candidate"])]
    reference: Option<String>,
    console: &mut Console,
    catalogue: Section<RouteCatalogue>,
) -> laravel::Result<u8> {
    if dry_run && stage_candidate {
        console.error("routes:sync takes --dry-run or --stage-candidate, not both.");

        return Ok(2);
    }

    let temporary = laravel::config().app.base_path.join(&catalogue.path);
    let source = file.map_or(Source::National, Source::File);
    if !dry_run && !stage_candidate {
        return Ok(full_sync(source, reference, &catalogue, console).await);
    }
    if dry_run {
        return match inspect(source, &temporary, Limits::default()).await {
            Ok(report) => Ok(report.conclude(&SAMPLE, console)),
            Err(failure) => Ok(refuse("routes:sync", &failure, console)),
        };
    }

    match stage(source, &temporary, Limits::default(), against).await {
        Ok(staged) => {
            console.line(staged.to_string());
            console.line("");

            // Its own step: what was staged stays when this fails, and routes:derive tries again.
            Ok(derive_and_settle("routes:sync", staged.generation_id, console).await)
        }
        // Switched off is not a failure of this run: it ends as a whole run does.
        Err(failure) if failure.reason == Reason::ImportsOff => Ok(fail("routes:sync", &failure, console)),
        Err(failure) => Ok(refuse("routes:sync", &failure, console)),
    }
}

/// Derive the shapes, labels and drawings of a staged generation. Nothing is fetched.
#[command("routes:derive")]
pub async fn derive_routes(
    /// The generation, as routes:sync --stage-candidate prints it.
    generation: i64,
    console: &mut Console,
) -> laravel::Result<u8> {
    Ok(derive_and_settle("routes:derive", generation, console).await)
}

/// Derives a generation, and holds the reviewed outings against what came out.
async fn derive_and_settle(command: &str, generation: i64, console: &mut Console) -> u8 {
    let ceilings = Ceilings::default();
    let status = print(command, derive(generation, ceilings.clone()).await, console);
    if status != 0 {
        return status;
    }

    print(command, settle(generation, &ceilings).await, console)
}

/// Make the map tiles of the routes' paths, of a derived generation or of what is published. Those that are there
/// are left as they are.
#[command("routes:tiles")]
pub async fn route_tiles(
    /// The generation. Without one, the published one.
    generation: Option<i64>,
    console: &mut Console,
) -> laravel::Result<u8> {
    Ok(match tiles::make(generation).await {
        Ok(made) => {
            console.line(made.to_string());

            0
        }
        // As a writer of the catalogue ends, so that a script can tell that another had it.
        Err(failure) => fail("routes:tiles", &failure, console),
    })
}

/// Count what a derived generation holds and why routes are left out, or list the routes of one area.
#[command("routes:report")]
pub async fn report_routes(
    /// A derived generation.
    generation: i64,
    /// List the routes with a line in this box instead, with their names. Never commit what it prints.
    #[arg(long, value_name = "WEST,SOUTH,EAST,NORTH", allow_hyphen_values = true)]
    area: Option<String>,
    /// List the segments of this one route instead, as a review names them. Never commit what it prints.
    #[arg(long, value_name = "ROUTE", conflicts_with = "area")]
    route: Option<Uuid>,
    console: &mut Console,
) -> laravel::Result<u8> {
    if let Some(route) = route {
        let listing = listing(generation, route, &Ceilings::default()).await;

        return Ok(print("routes:report", listing, console));
    }
    let now = laravel::now().timestamp();
    let Some(text) = area else {
        return Ok(print("routes:report", survey(generation, now).await, console));
    };

    match text.parse::<Bounds>() {
        Ok(bounds) => Ok(print(
            "routes:report",
            survey::area(generation, bounds, now).await,
            console,
        )),
        Err(reason) => {
            console.error(format!("--area: {reason}"));

            Ok(2)
        }
    }
}

/// Hold a review of an outing against a derived generation. Stores nothing without --store.
#[command("routes:review")]
pub async fn review_outing(
    /// The derived generation the review was made from.
    generation: i64,
    /// The review, as docs/route-catalogue.md describes it.
    file: PathBuf,
    /// Store it, as a new outing or as the next version of the one it names.
    #[arg(long)]
    store: bool,
    console: &mut Console,
) -> laravel::Result<u8> {
    let (ceilings, now) = (Ceilings::default(), laravel::now().timestamp());
    let document = match outings::open(&file).await {
        Ok(document) => document,
        Err(unfit) => return Ok(decline("routes:review", &unfit, console)),
    };

    if !store {
        return Ok(match outings::check(&document, generation, &ceilings, now).await {
            Ok(checked) => {
                console.line(format!(
                    "The review holds. Nothing is stored without --store.\n{checked}"
                ));

                0
            }
            Err(unfit) => decline("routes:review", &unfit, console),
        });
    }

    Ok(match outings::store(&document, generation, &ceilings, now).await {
        Ok(stored) => {
            console.line(format!(
                "Stored version {} of outing {}. A later sync publishes it, not this command.",
                stored.version, stored.outing
            ));

            0
        }
        Err(unfit) => decline("routes:review", &unfit, console),
    })
}

/// List the reviewed outings against a derived generation, and whether each may be followed now. It judges nothing: a
/// review that was stored from another generation is told as not judged.
#[command("routes:outings")]
pub async fn list_outings(
    /// A derived generation.
    generation: i64,
    console: &mut Console,
) -> laravel::Result<u8> {
    match outings(generation, laravel::now().timestamp()).await {
        Ok(outings) => {
            console.line(format!(
                "outings\n  reviewed     {}\n  followable   {}",
                outings.len(),
                outings.iter().filter(|outing| outing.eligibility.is_ok()).count()
            ));
            if switches::off(Switch::Follow).await?.is_some() {
                console.line("  following is switched off: none can be started until routes:follow on");
            }
            for outing in outings {
                console.line(format!("\n{outing}"));
            }

            Ok(0)
        }
        Err(failure) => Ok(refuse("routes:outings", &failure, console)),
    }
}

/// Find a route or an outing by its name, as the public search does, to learn its id. It only reads, and also while the
/// catalogue is closed.
#[command("routes:find")]
pub async fn find_routes(
    /// The name, or a part of it, as a person reads it on the page.
    words: String,
    /// Only what has a line in this box, no side over 200 km. Without it, everywhere.
    #[arg(long, value_name = "WEST,SOUTH,EAST,NORTH", allow_hyphen_values = true)]
    area: Option<String>,
    console: &mut Console,
) -> laravel::Result<u8> {
    let area = match area.as_deref().map(area_of) {
        None => Area::EVERYWHERE,
        Some(Ok(area)) => area,
        Some(Err(reason)) => {
            console.error(format!("--area: {reason}"));

            return Ok(2);
        }
    };

    match find(&words, area, laravel::now().timestamp()).await {
        Ok(found) => console.line(found.to_string()),
        Err(error) if ran_out_of_time(&error) => console.line(Found::TooBroad.to_string()),
        Err(error) => return Err(error),
    }

    Ok(0)
}

/// `west,south,east,north` as the public search takes an area.
fn area_of(text: &str) -> Result<Area, &'static str> {
    let numbers: Option<Vec<f64>> = text.split(',').map(|number| number.trim().parse().ok()).collect();
    let corners = numbers.and_then(|numbers| <[f64; 4]>::try_from(numbers).ok());

    corners
        .ok_or(NotAnArea::Invalid)
        .and_then(Area::new)
        .map_err(|not| match not {
            NotAnArea::Invalid => "four numbers, west,south,east,north, west of east and south of north",
            NotAnArea::TooLarge => "no side may be over 200 km",
        })
}

/// Stop an outing, or a marked route, from being followed, in every generation and at once.
#[command("routes:suspend")]
pub async fn suspend_followed(
    /// The outing's id. Or name a marked route with --route.
    outing: Option<Uuid>,
    /// The marked route's public id.
    #[arg(
        long,
        value_name = "ROUTE",
        conflicts_with = "outing",
        required_unless_present = "outing"
    )]
    route: Option<Uuid>,
    /// Who decided and why. For the operator, never shown to a visitor.
    #[arg(long, alias = "reason")]
    reference: String,
    console: &mut Console,
) -> laravel::Result<u8> {
    let Some(closer) = Closer::named(outing, route) else {
        return Ok(2);
    };
    let done = match closer {
        Closer::Outing(outing) => outings::suspend(outing, &reference)
            .await
            .map(|()| vec![format!("Outing {outing} is suspended.")]),
        Closer::Route(route) => closing::suspend_route(route, &reference)
            .await
            .map(|done| suspended(route, done)),
    };

    Ok(match done {
        Ok(lines) => {
            lines.into_iter().for_each(|line| console.line(line));
            let others = outings::sharing(closer).await?;
            tell_shared(
                others.iter().filter(|other| !other.is_suspended),
                "Not suspended, and over some of the same segments. Suspend each that is the same way:",
                console,
            );

            0
        }
        Err(unfit) => decline("routes:suspend", &unfit, console),
    })
}

/// What is said of a route's suspension.
fn suspended(route: Uuid, done: Suspension) -> Vec<String> {
    let Suspension::Recorded {
        is_withdrawn,
        has_ground,
    } = done
    else {
        return vec![format!(
            "Route {route} is already suspended. Nothing is recorded, and what it closes stays closed."
        )];
    };
    let mut lines = vec![format!("Route {route} is suspended.")];
    if is_withdrawn {
        lines.push("It is not in what is shown: withdrawn. It is closed should it be shown again.".to_owned());
    }
    if !has_ground {
        lines.push("No generation holds its line any more, so only a route with this id is closed.".to_owned());
    }

    lines
}

/// Names the other outings over the same segments, for a person to decide about.
fn tell_shared<'a>(others: impl Iterator<Item = &'a Shared>, said: &str, console: &mut Console) {
    let others: Vec<&Shared> = others.collect();
    if others.is_empty() {
        return;
    }
    console.line(said);
    for other in others {
        let called = outings::called(other.name.as_deref(), other.number.as_deref());
        console.line(format!("  outing {} {called}", other.outing));
    }
}

/// Take the suspension of an outing or of a marked route back. It approves nothing.
#[command("routes:lift")]
pub async fn lift_suspension(
    /// The outing's id. Or name a marked route with --route.
    outing: Option<Uuid>,
    /// The marked route's public id.
    #[arg(
        long,
        value_name = "ROUTE",
        conflicts_with = "outing",
        required_unless_present = "outing"
    )]
    route: Option<Uuid>,
    /// Who decided and why. For the operator, never shown to a visitor.
    #[arg(long, alias = "reason")]
    reference: String,
    console: &mut Console,
) -> laravel::Result<u8> {
    let Some(closer) = Closer::named(outing, route) else {
        return Ok(2);
    };
    let done = match closer {
        Closer::Outing(outing) => outings::lift(outing, &reference).await.map(|()| Vec::new()),
        Closer::Route(route) => closing::lift_route(route, &reference).await,
    };

    Ok(match done {
        Ok(routes) => {
            console.line(match closer {
                Closer::Outing(outing) => format!("Outing {outing} is no longer suspended."),
                Closer::Route(route) => format!("Route {route} is no longer suspended."),
            });
            let others = outings::sharing(closer).await?;
            let others: Vec<&Shared> = others.iter().filter(|other| other.is_suspended).collect();
            const STILL: &str = "Still suspended, and over some of the same segments. Lift each that is the same way:";
            if routes.is_empty() {
                tell_shared(others.into_iter(), STILL, console);
            } else {
                console.line(STILL);
                for route in routes {
                    let called = outings::called(route.name.as_deref(), route.number.as_deref());
                    console.line(format!("  route {} {called}", route.route));
                }
                for other in others {
                    let called = outings::called(other.name.as_deref(), other.number.as_deref());
                    console.line(format!("  outing {} {called}", other.outing));
                }
            }

            0
        }
        Err(unfit) => decline("routes:lift", &unfit, console),
    })
}

/// Prints what a step answered, and answers the exit status.
fn print(command: &str, outcome: Result<impl Display, Failure>, console: &mut Console) -> u8 {
    match outcome {
        Ok(done) => {
            console.line(done.to_string());

            0
        }
        Err(failure) => refuse(command, &failure, console),
    }
}

/// Every reason there was, a line each.
fn decline(command: &str, unfit: &Unfit, console: &mut Console) -> u8 {
    console.error(format!("{command} {unfit}"));

    1
}

fn refuse(command: &str, failure: &Failure, console: &mut Console) -> u8 {
    console.error(format!("{command} failed: {failure}"));

    1
}
