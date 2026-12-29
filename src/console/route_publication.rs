//! Publishing the trail catalogue and operating it (`support::route_catalogue`, docs/route-catalogue.md,
//! "Operating"). Each command is one function of the support modules, which the administrators' area can call too.
//!
//! ```shell
//! turlink-web routes:sync                       # check, fetch, stage, derive, then publish or hold; and prune
//! turlink-web routes:status                     # what is shown, what waits and what ran last
//! turlink-web routes:publish <generation> --reference=… --override=<reason>…  # publish a held candidate
//! turlink-web routes:rollback --reference=…     # show the previous good one, pinned; routes:resume lifts the pin
//! turlink-web routes:close --reference=…        # take everything out of view at once; routes:reopen shows it again
//! turlink-web routes:prune                      # remove what is no longer needed
//! turlink-web routes:questions <generation>     # its identity questions; routes:answer <question> yes|no answers
//! turlink-web routes:correct <route> --identity=<identity> | --own --reference=…
//! ```
//!
//! `routes:sync` and `routes:publish` end with an `outcome:` line and a status a script can tell apart
//! ([`status_of`]). Every other command ends 0; or with `outcome: busy` (75), `outcome: closed` (6) or
//! `outcome: failed` (1) and its reason code.

use laravel::config::Section;
use laravel::console::{Console, command};
use laravel::str::Uuid;

use crate::config::route_catalogue::RouteCatalogue;
use crate::support::route_catalogue::gates::Gates;
use crate::support::route_catalogue::publish::{self, Verdict};
use crate::support::route_catalogue::questions::{self, Correction};
use crate::support::route_catalogue::switches::{self, Switch};
use crate::support::route_catalogue::sync::{Options, Outcome, space, sync};
use crate::support::route_catalogue::{Failure, Reason, Source, prune, status};

/// Visitors see something new.
pub const PUBLISHED: u8 = 0;
/// It failed, or the candidate is refused.
pub const FAILED: u8 = 1;
/// The source has what is shown.
pub const UNCHANGED: u8 = 3;
/// A candidate waits for a person.
pub const HELD: u8 = 4;
/// A rollback holds what is shown.
pub const PINNED: u8 = 5;
/// The catalogue is closed.
pub const CLOSED: u8 = 6;
/// Imports are switched off.
pub const OFF: u8 = 7;
/// `routes:status --check` found something that needs somebody.
pub const ATTENTION: u8 = 8;
/// Another run is under way: try again (`EX_TEMPFAIL`).
pub const BUSY: u8 = 75;

/// The exit status of an outcome. A refused candidate is a failure: no one can publish it.
pub fn status_of(outcome: &Outcome) -> u8 {
    match outcome {
        Outcome::Published { .. } => PUBLISHED,
        Outcome::Unchanged => UNCHANGED,
        Outcome::Held { .. } => HELD,
        Outcome::Refused { .. } => FAILED,
        Outcome::Pinned { .. } => PINNED,
        Outcome::Closed => CLOSED,
        Outcome::Off => OFF,
    }
}

/// The whole run, as `routes:sync` without a flag does it.
pub async fn full_sync(
    source: Source,
    reference: Option<String>,
    catalogue: &RouteCatalogue,
    console: &mut Console,
) -> u8 {
    let temporary = laravel::config().app.base_path.join(&catalogue.path);
    let mut options = Options::new(source, temporary);
    if let Some(reference) = reference {
        options.reference = reference;
    }
    if let Err(failure) = publish::accountable(&options.reference) {
        return fail("routes:sync", &failure, console);
    }
    // Told before anything is asked for.
    match space(&options.temporary).await {
        Ok(room) => console.line(room.to_string()),
        Err(failure) => return fail("routes:sync", &failure, console),
    }

    let synced = match sync(&options, laravel::now().timestamp()).await {
        Ok(synced) => synced,
        Err(failure) => return fail("routes:sync", &failure, console),
    };
    match &synced.pruned {
        Ok(pruned) => console.line(pruned.to_string()),
        Err(failure) => console.error(format!("routes:sync could not prune: {failure}")),
    }
    if let Some(sequence) = synced.reviews {
        console.line(format!("reviews published under sequence {sequence}"));
    }
    match synced.outcome {
        Ok(outcome) => {
            console.line(outcome.to_string());
            if let Outcome::Held { generation_id, .. }
            | Outcome::Pinned {
                generation_id: Some(generation_id),
                ..
            } = outcome
                && let Err(error) = tell(generation_id, console).await
            {
                console.error(format!("routes:sync could not tell of the corrections: {error}"));
            }

            status_of(&outcome)
        }
        Err(failure) => fail("routes:sync", &failure, console),
    }
}

/// What each standing correction came to in a candidate that waits.
async fn tell(candidate: i64, console: &mut Console) -> laravel::Result<()> {
    for told in questions::told(candidate).await? {
        console.line(told.to_string());
    }

    Ok(())
}

/// Busy is apart from failed: nothing is wrong, and the same command will do later.
pub(super) fn fail(command: &str, failure: &Failure, console: &mut Console) -> u8 {
    let (outcome, status) = match failure.reason {
        Reason::Busy => ("busy", BUSY),
        Reason::Closed => ("closed", CLOSED),
        Reason::ImportsOff => ("off", OFF),
        _ => ("failed", FAILED),
    };
    console.line(format!("outcome: {outcome}"));
    console.error(format!("{command} {outcome}: {failure}"));

    status
}

/// Show what needs somebody, what is switched off, what is published, what waits and what ran last.
#[command("routes:status")]
pub async fn catalogue_status(
    /// Exit 8 when something needs somebody, for whatever watches the catalogue.
    #[arg(long)]
    check: bool,
    console: &mut Console,
    catalogue: Section<RouteCatalogue>,
) -> laravel::Result<u8> {
    if !status::migrated().await? {
        console.line("needs somebody");
        console.line("  * This database does not have the catalogue's tables, or not all of them: run the migrations.");
        console.line(
            "    The runbook says how: \"3. After an upgrade, or the first time on a machine\" (docs/route-catalogue.md).",
        );

        return Ok(if check { ATTENTION } else { FAILED });
    }
    let status = status::status(laravel::now().timestamp()).await?;
    let temporary = laravel::config().app.base_path.join(&catalogue.path);
    let room = space(&temporary).await;
    let needs = status.needs(room.as_ref().ok().copied());
    match needs.as_slice() {
        [] => console.line("needs somebody: nothing"),
        _ => {
            console.line("needs somebody");
            needs.iter().for_each(|line| console.line(format!("  * {line}")));
        }
    }
    let held = status.held_back();
    if !held.is_empty() {
        console.line("held back by a person");
        held.iter().for_each(|line| console.line(format!("  * {line}")));
    }
    console.line(status.to_string());

    Ok(match room {
        Ok(room) => {
            console.line(format!("  space        {room}"));

            if check && !needs.is_empty() { ATTENTION } else { 0 }
        }
        Err(failure) => fail("routes:status", &failure, console),
    })
}

/// Publish a candidate by hand, also one that is held.
#[command("routes:publish")]
pub async fn publish_candidate(
    /// The generation that was held, as routes:sync and routes:status tell it.
    generation: i64,
    /// Where the decision can be looked up. For the operator, never shown to a visitor.
    #[arg(long)]
    reference: String,
    /// A reason it is held for, exactly as it is told. Give every one, once each.
    #[arg(long = "override", value_name = "REASON")]
    overridden: Vec<String>,
    console: &mut Console,
) -> laravel::Result<u8> {
    let verdict = publish::publish(
        generation,
        &overridden,
        &reference,
        &Gates::default(),
        laravel::now().timestamp(),
    )
    .await;
    let verdict = match verdict {
        Ok(verdict) => verdict,
        Err(failure) => return Ok(fail("routes:publish", &failure, console)),
    };

    let (outcome, status, reasons) = match verdict {
        Verdict::Published(sequence) => {
            console.line(format!("  sequence     {sequence}"));

            ("published", PUBLISHED, Vec::new())
        }
        Verdict::Unchanged => ("unchanged", UNCHANGED, Vec::new()),
        Verdict::Held { holds, named } => {
            let missing = holds.iter().filter(|hold| !named.contains(hold));
            let extra = named.iter().filter(|named| !holds.contains(named));
            let told = missing
                .map(|hold| format!("not overridden {hold}"))
                .chain(extra.map(|named| format!("not a reason {named}")));

            ("held", HELD, told.collect())
        }
        Verdict::Refused(refusals) => (
            "refused",
            FAILED,
            refusals.iter().map(|why| format!("refused for  {why}")).collect(),
        ),
        Verdict::Pinned { .. } => ("pinned", PINNED, Vec::new()),
        Verdict::Closed => ("closed", CLOSED, Vec::new()),
    };
    reasons.iter().for_each(|reason| console.line(format!("  {reason}")));
    if status == HELD || status == PINNED {
        tell(generation, console).await?;
    }
    console.line(format!("outcome: {outcome}"));

    Ok(status)
}

/// Says what an activation by hand came to.
fn activated(command: &str, sequence: Result<i64, Failure>, done: &str, console: &mut Console) -> u8 {
    match sequence {
        Ok(sequence) => {
            console.line(format!("{done}\n  sequence     {sequence}"));

            0
        }
        Err(failure) => fail(command, &failure, console),
    }
}

/// Show the previous good generation again, and hold it until routes:resume.
#[command("routes:rollback")]
pub async fn rollback(#[arg(long)] reference: String, console: &mut Console) -> laravel::Result<u8> {
    let sequence = publish::rollback(&reference).await;
    let rolled_back = sequence.is_ok();
    let code = activated("routes:rollback", sequence, "Rolled back, and pinned there.", console);
    // What a person said stops counting here, and nothing holds or asks about it afterwards.
    if rolled_back {
        for said in publish::set_aside().await? {
            console.line(status::aside(said));
        }
    }

    Ok(code)
}

/// Lift the pin of a rollback, so that the next sync may publish.
#[command("routes:resume")]
pub async fn resume(#[arg(long)] reference: String, console: &mut Console) -> laravel::Result<u8> {
    let sequence = publish::resume(&reference).await;
    let resumed = sequence.is_ok();
    let code = activated("routes:resume", sequence, "The pin is lifted.", console);
    // Told at the moment it can still be stopped: nothing has been shown yet.
    if resumed && let Some(next) = status::next_sync().await? {
        console.line(status::returns(&next, false));
    }

    Ok(code)
}

/// Take the whole catalogue out of public view at once. Nothing is deleted.
#[command("routes:close")]
pub async fn close(#[arg(long)] reference: String, console: &mut Console) -> laravel::Result<u8> {
    let sequence = publish::close(&reference).await;

    Ok(activated("routes:close", sequence, "The catalogue is closed.", console))
}

/// Show again what was shown when the catalogue was closed.
#[command("routes:reopen")]
pub async fn reopen(#[arg(long)] reference: String, console: &mut Console) -> laravel::Result<u8> {
    let sequence = publish::reopen(&reference).await;

    Ok(activated("routes:reopen", sequence, "The catalogue is open.", console))
}

/// Switch imports off, or on again. Off, nothing is fetched or staged, and what is published stays. It answers busy
/// while a run is under way.
#[command("routes:imports")]
pub async fn imports_switch(
    /// off: nothing is fetched or staged. on: the next sync fetches again.
    #[arg(value_parser = ["off", "on"])]
    state: String,
    #[arg(long)] reference: String,
    console: &mut Console,
) -> laravel::Result<u8> {
    let said = match state.as_str() {
        "off" => "Imports are off. Nothing is fetched or staged until routes:imports on.",
        _ => "Imports are on. The next sync looks at the source again.",
    };

    Ok(turned("routes:imports", Switch::Imports, &state, &reference, said, console).await)
}

/// Switch off new starts of Follow, or on again. It holds at once; whoever follows an outing already goes on.
#[command("routes:follow")]
pub async fn follow_switch(
    /// off: no outing can be started. on: those whose review holds can.
    #[arg(value_parser = ["off", "on"])]
    state: String,
    #[arg(long)] reference: String,
    console: &mut Console,
) -> laravel::Result<u8> {
    let said = match state.as_str() {
        "off" => "Follow is off: no outing can be started. Whoever follows one already goes on.",
        _ => "Follow is on: an outing whose review holds can be started.",
    };

    Ok(turned("routes:follow", Switch::Follow, &state, &reference, said, console).await)
}

/// Turns a switch and says what it now does.
async fn turned(command: &str, switch: Switch, state: &str, reference: &str, said: &str, console: &mut Console) -> u8 {
    match switches::turn(switch, state == "off", reference).await {
        Ok(()) => {
            console.line(said);

            0
        }
        Err(failure) => fail(command, &failure, console),
    }
}

/// Remove the generations that are no longer needed.
#[command("routes:prune")]
pub async fn prune_catalogue(console: &mut Console) -> laravel::Result<u8> {
    Ok(match prune::prune().await {
        Ok(pruned) => {
            console.line(pruned.to_string());

            0
        }
        Err(failure) => fail("routes:prune", &failure, console),
    })
}

/// List the identity questions about a generation's routes.
#[command("routes:questions")]
pub async fn list_questions(generation: i64, console: &mut Console) -> laravel::Result<u8> {
    let questions = match questions::questions(generation).await {
        Ok(questions) => questions,
        Err(failure) => return Ok(fail("routes:questions", &failure, console)),
    };
    console.line(format!(
        "questions\n  asked        {}\n  waiting      {}",
        questions.len(),
        questions
            .iter()
            .filter(|question| question.same_route.is_none())
            .count()
    ));
    questions.iter().for_each(|question| console.line(question.to_string()));

    Ok(0)
}

/// Answer an identity question. It counts for the next candidate, so sync again.
#[command("routes:answer")]
pub async fn answer_question(
    /// The number routes:questions gives it.
    question: i64,
    /// yes: it is the same route. no: it is not.
    #[arg(value_parser = ["yes", "no"])]
    answer: String,
    #[arg(long)] reference: String,
    console: &mut Console,
) -> laravel::Result<u8> {
    Ok(match questions::answer(question, answer == "yes", &reference).await {
        Ok(()) => {
            console.line(format!("Answered {answer}. The next candidate follows it."));

            0
        }
        Err(failure) => fail("routes:answer", &failure, console),
    })
}

/// Correct the identity of a published route. It changes no generation: the next candidate follows it.
#[command("routes:correct")]
pub async fn correct_identity(
    /// The route, by its public id in what is shown.
    route: Uuid,
    /// The published identity that it is.
    #[arg(long, conflicts_with = "own", required_unless_present = "own")]
    identity: Option<Uuid>,
    /// It is none of those it has had, but a route of its own.
    #[arg(long)]
    own: bool,
    #[arg(long)] reference: String,
    console: &mut Console,
) -> laravel::Result<u8> {
    let correction = match identity {
        Some(identity) if !own => Correction::Is(identity),
        _ => Correction::Own,
    };

    Ok(match questions::correct(route, correction, &reference).await {
        Ok(()) => {
            console.line("Corrected. The next candidate follows it.");

            0
        }
        Err(failure) => fail("routes:correct", &failure, console),
    })
}
