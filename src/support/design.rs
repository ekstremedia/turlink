//! The design system as the plain views need it: the stylesheet to inline and the icons.
//!
//! A plain view (the landing page) is one HTML response with its CSS and SVG inline. The sources
//! are the same files the Vue pages are built from (`resources/css/`, `resources/icons.json`),
//! embedded in the binary like the texts, so the two kinds of page cannot drift apart and a
//! request reads no file. A change to them therefore needs a rebuild (`make prod-rust`), not
//! only a restart.

use std::collections::BTreeMap;
use std::sync::LazyLock;

/// The local waiting page must work even while Vite replaces its assets.
pub static REBUILDING_CSS: LazyLock<String> = LazyLock::new(|| {
    compact(concat!(
        include_str!("../../resources/css/tokens.css"),
        include_str!("../../resources/css/rebuilding.css"),
    ))
});

/// The landing page and its two photographs of the ridge.
pub static LANDING_CSS: LazyLock<String> = LazyLock::new(|| {
    compact(concat!(
        include_str!("../../resources/css/tokens.css"),
        include_str!("../../resources/css/base.css"),
        include_str!("../../resources/css/reading-tools.css"),
        include_str!("../../resources/css/quiet.css"),
        include_str!("../../resources/css/ridge.css"),
        include_str!("../../resources/css/summit.css"),
        include_str!("../../resources/css/landing.css"),
    ))
});

/// The same drawing the map and error messages load on demand, embedded for the plain pages.
pub const CONTOUR_HEART: &str = include_str!("../../resources/contour-heart.svg");

/// A retired share shows the contour heart without any client-side rendering.
pub static UNAVAILABLE_CSS: LazyLock<String> = LazyLock::new(|| {
    compact(concat!(
        include_str!("../../resources/css/tokens.css"),
        include_str!("../../resources/css/theme.css"),
        include_str!("../../resources/css/base.css"),
        include_str!("../../resources/css/reading-tools.css"),
        include_str!("../../resources/css/contour-message.css"),
    ))
});

/// About and the public notices share the reading layout. Only the notices use photographs.
pub static ABOUT_CSS: LazyLock<String> = LazyLock::new(|| {
    compact(concat!(
        include_str!("../../resources/css/tokens.css"),
        include_str!("../../resources/css/base.css"),
        include_str!("../../resources/css/reading-tools.css"),
        include_str!("../../resources/css/quiet.css"),
        include_str!("../../resources/css/theme.css"),
        include_str!("../../resources/css/page-contours.css"),
        include_str!("../../resources/css/about.css"),
    ))
});

/// The sources guide adds a topic index and an illustrated map to the reading layout.
pub static SOURCES_CSS: LazyLock<String> = LazyLock::new(|| {
    format!(
        "{}{}",
        ABOUT_CSS.as_str(),
        compact(include_str!("../../resources/css/sources.css"))
    )
});

/// The developer introduction and Scalar reference pages on `api.turlink.no`.
pub static API_DOCS_CSS: LazyLock<String> = LazyLock::new(|| {
    format!(
        "{}{}",
        ABOUT_CSS.as_str(),
        compact(include_str!("../../resources/css/api-docs.css"))
    )
});

/// The public route directory and individual routes use the same reading controls as About.
pub static ROUTES_CSS: LazyLock<String> = LazyLock::new(|| {
    format!(
        "{}{}",
        ABOUT_CSS.as_str(),
        compact(include_str!("../../resources/css/route-pages.css"))
    )
});

/// The release list adds its rules only on the history page.
pub static CHANGELOG_CSS: LazyLock<String> = LazyLock::new(|| {
    format!(
        "{}{}",
        ABOUT_CSS.as_str(),
        compact(include_str!("../../resources/css/changelog.css"))
    )
});

/// The printable notices keep the same ridge as the front page.
pub static LEGAL_CSS: LazyLock<String> = LazyLock::new(|| {
    compact(concat!(
        include_str!("../../resources/css/tokens.css"),
        include_str!("../../resources/css/base.css"),
        include_str!("../../resources/css/reading-tools.css"),
        include_str!("../../resources/css/quiet.css"),
        include_str!("../../resources/css/ridge.css"),
        include_str!("../../resources/css/summit.css"),
        include_str!("../../resources/css/about.css"),
        include_str!("../../resources/css/legal.css"),
    ))
});

/// The `/teknologi` views' stylesheet: tokens and fonts, shared parts, the quiet shell and the
/// `/teknologi` rules (`resources/css/tech-stack.css`).
pub static TECH_STACK_CSS: LazyLock<String> = LazyLock::new(|| {
    compact(concat!(
        include_str!("../../resources/css/tokens.css"),
        include_str!("../../resources/css/base.css"),
        include_str!("../../resources/css/reading-tools.css"),
        include_str!("../../resources/css/quiet.css"),
        include_str!("../../resources/css/theme.css"),
        include_str!("../../resources/css/page-contours.css"),
        include_str!("../../resources/css/tech-stack.css"),
    ))
});
/// `css` without its comments and line structure, which a visitor's browser has no use for: about
/// half as many bytes in every response. Not a minifier: it only drops comments, folds each run of
/// whitespace into one space and drops the space around the marks below, which is safe anywhere in
/// these files (no string in them holds two spaces, one of these or a comment marker). The space
/// before a colon stays: `.a :hover` and `.a:hover` are two selectors.
fn compact(css: &str) -> String {
    let mut out = String::with_capacity(css.len());
    let mut rest = css;

    while let Some(start) = rest.find("/*") {
        out.push_str(&rest[..start]);
        rest = rest[start..].find("*/").map_or("", |end| &rest[start + end + 2..]);
    }
    out.push_str(rest);

    let folded = out.split_whitespace().collect::<Vec<_>>().join(" ");
    [
        ("; ", ";"),
        (": ", ":"),
        (", ", ","),
        (" {", "{"),
        ("{ ", "{"),
        (" }", "}"),
        ("} ", "}"),
        (";}", "}"),
    ]
    .iter()
    .fold(folded, |css, (from, to)| css.replace(from, to))
}

/// The inner SVG of each icon by name (Lucide, ISC; `resources/icons.LICENSE.txt`). The outer
/// `<svg>` belongs to whoever draws it: the `icon` macro of a view, `AppIcon.vue` in the browser.
pub static ICONS: LazyLock<BTreeMap<String, String>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../resources/icons.json"))
        .unwrap_or_else(|error| panic!("resources/icons.json is not valid: {error}"))
});

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compacting_drops_comments_and_folds_whitespace() {
        assert_eq!(compact("/* a */\n.a {\n    color: red; /* b */\n}\n"), ".a{color:red}");
        assert_eq!(compact(".a { margin: 0;\n    top: 1px }"), ".a{margin:0;top:1px}");
        assert_eq!(
            compact(
                "@media (min-width: 9px) and (orientation: landscape) { .a :hover, .b { width: calc(1px + 2px); } }"
            ),
            "@media (min-width:9px) and (orientation:landscape){.a :hover,.b{width:calc(1px + 2px)}}"
        );
        assert_eq!(compact(".a > :hover{}"), ".a > :hover{}");
        assert_eq!(compact("a{} /* never closed"), "a{}");
    }

    #[test]
    fn the_landing_stylesheet_keeps_its_rules_and_loses_its_comments() {
        assert!(LANDING_CSS.contains("--base:#081f19"));
        assert!(LANDING_CSS.contains(".quiet-main") && LANDING_CSS.contains(".front h1"));
        assert!(!LANDING_CSS.contains("/*"));
        assert!(!LANDING_CSS.contains('\n'));
    }

    #[test]
    fn every_icon_is_svg_content_and_nothing_else() {
        assert!(ICONS.contains_key("route"));
        for (name, svg) in ICONS.iter() {
            assert!(
                svg.starts_with('<') && !svg.contains("<svg") && !svg.contains("<script"),
                "{name}"
            );
        }
    }
}
