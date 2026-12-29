//! The operator's switches (`docs/route-catalogue.md`, "Switches"). Beside `routes:close`, which takes the whole
//! catalogue out of view ([`super::publish`]), there are two:
//!
//! * **imports**: off, and no publication is fetched or staged. What is published stays, and so do reviews,
//!   suspensions, rollback and closing. A turn waits for no run: it answers `busy` while one is under way, so that
//!   once it is made nothing is being imported.
//! * **follow**: off, and no outing can be started from now on. Somebody who follows already goes on, for the line is
//!   on their device. It is read with the publication ([`super::publish::active`]) and waits for nothing.
//!
//! Every turn is kept, with its reference. A switch that was never turned is on.

use laravel::db::{self, FromRow};
use laravel::time::Timestamp;

use super::lock::alone;
use super::publish::accountable;
use super::stage::failure;
use super::{Failure, Reason, SOURCE};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Switch {
    Imports,
    Follow,
}

impl Switch {
    /// As `route_switch_events.switch` keeps it.
    pub fn code(self) -> &'static str {
        match self {
            Self::Imports => "imports",
            Self::Follow => "follow",
        }
    }
}

/// A switch that is off, and since when and on whose word.
#[derive(Debug, Clone, FromRow)]
pub struct Off {
    pub reference: String,
    pub made_at: Timestamp,
}

/// The switch as it is now: `None` when it is on.
pub async fn off(switch: Switch) -> laravel::Result<Option<Off>> {
    #[derive(FromRow)]
    struct Last {
        is_off: bool,
        reference: String,
        made_at: Timestamp,
    }

    let code = switch.code();
    let last = db::query!(
        "SELECT is_off, reference, made_at FROM route_switch_events
          WHERE source = {SOURCE} AND switch = {code} ORDER BY id DESC LIMIT 1"
    )
    .select_as::<Last>()
    .await?
    .pop();

    Ok(last.filter(|last| last.is_off).map(|last| Off {
        reference: last.reference,
        made_at: last.made_at,
    }))
}

/// Turns a switch off or on. One that is so already is refused, so that the record keeps the word that made it so.
pub async fn turn(switch: Switch, is_off: bool, reference: &str) -> Result<(), Failure> {
    accountable(reference)?;

    match switch {
        // Not while a run is under way: it has looked at the switch already.
        Switch::Imports => alone(async |_| record(switch, is_off, reference).await).await,
        Switch::Follow => record(switch, is_off, reference).await,
    }
}

async fn record(switch: Switch, is_off: bool, reference: &str) -> Result<(), Failure> {
    db::transaction(async |_| {
        // Two turns at once would each see the switch as the other found it.
        let code = switch.code();
        db::query!("SELECT pg_advisory_xact_lock(hashtextextended({SOURCE} || ':switch:' || {code}, 0))")
            .statement()
            .await?;
        if off(switch).await?.is_some() == is_off {
            let reason = if is_off { Reason::AlreadyOff } else { Reason::AlreadyOn };

            return Err(Failure::from(reason).into());
        }
        db::query!(
            "INSERT INTO route_switch_events (source, switch, is_off, reference)
             VALUES ({SOURCE}, {code}, {is_off}, {reference})"
        )
        .insert()
        .await?;

        Ok(())
    })
    .await
    .map_err(failure)
}
