//! The browser a request comes from, and what keeps it signed in.
//!
//! Each signed-in browser has one row (`BrowserSignIn`). Its session holds the row's number, and its cookie
//! [`COOKIE`] the account's number and a token whose hash the row keeps. [`keep_signed_in`], in the `web` group
//! before anything reads the user, ends a session whose row is gone, and starts a new one for a browser that
//! comes back with its cookie. That is what lets one browser be ended and the others stay.
//!
//! The framework's remember cookie, one token for the whole account, is never set, and `http::guards` gives the
//! guard no remember token, so a cookie issued before this signs nobody in. Coming back on [`COOKIE`] proves no
//! password and no passkey: it records no recent sign-in (`recent_sign_in`).

use laravel::auth::{Auth, UserProvider};
use laravel::axum::Extension;
use laravel::cookie::Cookie;
use laravel::http::{Next, Request, Response, header, middleware};
use laravel::prelude::*;
use serde::{Deserialize, Serialize};

use crate::http::guards::Accounts;
use crate::models::{BrowserSignIn, Standing, User};
use crate::support::browser_names::BrowserName;

/// The cookie that keeps a browser signed in for 400 days: encrypted, and out of a script's reach.
pub const COOKIE: &str = "turlink_browser";

/// The session key of the sign-in's row.
pub const ROW: &str = "browser_sign_in";

/// Where the framework's session guard keeps the signed-in account's number. It exports no name for it; if an
/// upgrade moves it, the tests of an ended browser go red (`tests/sign_ins.rs`). Read from the session
/// and not from `Auth`, so that a request whose user came from elsewhere (a test's `acting_as`) is left alone.
const SESSION_USER: &str = "_auth.web.id";

/// What [`COOKIE`] holds.
#[derive(Clone, Serialize, Deserialize)]
pub struct Held {
    /// The account's number.
    pub id: u64,
    /// The browser's own secret, whose SHA-256 its row keeps.
    pub token: String,
}

impl Held {
    /// What the request's cookie says, if it has one that the app wrote.
    pub fn of(request: &Request) -> Option<Self> {
        serde_json::from_str(&request.cookie(COOKIE)?).ok()
    }

    fn cookie(&self) -> laravel::Result<Cookie> {
        Ok(Cookie::new(COOKIE, serde_json::to_string(self)?).forever())
    }
}

/// The browser of a request: what it is called, and what its cookie holds. A handler that signs it in or out
/// takes it as `Extension<Browser>` and puts the cookie, or its removal, on the response.
#[derive(Clone)]
pub struct Browser {
    name: BrowserName,
    held: Option<Held>,
}

/// The extractor of [`Browser`], on every route of the `web` group.
pub type ThisBrowser = Extension<Browser>;

/// What the response has to say to the cookie after [`Browser::restore`].
enum Restored {
    Unchanged,
    /// The browser came back: its cookie lasts another 400 days.
    Renew(Cookie),
    /// The cookie names no sign-in: it goes.
    Remove,
}

impl Browser {
    fn of(request: &Request) -> Self {
        let user_agent = request
            .headers()
            .get(header::USER_AGENT)
            .and_then(|value| value.to_str().ok());

        Self {
            name: BrowserName::of(user_agent),
            held: Held::of(request),
        }
    }

    /// The row of the sign-in that this session was started with.
    pub fn row(session: &Session) -> Option<u64> {
        session.get::<u64>(ROW)
    }

    /// Signs this browser in to `user`'s account, with a new row and a new session, and answers the cookie to set.
    /// What the browser was signed in to before ends, on this account or another. Refused, with nothing changed,
    /// when the account has been banned or given another password since `user` was read.
    pub async fn sign_in(
        &self,
        auth: &Auth<User>,
        session: &Session,
        user: &User,
    ) -> laravel::Result<Result<Cookie, Standing>> {
        let replaces = (Self::row(session), self.token());
        let started = match BrowserSignIn::start(user, self.name, replaces).await? {
            Ok(started) => started,
            Err(standing) => return Ok(Err(standing)),
        };
        auth.login(user).await?;
        session.put(ROW, started.row);

        let held = Held {
            id: user.id,
            token: started.token,
        };
        Ok(Ok(held.cookie()?))
    }

    /// Ends this browser's sign-in and no other. The response takes the cookie away.
    pub async fn sign_out(&self, auth: &Auth<User>, session: &Session) -> laravel::Result<()> {
        BrowserSignIn::forget(Self::row(session), self.token()).await?;
        auth.logout().await
    }

    fn token(&self) -> Option<&str> {
        self.held.as_ref().map(|held| held.token.as_str())
    }

    /// Makes the session agree with the rows: one read by primary key for a signed-in session, none for a guest
    /// without the cookie.
    async fn restore(&self, auth: &Auth<User>, session: &Session) -> laravel::Result<Restored> {
        if let Some(user_id) = session.get::<u64>(SESSION_USER) {
            if let Some(row) = Self::row(session)
                && let Some(mut sign_in) = BrowserSignIn::find_live(user_id, row).await?
            {
                sign_in.touch().await?;
                return Ok(Restored::Unchanged);
            }
            // Ended: nothing of the session is left for this request to act with.
            session.invalidate()?;
        }

        let Some(held) = &self.held else {
            return Ok(Restored::Unchanged);
        };
        // No lock: nothing is written that an end of the sign-ins would have to remove. The session started here
        // names the row, and every later request asks for that row again.
        if let Some(mut sign_in) = BrowserSignIn::with_token(held.id, &held.token).await?
            && let Some(user) = Accounts.find(&held.id).await?
        {
            auth.login(&user).await?;
            session.put(ROW, sign_in.id);
            sign_in.touch().await?;
            return Ok(Restored::Renew(held.cookie()?));
        }

        Ok(Restored::Remove)
    }
}

/// Keeps a browser signed in while its row lives, and no longer. In the `web` group, after the session and the
/// forgery check and before anything reads the user.
#[middleware]
pub async fn keep_signed_in(
    auth: Auth<User>,
    session: Session,
    mut request: Request,
    next: Next,
) -> laravel::Result<Response> {
    let browser = Browser::of(&request);
    let restored = browser.restore(&auth, &session).await?;
    request.extensions_mut().insert(browser);

    let response = next.run(request).await;
    // A handler that signed the browser in or out has said what happens to the cookie.
    let said = response.headers().get_all(header::SET_COOKIE).iter().any(|cookie| {
        cookie
            .to_str()
            .is_ok_and(|cookie| cookie.split('=').next() == Some(COOKIE))
    });

    Ok(match restored {
        Restored::Renew(cookie) if !said => response.with_cookie(cookie),
        Restored::Remove if !said => response.without_cookie(COOKIE),
        _ => response,
    })
}
