//! Preparing simulated Mark's account and his three finished walks (`make mark`), DEV only. Safe to repeat.

use laravel::prelude::*;

use super::mark;
use crate::models::{Action, User};
use crate::support::Locale;
use crate::support::locale::text_key;
use crate::support::mark::{MarkDriver, SetUp, Tool};

/// Sets Mark up and goes back to his page in `locale`.
pub async fn store(
    locale: Locale,
    Authenticated(admin): Authenticated<User>,
    driver: Inject<MarkDriver>,
) -> laravel::Result<Redirect> {
    mark::press(locale, async move {
        let _turn = driver.turn().await;
        // Setup may hold Mark's state for longer than a driver waits for it. The button is gone while he moves,
        // but a tab opened before still has it. The tool itself looks for a terminal's driver.
        if driver.running().is_some() {
            return mark::done(text_key("admin.notice.mark_setup_moving"));
        }
        match Tool::Setup.run::<SetUp>().await {
            Ok(SetUp { moving: true }) => return mark::done(text_key("admin.notice.mark_terminal")),
            Ok(_) => {}
            Err(failure) => return Ok(Err(failure)),
        }
        driver.forget_failure();
        mark::record(&admin, Action::MarkSetup).await?;

        mark::done(text_key("admin.notice.mark_setup"))
    })
    .await
}
