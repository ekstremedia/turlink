//! Simulated Mark's friend requests, DEV only. His tools send and answer them (`bin/agent/mark-peer.mjs`); a
//! press is announced and logged only for the end state the tool confirms.

use laravel::prelude::*;

use super::mark::{self, Pressed};
use crate::models::{Action, Friendship, User};
use crate::support::Locale;
use crate::support::locale::text_key;
use crate::support::mark::{Befriended, FriendStep, MarkDriver, Outcome, Peer, Tool};

/// A request to the account picked from the search. `share_live` offers Mark's walk to that account with it.
#[laravel::input]
#[validate(authenticated)]
pub struct Send {
    #[validate(required.message("admin.mark.choose_account"))]
    user_id: Option<i64>,
    share_live: Option<bool>,
}

/// Sends the request and goes back to Mark's page in `locale`.
pub async fn store(
    locale: Locale,
    Authenticated(admin): Authenticated<User>,
    driver: Inject<MarkDriver>,
    Valid(form): Valid<Send>,
) -> laravel::Result<Redirect> {
    mark::press(locale, async move {
        let _turn = driver.turn().await;
        let account = match form.user_id {
            Some(id) if id > 0 => User::find(id as u64).await?,
            _ => None,
        };
        let Some(peer) = account
            .filter(|user| user.username != mark::MARK)
            .and_then(|user| user.username.parse::<Peer>().ok())
        else {
            return mark::done(text_key("admin.notice.mark_no_account"));
        };
        // Offering the walk is its own choice: with no walk to offer, nothing is sent at all.
        let tool = if form.share_live == Some(true) {
            match mark::trip(&driver).await {
                Ok(Some(trip)) => Tool::RequestLive(trip, peer, admin.id),
                Ok(None) => return mark::done(text_key("admin.notice.mark_no_walk")),
                Err(failure) => return Ok(Err(failure)),
            }
        } else {
            Tool::Friend(FriendStep::Request, peer)
        };

        confirm(&admin, tool).await
    })
    .await
}

/// Accepts a request made to Mark.
pub async fn update(
    locale: Locale,
    Authenticated(admin): Authenticated<User>,
    driver: Inject<MarkDriver>,
    Params(id): Params<i64>,
) -> laravel::Result<Redirect> {
    mark::press(locale, async move {
        let _turn = driver.turn().await;
        match pending(id).await? {
            Some((peer, Direction::Incoming)) => confirm(&admin, Tool::Friend(FriendStep::Accept, peer)).await,
            _ => mark::done(text_key("admin.notice.mark_friend_gone")),
        }
    })
    .await
}

/// Declines a request made to Mark, or takes back one of his own.
pub async fn destroy(
    locale: Locale,
    Authenticated(admin): Authenticated<User>,
    driver: Inject<MarkDriver>,
    Params(id): Params<i64>,
) -> laravel::Result<Redirect> {
    mark::press(locale, async move {
        let _turn = driver.turn().await;
        let Some((peer, direction)) = pending(id).await? else {
            return mark::done(text_key("admin.notice.mark_friend_gone"));
        };
        let step = match direction {
            Direction::Incoming => FriendStep::Decline,
            Direction::Outgoing => FriendStep::Cancel,
        };

        confirm(&admin, Tool::Friend(step, peer)).await
    })
    .await
}

enum Direction {
    Incoming,
    Outgoing,
}

/// The other end and the direction of Mark's request `id`, while it waits for an answer.
async fn pending(id: i64) -> laravel::Result<Option<(Peer, Direction)>> {
    let Some(mark) = mark::account().await? else {
        return Ok(None);
    };
    let Some(friendship) = Friendship::find_for(mark.id, id).await? else {
        return Ok(None);
    };
    let direction = if u64::try_from(friendship.requester_id) == Ok(mark.id) {
        Direction::Outgoing
    } else {
        Direction::Incoming
    };

    Ok(friendship
        .other_username
        .parse::<Peer>()
        .ok()
        .filter(|_| friendship.state == "pending")
        .map(|peer| (peer, direction)))
}

/// Runs the tool and says, and logs, what it confirmed. A reply that was lost is a failure with the tool's own
/// next step, and nothing here sends it again.
async fn confirm(admin: &User, tool: Tool) -> Pressed {
    let live = matches!(tool, Tool::RequestLive(..));
    let outcome = tool.run::<Befriended>().await;
    // A live offer is logged from what the tool hands out, however the run ended: its reply may have been lost.
    if live {
        mark::log_owed().await?;
    }
    let outcome = match outcome {
        Ok(Befriended { outcome }) => outcome,
        Err(failure) => return Ok(Err(failure)),
    };
    let (action, notice) = match outcome {
        Outcome::Requested if live => (None, text_key("admin.notice.mark_requested_live")),
        Outcome::Requested => (Some(Action::MarkRequest), text_key("admin.notice.mark_requested")),
        Outcome::Unchanged => (None, text_key("admin.notice.mark_request_unchanged")),
        Outcome::Accepted => (Some(Action::MarkAccept), text_key("admin.notice.mark_accepted")),
        Outcome::Declined => (Some(Action::MarkDecline), text_key("admin.notice.mark_declined")),
        Outcome::Cancelled => (Some(Action::MarkCancel), text_key("admin.notice.mark_cancelled")),
        Outcome::Withdrawn => (None, text_key("admin.notice.mark_offer_withdrawn")),
    };
    if let Some(action) = action {
        mark::record(admin, action).await?;
    }

    mark::done(notice)
}
