//! Stopping the live sharing of simulated Mark's walk, DEV only. The walk and the friendship go on.

use laravel::prelude::*;

use super::mark;
use crate::models::User;
use crate::support::Locale;
use crate::support::locale::text_key;
use crate::support::mark::{MarkDriver, Sharing, Tool};

/// Withdraws the offer and live access of the walk and goes back to Mark's page in `locale`.
pub async fn destroy(
    locale: Locale,
    Authenticated(admin): Authenticated<User>,
    driver: Inject<MarkDriver>,
) -> laravel::Result<Redirect> {
    mark::press(locale, async move {
        let _turn = driver.turn().await;
        let trip = match mark::trip(&driver).await {
            Ok(Some(trip)) => trip,
            Ok(None) => return mark::done(text_key("admin.notice.mark_no_walk")),
            Err(failure) => return Ok(Err(failure)),
        };
        let outcome = Tool::StopSharing(trip, admin.id).run::<Sharing>().await;
        // The stop is logged from what the tool hands out, however the run ended.
        mark::log_owed().await?;
        let stopped = match outcome {
            Ok(sharing) => sharing.stopped,
            Err(failure) => return Ok(Err(failure)),
        };
        driver.forget_failure();
        if !stopped {
            return mark::done(text_key("admin.notice.mark_not_shared"));
        }

        mark::done(text_key("admin.notice.mark_stopped_sharing"))
    })
    .await
}
