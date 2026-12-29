//! The form a name is searched in (`docs/route-catalogue.md`, "Finding routes").
//!
//! **One function makes it, for both sides**: each name once, when its generation is derived
//! (`route_names.folded`), and each text that is typed, once a search. What is shown is always the name as
//! published. It is a comparison form and no spelling, so it is free to lose what people type differently.

use unicode_normalization::UnicodeNormalization;
use unicode_normalization::char::is_combining_mark;

/// What a name, or what was typed, is compared as:
///
/// * Unicode compatibility forms are one (`ﬁ` is `fi`), and so are the two ways of writing an accented letter;
/// * no case and no accents: `É` is `e`, `å` is `a`;
/// * `ø` is `o`, `æ` is `ae`, and the Sámi `đ` is `d`, `ŋ` is `n` and `ŧ` is `t`, the letter without its stroke
///   or tail, which is what a keyboard without them gives;
/// * **a run of `a` is one `a`**, because Norwegian wrote `å` as `aa` and names still do: `Aasen` and `Åsen`
///   are found by each other. It is the whole run, so that a part of a name stays a part of its folded form;
/// * an apostrophe is nothing (`Olav's` is `olavs`), and whatever else is no letter or digit is one space,
///   none at either end.
///
/// The result holds letters, digits and single spaces only, so it has no wildcard and no control character.
pub fn fold(text: &str) -> String {
    let mut folded = String::with_capacity(text.len());
    // The apostrophes go first: some of them come apart into a space and an accent when normalised.
    let letters = text
        .chars()
        .filter(|letter| !is_apostrophe(*letter))
        .nfkd()
        .flat_map(char::to_lowercase)
        .nfkd()
        .filter(|letter| !is_combining_mark(*letter));
    let mut is_apart = false;
    for letter in letters {
        if !letter.is_alphanumeric() {
            is_apart = true;
            continue;
        }
        if std::mem::take(&mut is_apart) && !folded.is_empty() {
            folded.push(' ');
        }
        match letter {
            'ø' => folded.push('o'),
            'æ' => {
                push_once(&mut folded, 'a');
                folded.push('e');
            }
            'đ' => folded.push('d'),
            'ŋ' => folded.push('n'),
            'ŧ' => folded.push('t'),
            'a' => push_once(&mut folded, 'a'),
            other => folded.push(other),
        }
    }

    folded
}

/// The marks that are typed, or published, where a name has an apostrophe.
fn is_apostrophe(letter: char) -> bool {
    matches!(letter, '\'' | '’' | '‘' | 'ʼ' | 'ʹ' | '′' | '´' | '`')
}

/// Adds a letter unless it is the last one already.
fn push_once(folded: &mut String, letter: char) {
    if !folded.ends_with(letter) {
        folded.push(letter);
    }
}

#[cfg(test)]
mod tests {
    use super::fold;

    #[test]
    fn case_accents_and_the_letters_of_the_north_are_one() {
        for (typed, folded) in [
            ("Blåbær-stien", "blabaer stien"),
            ("BLÅBÆR  STIEN", "blabaer stien"),
            // The same letters written as a letter and a mark.
            ("Bla\u{30a}bæ\u{72}", "blabaer"),
            ("Øvre Vøringfoss", "ovre voringfoss"),
            ("Várdobáiki", "vardobaiki"),
            ("Čáhppes Šuoŋir Žđ Ŧ", "cahppes suonir zd t"),
            ("Éire Ökern Ärö", "eire okern aro"),
            ("ﬁnnsti ２", "finnsti 2"),
            ("İsen", "isen"),
        ] {
            assert_eq!(fold(typed), folded, "{typed:?}");
        }
    }

    #[test]
    fn a_double_a_is_the_letter_it_stands_for() {
        assert_eq!(fold("Aasen"), fold("Åsen"));
        assert_eq!(fold("Haaland"), "haland");
        assert_eq!(fold("Aaaå"), "a");
        assert_eq!(fold("Aæ"), "ae");
        // Two words stay two.
        assert_eq!(fold("Gå avstand"), "ga avstand");
        // What is part of a name is part of its folded form, also where a run is cut.
        for (name, part) in [("Ekstraavstand", "avstand"), ("Blaaaksla", "aaksla"), ("Brå ås", "å å")] {
            assert!(fold(name).contains(&fold(part)), "{part:?} of {name:?}");
        }
    }

    #[test]
    fn punctuation_and_spacing_are_one_space_and_an_apostrophe_is_nothing() {
        assert_eq!(fold("  St. Olav's   vei (nord)/sør_1! "), "st olavs vei nord sor 1");
        assert_eq!(fold("Olav´s Olav’s"), "olavs olavs");
        assert_eq!(fold("100 % _sti_\\"), "100 sti");
        for nothing in ["", "   ", "%", "_", "\\", "\0\n\t", "'", "—"] {
            assert_eq!(fold(nothing), "", "{nothing:?}");
        }
    }
}
