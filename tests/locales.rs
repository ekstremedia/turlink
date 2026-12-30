//! The translation files in `lang/`: one per language, the same keys in all of
//! them, and the addresses each language is served at.
//!
//! The files are read from disk here, not through `Locale`, so the tests judge
//! what the translators wrote and not what the server made of it (the server
//! falls back to Bokmål for a missing text, which would hide the gap).

use std::collections::{BTreeMap, BTreeSet};
use std::fs;

use app::support::Locale;
use app::support::locale::with_fallback;

fn read(locale: Locale) -> BTreeMap<String, String> {
    let path = format!("{}/lang/{}.json", env!("CARGO_MANIFEST_DIR"), locale.code());
    let json = fs::read_to_string(&path).unwrap_or_else(|error| panic!("cannot read {path}: {error}"));

    serde_json::from_str(&json).unwrap_or_else(|error| panic!("{path} is not a flat key -> text object: {error}"))
}

/// The `{name}` placeholders of a text, sorted. A brace that does not close,
/// or an empty `{}`, fails the test: it would reach users as literal text.
fn placeholders(key: &str, text: &str) -> BTreeSet<String> {
    let mut found = BTreeSet::new();
    let mut rest = text;

    while let Some(open) = rest.find('{') {
        let close = rest[open..]
            .find('}')
            .unwrap_or_else(|| panic!("{key}: unclosed `{{` in {text:?}"));
        let name = &rest[open + 1..open + close];
        assert!(
            !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_'),
            "{key}: bad placeholder `{{{name}}}` in {text:?}"
        );
        found.insert(name.to_owned());
        rest = &rest[open + close + 1..];
    }

    assert!(!rest.contains('}'), "{key}: stray `}}` in {text:?}");
    found
}

#[test]
fn every_language_has_exactly_the_keys_of_bokmal() {
    let source: BTreeSet<_> = read(Locale::Nb).into_keys().collect();
    assert!(!source.is_empty(), "lang/nb.json has no texts");

    for locale in Locale::ALL {
        let keys: BTreeSet<_> = read(locale).into_keys().collect();

        let missing: Vec<_> = source.difference(&keys).collect();
        let extra: Vec<_> = keys.difference(&source).collect();
        assert!(
            missing.is_empty() && extra.is_empty(),
            "{}: missing {missing:?}, not in Bokmål {extra:?}",
            locale.code()
        );
    }
}

#[test]
fn no_text_is_empty() {
    for locale in Locale::ALL {
        for (key, text) in read(locale) {
            assert!(!text.trim().is_empty(), "{}: {key} is empty", locale.code());
        }
    }
}

#[test]
fn placeholders_are_the_same_in_every_language() {
    let source = read(Locale::Nb);

    for locale in Locale::ALL {
        for (key, text) in read(locale) {
            // A key missing from Bokmål is reported by the keys test, not here.
            let Some(original) = source.get(&key) else { continue };

            assert_eq!(
                placeholders(&key, &text),
                placeholders(&key, original),
                "{}: {key} uses other placeholders than Bokmål",
                locale.code()
            );
        }
    }
}

#[test]
fn the_test_sees_placeholders_and_rejects_broken_ones() {
    let found = placeholders("k", "a {count} b {name}");
    assert_eq!(found, BTreeSet::from(["count".to_owned(), "name".to_owned()]));
    assert!(placeholders("k", "no placeholders").is_empty());

    for broken in ["{open", "close}", "{}", "{two words}"] {
        assert!(
            std::panic::catch_unwind(|| placeholders("k", broken)).is_err(),
            "{broken:?} should be rejected"
        );
    }
}

#[test]
fn the_server_serves_the_text_of_the_language() {
    assert_eq!(Locale::Nb.t("gpx.title"), "GPX-verktøy");
    assert_eq!(Locale::Nn.t("landing.cta"), "Opne kartet");
    assert_eq!(Locale::En.t("gpx.title"), "GPX tool");
    assert_eq!(Locale::Es.t("gpx.title"), "Herramienta GPX");
}

#[test]
fn a_missing_or_empty_text_falls_back_to_bokmal() {
    let bokmal = BTreeMap::from([
        ("a".to_owned(), "tekst a".to_owned()),
        ("b".to_owned(), "tekst b".to_owned()),
        ("c".to_owned(), "tekst c".to_owned()),
    ]);
    let own = BTreeMap::from([("a".to_owned(), "text a".to_owned()), ("b".to_owned(), "  ".to_owned())]);

    let merged = with_fallback(&bokmal, own);

    assert_eq!(merged["a"], "text a", "the language's own text wins");
    assert_eq!(merged["b"], "tekst b", "an empty text counts as missing");
    assert_eq!(merged["c"], "tekst c", "a missing text comes from Bokmål");
}

#[test]
fn an_unknown_key_comes_back_as_the_key_so_the_gap_is_visible() {
    assert_eq!(Locale::En.t("no.such.key"), "no.such.key");
}

#[test]
fn messages_for_a_page_hold_only_the_requested_prefixes_of_one_language() {
    let messages = Locale::Es.messages(&["gpx."]);

    assert_eq!(messages["gpx.title"], "Herramienta GPX");
    assert!(messages.keys().all(|key| key.starts_with("gpx.")), "{messages:?}");
    assert!(!messages.contains_key("landing.cta"));
}

#[test]
fn bokmal_is_at_the_root_and_the_others_under_their_code() {
    let cases = [
        (Locale::Nb, "/", "/gpx"),
        (Locale::Nn, "/nn", "/nn/gpx"),
        (Locale::En, "/en", "/en/gpx"),
        (Locale::Es, "/es", "/es/gpx"),
    ];

    for (locale, home, gpx) in cases {
        assert_eq!(locale.path("/"), home);
        assert_eq!(locale.path("/gpx"), gpx);
    }
}

#[test]
fn the_language_of_an_address_is_its_first_part_and_bokmal_otherwise() {
    // Every address a language can make reads back as that language.
    for locale in Locale::ALL {
        for page in ["/", "/gpx", "/login", "/profile/edit"] {
            assert_eq!(Locale::of_path(&locale.path(page)), locale, "{}", locale.path(page));
        }
    }

    // A language is a whole first part: a word that only starts like one is Bokmål's address.
    for path in [
        "",
        "/",
        "/english",
        "/enx/login",
        "/gpx/en",
        "/EN",
        "/nb",
        "/fr/login",
        "en",
    ] {
        let expected = if path == "en" { Locale::En } else { Locale::Nb };
        assert_eq!(Locale::of_path(path), expected, "{path:?}");
    }
}

#[test]
fn absolute_addresses_name_the_real_site() {
    assert_eq!(Locale::Nb.url("/"), "https://turlink.no/");
    assert_eq!(Locale::En.url("/gpx"), "https://turlink.no/en/gpx");
}

#[test]
fn the_password_limit_is_not_named_by_a_number_the_limit_is_in_bytes_and_a_number_of_characters_would_be_wrong() {
    // The hash takes 72 bytes, and a character of ø or ñ is two of them: "72 characters" would be untrue.
    for locale in Locale::ALL {
        let texts = read(locale);
        let text = &texts["account.error.password_long"];

        assert!(
            !text.chars().any(|character| character.is_ascii_digit()),
            "{}: names a number: {text}",
            locale.code()
        );
    }
}

/// A malformed path may include a private trip identifier.
#[cfg(debug_assertions)]
#[test]
fn a_bad_page_address_is_not_repeated_in_the_assertion() {
    let failure = std::panic::catch_unwind(|| Locale::En.path("trips/synthetic-private-id")).unwrap_err();
    let message = failure
        .downcast_ref::<String>()
        .map(String::as_str)
        .or_else(|| failure.downcast_ref::<&str>().copied())
        .unwrap();
    assert!(!message.contains("synthetic-private-id"));
}
