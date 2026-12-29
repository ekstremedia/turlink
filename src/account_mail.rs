//! Transactional emails for public registration and incoming friend requests.
//! The queue holds identifiers only. Each attempt checks the current accounts and request.

use laravel::db;
use laravel::mail;
use laravel::queue::{Queueable, job};

use crate::config::friend_mail::FriendMail;
use crate::mail::AccountNotice;
use crate::support::Locale;

/// A welcome for a newly registered account, or a request identified by its original friendship row.
#[derive(Clone, Queueable)]
pub struct SendAccountNotice {
    recipient: i64,
    request: Option<i64>,
}

impl SendAccountNotice {
    /// Only public sign-ups receive a welcome. An administrator can also create accounts.
    pub(crate) async fn welcome(recipient: u64) -> laravel::Result<()> {
        Self {
            recipient: recipient as i64,
            request: None,
        }
        .schedule()
        .await
    }

    /// Call once, when inserting a pending row. Asking back accepts the existing row.
    pub(crate) async fn request(recipient: i64, id: i64) -> laravel::Result<()> {
        Self {
            recipient,
            request: Some(id),
        }
        .schedule()
        .await
    }

    fn enabled(&self) -> bool {
        let config = laravel::config();
        !config.mail.default.eq_ignore_ascii_case("log")
            && (self.request.is_none() || !config.section::<FriendMail>().demo_requested)
    }

    async fn schedule(self) -> laravel::Result<()> {
        if !self.enabled() {
            return Ok(());
        }
        // A queue outage must not tell the caller that an already committed sign-up or request failed.
        db::after_commit(async move || {
            if let Err(error) = self.dispatch().await {
                laravel::report(error);
            }
            Ok(())
        })
        .await
    }
}

#[job(tries = 4, backoff = [10.seconds(), 60.seconds(), 300.seconds()])]
impl SendAccountNotice {
    /// Resolve the destination only now. A replacement request gets its own id and its own job.
    pub async fn handle(self) -> laravel::Result<()> {
        if !self.enabled() {
            return Ok(());
        }
        let Self { recipient, request } = self;
        let Some((email, language)) = db::query!(
            "SELECT u.email, u.friend_mail_locale FROM users u
             WHERE u.id = {recipient} AND u.banned_at IS NULL
               AND ({request}::bigint IS NULL OR (u.accept_friend_requests AND EXISTS (
                   SELECT 1 FROM friendships f JOIN users sender ON sender.id = f.requester_id
                   WHERE f.id = {request} AND f.addressee_id = u.id AND f.state = 'pending'
                     AND sender.banned_at IS NULL
                     AND NOT EXISTS (SELECT 1 FROM blocks b
                         WHERE (b.blocker_id = u.id AND b.blocked_id = sender.id)
                            OR (b.blocker_id = sender.id AND b.blocked_id = u.id))
               )))"
        )
        .select_one_as::<(String, Option<String>)>()
        .await?
        else {
            return Ok(());
        };
        let locale = language.as_deref().and_then(Locale::from_code).unwrap_or(Locale::Nb);
        let notice = match request {
            Some(_) => AccountNotice::FriendRequest(locale),
            None => AccountNotice::Welcome(locale),
        };
        mail::to(email).send(notice).await?;
        Ok(())
    }
}
