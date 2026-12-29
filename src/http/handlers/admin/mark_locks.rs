//! Clearing the lock a killed Mark driver or command left behind, DEV only. The tool removes a lock only when
//! its process is proven gone (`bin/agent/mark-lock.mjs`).

use laravel::prelude::*;

use super::mark;
use crate::models::{Action, User};
use crate::support::Locale;
use crate::support::locale::text_key;
use crate::support::mark::{MarkDriver, Tool, Unlocked};

/// Clears stale locks and goes back to Mark's page in `locale`.
pub async fn destroy(
    locale: Locale,
    Authenticated(admin): Authenticated<User>,
    driver: Inject<MarkDriver>,
) -> laravel::Result<Redirect> {
    mark::press(locale, async move {
        let _turn = driver.turn().await;
        match Tool::Unlock.run::<Unlocked>().await {
            Ok(Unlocked { cleared: 0 }) => mark::done(text_key("admin.notice.mark_no_lock")),
            Ok(_) => {
                driver.forget_failure();
                mark::record(&admin, Action::MarkUnlock).await?;
                mark::done(text_key("admin.notice.mark_unlocked"))
            }
            Err(failure) => Ok(Err(failure)),
        }
    })
    .await
}
