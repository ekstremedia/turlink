//! Simulated Mark's mover, DEV only: starting it moves him along a walk until it is stopped, with the page
//! closed too. Starting with no route resumes the saved walk; stopping it pauses the walk.

use laravel::prelude::*;
use laravel::validation::invalid;

use super::mark;
use crate::models::{Action, User};
use crate::support::Locale;
use crate::support::locale::text_key;
use crate::support::mark::{Lock, MarkDriver, Reason, StartPoint, Status, Tool, WalkState, Word};

/// A new walk: a route and one way of saying where on it to start. Nothing at all resumes.
#[laravel::input]
#[validate(authenticated)]
pub struct Start {
    #[validate(regex(r"\A[a-z]{1,32}\z").message("admin.mark.start_route"))]
    route: Option<String>,
    #[validate(between(0.0, 99.0).message("admin.mark.start_percent"))]
    at_percent: Option<f64>,
    #[validate(between(0.0, 600.0).message("admin.mark.start_minutes"))]
    minutes: Option<f64>,
}

/// Starts the driver and goes back to Mark's page in `locale`.
pub async fn store(
    locale: Locale,
    Authenticated(admin): Authenticated<User>,
    driver: Inject<MarkDriver>,
    Valid(form): Valid<Start>,
) -> laravel::Result<Redirect> {
    let walk = match (form.route, form.at_percent, form.minutes) {
        (None, None, None) => None,
        (Some(route), Some(percent), None) => Some((route, StartPoint::Percent(percent))),
        (Some(route), None, Some(minutes)) => Some((route, StartPoint::Minutes(minutes))),
        _ => invalid!(at_percent => "admin.mark.start_point"),
    };
    let walk = match walk {
        Some((route, point)) => match Word::try_from(route) {
            Ok(route) => Some((route, point)),
            Err(_) => invalid!(route => "admin.mark.start_route"),
        },
        None => None,
    };

    mark::press(locale, async move {
        let _turn = driver.turn().await;
        if driver.running().is_some() {
            return mark::done(text_key("admin.notice.mark_moving"));
        }
        let resuming = walk.is_none();
        let status = match Tool::Status.run::<Status>().await {
            Ok(status) => status,
            Err(failure) => return Ok(Err(failure)),
        };
        if let Some(notice) = refusal(&status, resuming) {
            return mark::done(notice);
        }

        match driver.start(walk).await {
            Ok(walk) if walk.status == WalkState::Walking => {
                let action = if resuming {
                    Action::MarkResume
                } else {
                    Action::MarkStart
                };
                mark::record(&admin, action).await?;
                mark::done(text_key("admin.notice.mark_moving"))
            }
            // The walk only finished, or cannot go on: the page shows which.
            Ok(_) => Ok(Ok(None)),
            Err(failure) => Ok(Err(failure)),
        }
    })
    .await
}

/// Why a driver is not to be started on what `status` says, as the notice that says so. The page offers no such
/// button, but a tab opened before still has it.
fn refusal(status: &Status, resuming: bool) -> Option<&'static str> {
    let locks = [status.locks.driver, status.locks.state];
    let unfinished = status.walk.as_ref().is_some_and(|walk| {
        matches!(
            walk.status,
            WalkState::Walking | WalkState::Paused | WalkState::Finishing
        )
    });

    if matches!(status.locks.driver, Lock::Running | Lock::Unproven) {
        Some(text_key("admin.notice.mark_terminal"))
    } else if locks.contains(&Lock::Stale) {
        // The driver would give up on it.
        Some(text_key("admin.notice.mark_stale_lock"))
    } else if resuming && !unfinished {
        // The driver starts a walk of its own when there is none to resume.
        Some(text_key("admin.notice.mark_no_walk"))
    } else if !resuming && unfinished {
        Some(text_key("admin.notice.mark_has_walk"))
    } else {
        None
    }
}

/// Pauses Mark by stopping the driver. It is a pause only when the driver's last report says so: it may have failed
/// to pause and left the walk walking, or been killed, or the walk may just have ended.
pub async fn destroy(
    locale: Locale,
    Authenticated(admin): Authenticated<User>,
    driver: Inject<MarkDriver>,
) -> laravel::Result<Redirect> {
    mark::press(locale, async move {
        let _turn = driver.turn().await;
        let Some(said) = driver.halt().await else {
            return mark::done(text_key("admin.notice.mark_not_moving"));
        };
        match said.walk.map(|walk| walk.status) {
            Some(WalkState::Paused) => {
                mark::record(&admin, Action::MarkPause).await?;
                mark::done(text_key("admin.notice.mark_paused"))
            }
            // Ended as the press came: the page shows how.
            Some(WalkState::Finished | WalkState::Conflict) => Ok(Ok(None)),
            _ => Ok(Err(said.failure.unwrap_or_else(|| Reason::Crashed.into()))),
        }
    })
    .await
}
