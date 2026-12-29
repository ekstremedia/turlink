//! Best-effort notices after a successful account change. Never put a mailbox or a secret in a log.

use laravel::mail;
use laravel::rate_limit::{self, Limit};

use crate::http::middleware::reset_by_email_offered;
pub(crate) use crate::mail::Change;
use crate::mail::SecurityMail;
use crate::models::User;
use crate::support::Locale;

/// A successful sign-in or change can alert the verified owner without sharing the account's name.
pub(crate) async fn notify(user: &User, locale: Locale, change: Change) {
    if user.email_verified_at.is_some() && !user.is_banned() {
        notify_address(user.id, &user.email, locale, change).await;
    }
}

/// For changes that lock the account, use the verified address from that lock before replacing it.
pub(crate) async fn notify_address(owner: u64, email: &str, locale: Locale, change: Change) {
    if !reset_by_email_offered() {
        return;
    }
    // Repeated sign-ins must not consume the allowance for password or email changes.
    let key = format!("security-mail:{owner}:{change:?}");
    match rate_limit::attempt(&key, Limit::per_hour(3)).await {
        Ok(Ok(_)) => {}
        Ok(Err(_)) => return,
        Err(_) => {
            tracing::warn!("Could not check the security mail limit");
            return;
        }
    }
    // The account change already committed. A transport error can include the recipient.
    if mail::to(email).queue(SecurityMail { locale, change }).await.is_err() {
        tracing::warn!("Could not queue a security notice");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn log_only() -> laravel::Application {
        crate::configure()
            .for_testing(env!("CARGO_MANIFEST_DIR"))
            .with_envs([
                ("APP_ENV", "production"),
                ("CACHE_STORE", "memory"),
                ("MAIL_MAILER", "log"),
                ("SESSION_DRIVER", "memory"),
            ])
            .create()
    }

    #[laravel::test(app = log_only)]
    async fn production_never_queues_a_notice_to_the_log() {
        let mail = mail::fake();
        notify_address(1, "walker@example.com", Locale::Nb, Change::EmailChanged).await;
        assert!(mail.queued::<SecurityMail>().is_empty());
    }
}
