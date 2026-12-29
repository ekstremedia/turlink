//! What a signed-in browser is called in the list of sign-ins: its kind and its system, read from the
//! `User-Agent` when it signs in. Only these two words are kept, never the header itself.
//!
//! The words are product names, the same in every language; [`described`] puts them together in the page's.
//!
//! One known limit: Safari on iPadOS asks for desktop pages with a Mac's `User-Agent` ("Macintosh"), so an iPad is
//! listed as "Safari, macOS". Only a script could tell them apart, and a sign-in does not rely on one.

use crate::support::Locale;

/// What a signed-in browser is called on a page in `locale`: "Firefox on Windows", the one word that is known,
/// or "Browser" when its header told neither. The server's to say, so that no page downloads the rule.
pub fn described(browser: Option<&str>, system: Option<&str>, locale: Locale) -> String {
    match (browser, system) {
        (Some(browser), Some(system)) => locale
            .t("account.browser.on")
            .replace("{browser}", browser)
            .replace("{system}", system),
        (Some(word), None) | (None, Some(word)) => word.to_owned(),
        (None, None) => locale.t("account.browser.unknown").to_owned(),
    }
}

/// The kind and the system of a browser, each absent when the header does not tell.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct BrowserName {
    pub browser: Option<&'static str>,
    pub system: Option<&'static str>,
}

/// The marks of a browser, **the particular before the general**: nearly every browser also says that it is
/// Chrome or Safari.
const BROWSERS: &[(&str, &str)] = &[
    ("Edg/", "Edge"),
    ("EdgA/", "Edge"),
    ("EdgiOS/", "Edge"),
    ("OPR/", "Opera"),
    ("OPiOS/", "Opera"),
    ("OPT/", "Opera"),
    ("SamsungBrowser/", "Samsung Internet"),
    ("Firefox/", "Firefox"),
    ("FxiOS/", "Firefox"),
    ("CriOS/", "Chrome"),
    ("Chrome/", "Chrome"),
    ("Chromium/", "Chrome"),
];

/// The marks of a system, in the same order of particular and general: an iPhone says `like Mac OS X` and an
/// Android phone says `Linux`.
const SYSTEMS: &[(&str, &str)] = &[
    ("iPhone", "iPhone"),
    ("iPad", "iPad"),
    ("Android", "Android"),
    ("Windows", "Windows"),
    ("CrOS", "ChromeOS"),
    ("Macintosh", "macOS"),
    ("Linux", "Linux"),
];

impl BrowserName {
    /// Reads the name from a `User-Agent` header.
    pub fn of(user_agent: Option<&str>) -> Self {
        let agent = user_agent.unwrap_or_default();
        let first = |marks: &[(&str, &'static str)]| {
            marks
                .iter()
                .find(|(mark, _)| agent.contains(mark))
                .map(|(_, name)| *name)
        };
        // Safari alone says `Version/`: an app's own web view on iOS says `Safari/` or nothing.
        let safari = || (agent.contains("Version/") && agent.contains("Safari/")).then_some("Safari");

        Self {
            browser: first(BROWSERS).or_else(safari),
            system: first(SYSTEMS),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn name(user_agent: &str) -> (Option<&'static str>, Option<&'static str>) {
        let name = BrowserName::of(Some(user_agent));

        (name.browser, name.system)
    }

    #[test]
    fn common_browsers_are_named() {
        let webkit = "AppleWebKit/537.36 (KHTML, like Gecko)";
        for (agent, browser, system) in [
            (
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0".to_owned(),
                "Firefox",
                "Windows",
            ),
            (
                format!("Mozilla/5.0 (Windows NT 10.0; Win64; x64) {webkit} Chrome/131.0 Safari/537.36 Edg/131.0"),
                "Edge",
                "Windows",
            ),
            (
                format!("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) {webkit} Chrome/131.0 Safari/537.36"),
                "Chrome",
                "macOS",
            ),
            (
                "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) \
                 Version/18.1 Safari/605.1.15"
                    .to_owned(),
                "Safari",
                "macOS",
            ),
            (
                "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) \
                 Version/18.1 Mobile/15E148 Safari/604.1"
                    .to_owned(),
                "Safari",
                "iPhone",
            ),
            (
                "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) \
                 CriOS/131.0 Mobile/15E148 Safari/604.1"
                    .to_owned(),
                "Chrome",
                "iPhone",
            ),
            (
                "Mozilla/5.0 (iPad; CPU OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) \
                 FxiOS/133.0 Mobile/15E148 Safari/605.1.15"
                    .to_owned(),
                "Firefox",
                "iPad",
            ),
            (
                format!("Mozilla/5.0 (Linux; Android 10; K) {webkit} SamsungBrowser/27.0 Chrome/125.0 Safari/537.36"),
                "Samsung Internet",
                "Android",
            ),
            (
                format!("Mozilla/5.0 (X11; Linux x86_64) {webkit} Chrome/131.0 Safari/537.36 OPR/116.0"),
                "Opera",
                "Linux",
            ),
            (
                format!("Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) {webkit} Chrome/131.0 Safari/537.36"),
                "Chrome",
                "ChromeOS",
            ),
        ] {
            assert_eq!(name(&agent), (Some(browser), Some(system)), "{agent}");
        }
    }

    #[test]
    fn what_is_not_known_is_left_out() {
        assert_eq!(name("curl/8.7.1"), (None, None));
        assert_eq!(name("SomeApp/1.0 (Windows NT 10.0)"), (None, Some("Windows")));
        assert_eq!(name("Firefox/133.0"), (Some("Firefox"), None));
        // A web view on iOS has no `Version/`.
        assert_eq!(
            name("Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148"),
            (None, Some("iPhone"))
        );
        assert_eq!(BrowserName::of(None), BrowserName::default());
    }

    #[test]
    fn a_browser_is_described_by_what_is_known_of_it() {
        for (browser, system, name) in [
            (Some("Firefox"), Some("Windows"), "Firefox on Windows"),
            (Some("Safari"), None, "Safari"),
            (None, Some("Linux"), "Linux"),
            (None, None, "Browser"),
        ] {
            assert_eq!(described(browser, system, Locale::En), name);
        }
    }
}
