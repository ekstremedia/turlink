//! Ending simulated Mark's walk, DEV only: the driver stops and the trip is finished where he is.

use laravel::prelude::*;

use super::mark;
use crate::models::User;
use crate::support::Locale;
use crate::support::locale::text_key;
use crate::support::mark::{Ended, MarkDriver, Tool, WalkState};

/// Finishes the trip and goes back to Mark's page in `locale`.
pub async fn destroy(
    locale: Locale,
    Authenticated(admin): Authenticated<User>,
    driver: Inject<MarkDriver>,
) -> laravel::Result<Redirect> {
    mark::press(locale, async move {
        let _turn = driver.turn().await;
        driver.halt().await;
        let outcome = Tool::Finish(admin.id).run::<Ended>().await;
        // The end is logged from what the tool hands out, however the run ended.
        mark::log_owed().await?;
        match outcome {
            Ok(Ended { walk, ended }) if walk.status == WalkState::Finished => {
                driver.forget_failure();
                // A tab that was opened before the walk ended still has the button.
                let notice = if ended {
                    text_key("admin.notice.mark_ended")
                } else {
                    text_key("admin.notice.mark_already_ended")
                };
                mark::done(notice)
            }
            // The page shows what stands in the way.
            Ok(_) => Ok(Ok(None)),
            Err(failure) => Ok(Err(failure)),
        }
    })
    .await
}
