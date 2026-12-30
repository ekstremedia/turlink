//! The addresses that pages have moved away from, old and new in Bokmål. `routes::pages` makes a redirect of every row in
//! every language, and `tests/public_pages.rs` holds the redirects and our own links against the same rows.
//!
//! A row is never taken out: shared links, mails and exported GPX files keep the old address for good.

use crate::support::Locale;

/// A page's old address and its new one. A `{name}` stands for one segment, the same in both.
#[derive(Clone, Copy, Debug)]
pub struct Moved {
    /// Where the page was.
    pub from: &'static str,
    /// Where it is now.
    pub to: &'static str,
    /// The address names a person or their own things: the redirect is neither kept nor indexed (`keep_private`).
    pub private: bool,
}

const fn open(from: &'static str, to: &'static str) -> Moved {
    Moved {
        from,
        to,
        private: false,
    }
}

const fn private(from: &'static str, to: &'static str) -> Moved {
    Moved {
        from,
        to,
        private: true,
    }
}

/// Every address that has moved.
pub const MOVED: [Moved; 23] = [
    open("/map", "/kart"),
    open("/about", "/om"),
    open("/changelog", "/oppdateringer"),
    open("/privacy", "/personvern"),
    open("/terms", "/vilkar"),
    open("/tech-stack", "/teknologi"),
    open("/sources", "/kilder"),
    private("/routes/{id}/author", "/ruter/{id}/forfatter"),
    private("/login", "/logg-inn"),
    private("/register", "/opprett-konto"),
    private("/forgot-password", "/glemt-passord"),
    private("/reset-password/{token}", "/nytt-passord/{token}"),
    private("/profile", "/profil"),
    private("/profile/edit", "/profil/rediger"),
    private("/stats", "/statistikk"),
    private("/friends", "/venner"),
    private("/trips/{uuid}", "/turer/{uuid}"),
    // The panel's redirects tell nobody whether it is there: everyone is sent on, and the new address decides who gets in.
    // `create` is a fixed segment, so it wins over `{user}`, whatever the order of the rows.
    private("/admin/users", "/admin/brukere"),
    private("/admin/users/create", "/admin/brukere/ny"),
    private("/admin/users/{user}", "/admin/brukere/{user}"),
    private("/admin/actions", "/admin/logg"),
    private("/admin/reviews", "/admin/turforslag"),
    private("/admin/confirm", "/admin/bekreft"),
];

impl Moved {
    /// Where a request for `path`, the old address in `locale`, goes. What stands where the old address has a `{name}`, and
    /// the query, arrive exactly as they were written: decoding and encoding them again could change them.
    pub fn destination(&self, locale: Locale, path: &str, query: Option<&str>) -> String {
        let old = locale.path(self.from);
        let mut to = old
            .split('/')
            .zip(path.split('/'))
            .filter(|(name, _)| name.starts_with('{'))
            .fold(locale.path(self.to), |to, (name, value)| to.replace(name, value));
        if let Some(query) = query {
            to.push('?');
            to.push_str(query);
        }
        to
    }
}
