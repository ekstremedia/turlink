//! The four languages of the site, where each one lives in the URL, and their texts.
//!
//! Every text of the product is a key in `lang/<code>.json` (a flat `"area.name": "text"`
//! object, the same keys in every language). Bokmål is the source of truth: a text missing from
//! another language falls back to it, and `tests/locales.rs` fails the build before that can
//! reach a visitor.
//!
//! The files are embedded in the binary (no file to deploy or read per request) and the
//! browser gets its texts from the server too, as a page prop holding only the keys of the
//! page being shown. That costs the document a few hundred bytes and no extra request;
//! bundling the files into the JavaScript would add a request after the page has loaded, or
//! ship all four languages to everybody. The language comes from the URL and nothing else:
//! no redirect looks at the browser's language. Account mail uses the last localized
//! sign-in to choose the language of a recipient's email.

use std::collections::BTreeMap;
use std::sync::LazyLock;

use laravel::head::Head;
use serde::Serialize;

/// The real address of the site. Canonical and hreflang links must name it even when the page
/// is reached through another host (the Docker copy, a staging server).
pub const SITE_URL: &str = "https://turlink.no";

/// The real address of the public REST API and its developer documentation.
pub const API_SITE_URL: &str = "https://api.turlink.no";

/// A language of the site. Bokmål is the default and lives at the root; the others sit under
/// their code (`/nn`, `/en`, `/es`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Locale {
    /// Norwegian Bokmål: the default, at the root, and the fallback for every missing text.
    Nb,
    /// Norwegian Nynorsk, under `/nn`.
    Nn,
    /// English, under `/en`.
    En,
    /// Spanish, under `/es`.
    Es,
}

/// One entry of the language switcher: where the current page is in that language.
#[derive(Serialize)]
pub struct LanguageLink {
    /// The language code, also the link's `hreflang` and `lang`.
    pub code: &'static str,
    /// The language's own name (`Locale::name`).
    pub name: &'static str,
    /// Where the current page is in that language, as a path.
    pub href: String,
}

/// Texts by key. Bokmål is the source of truth for the set of keys.
type Messages = BTreeMap<String, String>;

/// The texts of each language, Bokmål's filling any gap, in `Locale::ALL` order.
static MESSAGES: LazyLock<[Messages; 4]> = LazyLock::new(|| {
    let bokmal = parse(include_str!("../../lang/nb.json"), Locale::Nb);

    [
        bokmal.clone(),
        with_fallback(&bokmal, parse(include_str!("../../lang/nn.json"), Locale::Nn)),
        with_fallback(&bokmal, parse(include_str!("../../lang/en.json"), Locale::En)),
        with_fallback(&bokmal, parse(include_str!("../../lang/es.json"), Locale::Es)),
    ]
});

impl Locale {
    /// All languages, in the order the switcher lists them.
    pub const ALL: [Locale; 4] = [Locale::Nb, Locale::Nn, Locale::En, Locale::Es];

    /// The language code: `lang` attribute, hreflang, URL prefix and file name.
    pub fn code(self) -> &'static str {
        match self {
            Locale::Nb => "nb",
            Locale::Nn => "nn",
            Locale::En => "en",
            Locale::Es => "es",
        }
    }

    /// The language with this code (`nb`, `nn`, `en` or `es`, as `Locale::code` writes them), if there is one.
    pub fn from_code(code: &str) -> Option<Locale> {
        Self::ALL.into_iter().find(|locale| locale.code() == code)
    }

    /// The language's own name, as it reads in the switcher. Never translated: a visitor
    /// who cannot read the current language must still find theirs.
    pub fn name(self) -> &'static str {
        match self {
            Locale::Nb => "Norsk bokmål",
            Locale::Nn => "Nynorsk",
            Locale::En => "English",
            Locale::Es => "Español",
        }
    }

    /// The locale as Open Graph writes it.
    pub fn og_locale(self) -> &'static str {
        match self {
            Locale::Nb => "nb_NO",
            Locale::Nn => "nn_NO",
            Locale::En => "en_GB",
            Locale::Es => "es_ES",
        }
    }

    /// The address of `page` (`/` or an absolute path such as `/rediger-kart`) in this language.
    pub fn path(self, page: &str) -> String {
        debug_assert!(page.starts_with('/'), "a page address starts with `/`");

        match (self, page) {
            (Locale::Nb, _) => page.to_owned(),
            (_, "/") => format!("/{}", self.code()),
            _ => format!("/{}{page}", self.code()),
        }
    }

    /// The language of an address: `/en/logg-inn` is English, and `/logg-inn`, `/` and every address
    /// that starts with no language are Bokmål. The other way of [`Locale::path`], for code that
    /// has only the request: the middleware of a route that was not found has no route to ask.
    pub fn of_path(path: &str) -> Locale {
        let first = path.trim_start_matches('/').split('/').next().unwrap_or_default();

        Self::ALL
            .into_iter()
            .find(|locale| *locale != Locale::Nb && locale.code() == first)
            .unwrap_or(Locale::Nb)
    }

    /// The absolute address of `page` in this language, for canonical and hreflang links.
    pub fn url(self, page: &str) -> String {
        format!("{SITE_URL}{}", self.path(page))
    }

    /// The absolute address of `page` on the public API host in this language, for canonical and hreflang links.
    pub fn api_url(self, page: &str) -> String {
        format!("{API_SITE_URL}{}", self.path(page))
    }

    /// The language switcher for `page`: every language, each linking to the same page.
    pub fn switcher(page: &str) -> Vec<LanguageLink> {
        Self::ALL
            .into_iter()
            .map(|locale| LanguageLink {
                code: locale.code(),
                name: locale.name(),
                href: locale.path(page),
            })
            .collect()
    }

    /// The head tags every page shares: description, canonical address, and one hreflang
    /// alternate per language plus an `x-default`, which points at Bokmål because that is the
    /// language of the root address and of most visitors. The caller adds the title.
    pub fn head(self, page: &str, description: &str) -> Head {
        let head = Head::new().description(description).canonical_url(self.url(page));

        Self::ALL
            .into_iter()
            .fold(head, |head, other| head.alternate(other.code(), other.url(page)))
            .alternate("x-default", Self::Nb.url(page))
    }

    /// The same head tags as [`Locale::head`], rooted at [`API_SITE_URL`] for the developer pages on `api.turlink.no`.
    pub fn api_head(self, page: &str, description: &str) -> Head {
        let head = Head::new().description(description).canonical_url(self.api_url(page));

        Self::ALL
            .into_iter()
            .fold(head, |head, other| head.alternate(other.code(), other.api_url(page)))
            .alternate("x-default", Self::Nb.api_url(page))
    }

    /// The text for `key`. An unknown key comes back as itself, so a typo shows on the page
    /// and in tests instead of rendering as nothing.
    pub fn t(self, key: &str) -> &str {
        self.catalog().get(key).map_or(key, String::as_str)
    }

    /// The texts whose key starts with one of `prefixes` (`"gpx."`, say): what a page needs
    /// in the browser, and no more.
    pub fn messages(self, prefixes: &[&str]) -> BTreeMap<&'static str, &'static str> {
        self.catalog()
            .iter()
            .filter(|(key, _)| prefixes.iter().any(|prefix| key.starts_with(prefix)))
            .map(|(key, text)| (key.as_str(), text.as_str()))
            .collect()
    }

    fn catalog(self) -> &'static Messages {
        &MESSAGES[Self::ALL
            .iter()
            .position(|locale| *locale == self)
            .expect("every locale is in ALL")]
    }
}

/// Marks `key` as a text key the server sends as it is and the client translates (`account.error.*`),
/// not a text the server looks up: it returns the key unchanged. `tests/i18n_keys.test.mjs` reads the call
/// to know the key is in use, so a key the server only names is still checked against `lang/*.json`.
pub const fn text_key(key: &'static str) -> &'static str {
    key
}

/// `own` with every missing or blank text taken from `base`.
pub fn with_fallback(base: &Messages, own: Messages) -> Messages {
    let mut merged = base.clone();
    merged.extend(own.into_iter().filter(|(_, text)| !text.trim().is_empty()));
    merged
}

fn parse(json: &str, locale: Locale) -> Messages {
    serde_json::from_str(json).unwrap_or_else(|error| panic!("lang/{}.json is not valid: {error}", locale.code()))
}
