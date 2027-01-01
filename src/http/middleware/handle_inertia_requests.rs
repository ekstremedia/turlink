use laravel::inertia::{self, Props, props};
use laravel::prelude::*;
use serde_json::json;

use crate::models::User;
use crate::support::Locale;
use crate::support::locale::LanguageLink;

/// Inertia's shared props and error page. It runs in the `web` group (`src/app.rs`) and by
/// hand on the public pages and the fallback (`routes::pages`).
pub struct HandleInertiaRequests {
    audience: Audience,
}

/// Which request the middleware answers, which decides what it shares.
#[derive(Clone, Copy, PartialEq)]
enum Audience {
    Account,
    PublicPage,
    UnknownAddress,
}

impl HandleInertiaRequests {
    /// The `web` group's middleware, for the pages that know who is visiting: every page it
    /// renders gets the language of its address, the account that is logged in (or `null`) and
    /// the error texts and the header's texts in that language. The last are for the Inertia error
    /// page, which has no handler to send them: another account's trip is refused in the visitor's
    /// language, under the site header. A page's own `messages` replace them, so they cost a page
    /// that renders nothing.
    pub fn web() -> Self {
        Self {
            audience: Audience::Account,
        }
    }

    /// The middleware of a public page, which is the same for everyone: it sends its own texts
    /// in its own language, asks for no session (so no cookie is set and the page stays
    /// cacheable). Only an error needs the fallback messages and language links.
    pub fn public_page() -> Self {
        Self {
            audience: Audience::PublicPage,
        }
    }

    /// The middleware of the fallback, an address no route matches: the error page in the language of
    /// the address, with its texts and the header's (`/en/nope` answers in English), and nothing of an
    /// account. It asks for no session and no database, so no cookie is set, a probe costs almost
    /// nothing and the page is still a 404 while the database is down.
    pub fn unknown_address() -> Self {
        Self {
            audience: Audience::UnknownAddress,
        }
    }
}

/// The language switcher of an error page at `path`, an address in `locale` that may be anything.
pub(crate) fn languages_of(path: &str, locale: Locale) -> Vec<LanguageLink> {
    // Do not copy a query string or turn an unknown path into a link to another host.
    let local = path.strip_prefix(&locale.path("/")).unwrap_or(path);

    Locale::switcher(&format!("/{}", local.trim_start_matches(['/', '\\'])))
}

impl inertia::Middleware for HandleInertiaRequests {
    async fn share(&self, request: &Request) -> laravel::Result<Props> {
        let locale = Locale::of_path(request.path());
        // Page handlers supply their own texts and links. Only the error page needs these defaults.
        let messages =
            inertia::lazy(async move || locale.messages(&["error.", "nav.", "common.language", "common.skip"]));
        let path = request.path().to_owned();
        let languages = inertia::lazy(async move || languages_of(&path, locale));
        // No `auth` at all, not a `null` one, which the header would read as "logged out".
        if self.audience != Audience::Account {
            return Ok(props! { locale => locale.code(), messages => messages, languages => languages });
        }

        let user: Option<User> = request.user().await?;

        Ok(props! {
            locale => locale.code(),
            messages => messages,
            languages => languages,
            // Only what the person typed themselves (`User::profile`): no id, nothing of the password.
            auth => json!({ "user": user.as_ref().map(User::profile) }),
        })
    }

    /// The account pages hold a name and an email address. Encrypted, the browser's history
    /// cannot show them again after a logout (`sessions::destroy` throws the key away).
    fn configure(&self, config: inertia::Config) -> inertia::Config {
        config.encrypt_history(self.audience == Audience::Account)
    }

    fn error_page(&self) -> Option<&str> {
        Some("Error")
    }
}
