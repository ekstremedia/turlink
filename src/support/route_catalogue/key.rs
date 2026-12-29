//! What tells one route from another, out of what the source says (`docs/route-catalogue.md`, "Which pieces are one
//! route").
//!
//! **A real number holds a route together. A made-up number can only keep routes apart.** The source's `rutenummer`
//! identifies a route within its maintainer, except where Kartverket made one up because none was given, and many of
//! those were given to everything that was registered in one go.

use std::borrow::Cow;

/// Whether a number was not given to the route by its maintainer: it begins with `F_` (in any case), has a date in it
/// (a batch), or has no digit (the code of an area).
///
/// No document says what `F_` stands for: that it means *fiktivt* is our reading. Changing this rule gives routes
/// other keys, so it needs a new [`super::stage::PARSER_VERSION`].
pub fn is_made_up(number: &str) -> bool {
    let number = number.trim().as_bytes();

    number.get(..2).is_some_and(|start| start.eq_ignore_ascii_case(b"f_"))
        || !number.iter().any(u8::is_ascii_digit)
        || (0..number.len()).any(|at| is_date(&number[at..]))
}

/// Whether the text begins with a date: `(19|20)YY`, a month and a day, with or without `-`, `_` or `.` between.
fn is_date(text: &[u8]) -> bool {
    fn two_digits(text: &[u8]) -> Option<(u8, &[u8])> {
        match text {
            [tens @ b'0'..=b'9', ones @ b'0'..=b'9', rest @ ..] => Some(((tens - b'0') * 10 + (ones - b'0'), rest)),
            _ => None,
        }
    }
    fn after_separator(text: &[u8]) -> &[u8] {
        match text {
            [b'-' | b'_' | b'.', rest @ ..] => rest,
            _ => text,
        }
    }
    let day = || {
        let (century, text) = two_digits(text)?;
        let (_, text) = two_digits(text)?;
        let (month, text) = two_digits(after_separator(text))?;
        let (day, _) = two_digits(after_separator(text))?;

        Some(matches!(century, 19 | 20) && (1..=12).contains(&month) && (1..=31).contains(&day))
    };

    day() == Some(true)
}

/// The organisation a maintainer's text names: what stands before the first `|`, trimmed, in lower case. One
/// organisation is written `X` and `X | <a part of it>` in many ways. Where nothing stands before the `|`, the whole
/// text as written.
pub fn organisation(maintainer: &str) -> Cow<'_, str> {
    let before = maintainer.split('|').next().unwrap_or_default().trim();
    if before.is_empty() {
        return Cow::Borrowed(maintainer.trim());
    }

    Cow::Owned(before.to_lowercase())
}

/// Under whom a number is kept: of a real one the [`organisation`], so that its spellings come together, and of a
/// made-up one the maintainer as written, so that nothing is joined by it.
pub fn keeper<'a>(maintainer: &'a str, number: &str) -> Cow<'a, str> {
    if is_made_up(number) {
        Cow::Borrowed(maintainer.trim())
    } else {
        organisation(maintainer)
    }
}

/// The name a text gives, trimmed and otherwise as written. `None` for a blank one and for one that says that there
/// is no name, mostly with the publisher's "unknown" (`Ukjent`, `Ukjent navn`, on some two thousand routes of the
/// national file): as a name it would be a trail that does not exist. The national file also has it misspelt
/// (`Ukjen`), as a word for "missing" (`Mangler`), as two crosses (`xx`), and after other text ("... - ukjent",
/// "... Ukjent navn").
pub fn name(text: &str) -> Option<&str> {
    let text = text.trim();
    let compared = compared_name(text);
    let is_none = matches!(
        compared.replace(' ', "").as_str(),
        "" | "ukjent" | "ukjentnavn" | "ukjen" | "mangler" | "xx"
    ) || compared.ends_with("- ukjent")
        || compared.ends_with(" ukjent navn");

    (!is_none).then_some(text)
}

/// A name as two of them are compared, wherever it is asked whether they are one: in lower case, with every run of
/// spaces and underscores as one space. The source writes one trail's name in several ways, within one number and
/// across numbers. What is shown is a spelling as written ([`super::describe`]).
///
/// Changing this rule gives routes other keys, so it needs a new [`super::stage::PARSER_VERSION`].
pub fn compared_name(name: &str) -> String {
    name.split(|letter: char| letter.is_whitespace() || letter == '_')
        .filter(|word| !word.is_empty())
        .map(str::to_lowercase)
        .collect::<Vec<_>>()
        .join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_number_is_made_up_by_its_start_a_date_or_having_no_digit() {
        for made_up in [
            "F_1",
            "f_1",
            "F_",
            " f_7 ",
            "F_19920701",
            "F_20210510_01",
            // A date inside, with and without each separator, and mixed.
            "19920701",
            "1992-07-01",
            "1992_07_01",
            "1992.07.01",
            "199207-01",
            "rute 20211231 b",
            "A20000101",
            "120210510",
            // No digit.
            "",
            "abc",
            "A-B",
        ] {
            assert!(is_made_up(made_up), "{made_up:?}");
        }
        for real in [
            "1",
            "0012",
            "jot66",
            "F1",
            "Fx_1",
            "AF_1",
            // Eight digits that are no date: no such century, month or day.
            "12345678",
            "18920701",
            "21000101",
            "20211301",
            "20210001",
            "20210132",
            "20210100",
            // Too short, or parted by something else.
            "2021051",
            "2021/05/10",
            "2021 05 10",
            "2021--05-10",
        ] {
            assert!(!is_made_up(real), "{real:?}");
        }
    }

    #[test]
    fn one_organisation_is_one_keeper_of_a_real_number_however_it_is_written() {
        for written in ["X", " x ", "X | Y", "x |Z", "X|Y|Z"] {
            assert_eq!(organisation(written), "x", "{written:?}");
            assert_eq!(keeper(written, "12"), "x", "{written:?}");
        }
        assert_eq!(organisation("Ærlig LAG | Øst"), "ærlig lag");
        assert_eq!(organisation("Y | X"), "y");
        // Nothing before the bar: it is not joined to any other.
        assert_eq!(organisation(" | Y "), "| Y");
        // A made-up number keeps the maintainer as written, trimmed.
        assert_eq!(keeper(" X | Y ", "F_1"), "X | Y");
        assert_eq!(keeper("x", "abc"), "x");
    }

    #[test]
    fn unknown_and_blank_are_no_name() {
        for none in [
            "",
            "  ",
            "_",
            "Ukjent",
            "ukjent",
            " UKJENT NAVN ",
            "Ukjent  navn",
            "Ukjent_navn",
            "ukjentnavn",
            // What else says that there is none.
            "Ukjen",
            "Mangler",
            "XX",
            "ID 12 Ukjent navn",
            "Krysset ved Testtunet - ukjent",
        ] {
            assert_eq!(name(none), None, "{none:?}");
        }
        for some in [
            " Ukjentvegen ",
            "Den ukjente",
            "Den ukjent",
            "Manglertestrunden",
            "Mangler vei",
            "x",
            "xxl-runden",
            "sti  2",
        ] {
            assert_eq!(name(some), Some(some.trim()), "{some:?}");
        }
    }

    #[test]
    fn names_are_compared_without_case_and_with_spaces_and_underscores_as_one_space() {
        for spelling in [
            "test løypa",
            "Test Løypa",
            "TEST  LØYPA",
            " test_løypa ",
            "Test _ Løypa_",
        ] {
            assert_eq!(compared_name(spelling), "test løypa", "{spelling:?}");
        }
        for other in ["testløypa", "test-løypa", "test løype", "test løypa 2"] {
            assert_ne!(compared_name(other), "test løypa", "{other:?}");
        }
    }
}
