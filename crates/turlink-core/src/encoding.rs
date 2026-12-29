//! From the bytes of a file to UTF-8 text, before anything is parsed.
//!
//! GPX written today is UTF-8, but exports from older Norwegian and Swedish software are often
//! `ISO-8859-1` or `windows-1252` (an `æ`, `ø` or `å` is one byte, not two), and the XML declaration
//! says so: `<?xml version="1.0" encoding="ISO-8859-1"?>`. Those two encodings are converted here,
//! because each byte maps straight to a character and nothing can go wrong. Any other encoding the
//! declaration names (UTF-16, Shift_JIS, ...) is refused with [`Error::UnsupportedEncoding`], which
//! says what the file is instead of calling it damaged. A file with no declaration, or one that says
//! UTF-8, is read as UTF-8, and bytes that are not UTF-8 are [`Error::InvalidXml`], as before.
//!
//! The size limit is the caller's and counts the original bytes: a converted file can be up to twice
//! as long, which is why it is not checked again here.

use crate::error::Error;
use std::borrow::Cow;

/// How far into the file the XML declaration is looked for. A real one is under 100 bytes.
const DECLARATION_SCAN_BYTES: usize = 512;

/// The longest encoding name that goes into an error message.
const MAX_NAME_CHARS: usize = 32;

/// `windows-1252` for the bytes 0x80 to 0x9F; the other bytes are Latin-1. A `\u{fffd}` is a byte
/// the encoding leaves undefined (0x81, 0x8D, 0x8F, 0x90 and 0x9D).
const WINDOWS_1252_HIGH: [char; 32] = [
    '\u{20ac}', '\u{fffd}', '\u{201a}', '\u{0192}', '\u{201e}', '\u{2026}', '\u{2020}', '\u{2021}', '\u{02c6}',
    '\u{2030}', '\u{0160}', '\u{2039}', '\u{0152}', '\u{fffd}', '\u{017d}', '\u{fffd}', '\u{fffd}', '\u{2018}',
    '\u{2019}', '\u{201c}', '\u{201d}', '\u{2022}', '\u{2013}', '\u{2014}', '\u{02dc}', '\u{2122}', '\u{0161}',
    '\u{203a}', '\u{0153}', '\u{fffd}', '\u{017e}', '\u{0178}',
];

/// An encoding this module can read.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Encoding {
    Utf8,
    Latin1,
    Windows1252,
}

/// The text of `input`, converted to UTF-8 when its declaration asks for a conversion this module
/// knows. Borrowed when no conversion was needed (the usual case: nothing is copied).
pub(crate) fn to_utf8(input: &[u8]) -> Result<Cow<'_, str>, Error> {
    if let Some(name) = utf_16_or_32(input) {
        return Err(unsupported(name));
    }
    let encoding = match declared_encoding(input) {
        None => Encoding::Utf8,
        Some(name) => classify(&name).ok_or_else(|| unsupported(&name))?,
    };
    match (std::str::from_utf8(input), encoding) {
        // A file that says Latin-1 but is valid UTF-8 is read as UTF-8: it is nearly always a UTF-8
        // file with a wrong label, and real Latin-1 text with accented letters is almost never valid UTF-8
        // (an accented letter would have to be followed by exactly the right punctuation bytes).
        (Ok(text), _) => Ok(Cow::Borrowed(text)),
        (Err(error), Encoding::Utf8) => Err(Error::InvalidXml {
            message: format!("the text is not UTF-8 (valid up to byte {})", error.valid_up_to()),
        }),
        (Err(_), Encoding::Latin1) => Ok(Cow::Owned(input.iter().map(|&byte| char::from(byte)).collect())),
        (Err(_), Encoding::Windows1252) => Ok(Cow::Owned(
            input
                .iter()
                .map(|&byte| match byte {
                    0x80..=0x9f => WINDOWS_1252_HIGH[usize::from(byte - 0x80)],
                    _ => char::from(byte),
                })
                .collect(),
        )),
    }
}

fn unsupported(name: &str) -> Error {
    Error::UnsupportedEncoding {
        encoding: name.chars().take(MAX_NAME_CHARS).collect(),
    }
}

/// `"UTF-16"` when the file starts with a UTF-16 or UTF-32 byte order mark, or with `<` in the shape
/// those encodings give it (a zero byte between the characters), which is how a file without a mark begins.
fn utf_16_or_32(input: &[u8]) -> Option<&'static str> {
    match input {
        [0xff, 0xfe, ..] | [0xfe, 0xff, ..] | [0x00, 0x00, 0xfe, 0xff, ..] => Some("UTF-16"),
        // (`3c 00 00 00` of UTF-32 little-endian is the first shape with the next character a zero.)
        [0x3c, 0x00, _, 0x00, ..] | [0x00, 0x3c, 0x00, _, ..] => Some("UTF-16"),
        _ => None,
    }
}

/// The encoding named by the XML declaration at the start of the file, as written, or `None` when
/// there is no declaration or it names none.
fn declared_encoding(input: &[u8]) -> Option<String> {
    let input = input.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(input);
    let start = input.iter().position(|byte| !byte.is_ascii_whitespace())?;
    let head = &input[start..input.len().min(start + DECLARATION_SCAN_BYTES)];
    if !head.starts_with(b"<?xml") || !head.get(5).is_some_and(u8::is_ascii_whitespace) {
        return None;
    }
    let end = head.windows(2).position(|pair| pair == b"?>")?;
    let declaration = &head[..end];
    let lower = declaration.to_ascii_lowercase();
    let at = lower.windows(8).position(|word| word == b"encoding")? + 8;
    let rest = declaration[at..].trim_ascii_start();
    let rest = rest.strip_prefix(b"=")?.trim_ascii_start();
    let quote = *rest.first().filter(|quote| matches!(quote, b'"' | b'\''))?;
    let value = &rest[1..];
    let length = value.iter().position(|&byte| byte == quote)?;
    Some(String::from_utf8_lossy(&value[..length]).trim().to_string())
}

/// The encoding for a name from a declaration (compared without regard to case), or `None` for one
/// this module does not read.
fn classify(name: &str) -> Option<Encoding> {
    match name.to_ascii_lowercase().as_str() {
        "utf-8" | "utf8" | "us-ascii" | "ascii" => Some(Encoding::Utf8),
        "iso-8859-1" | "iso8859-1" | "iso_8859-1" | "latin1" | "latin-1" | "l1" => Some(Encoding::Latin1),
        "windows-1252" | "windows1252" | "cp1252" | "cp-1252" | "x-cp1252" => Some(Encoding::Windows1252),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text(input: &[u8]) -> String {
        to_utf8(input).unwrap().into_owned()
    }

    #[test]
    fn latin_1_bytes_become_the_characters_with_the_same_number() {
        let input = b"<?xml version=\"1.0\" encoding=\"ISO-8859-1\"?><n>Bj\xf8rnstad \xc5s \xe6 \xa0</n>";
        assert!(text(input).ends_with("<n>Bj\u{f8}rnstad \u{c5}s \u{e6} \u{a0}</n>"));
    }

    #[test]
    fn windows_1252_has_its_own_characters_where_latin_1_has_controls() {
        let input = b"<?xml version='1.0' encoding='windows-1252'?><n>\x93hei\x94 \x80 \x85 \xf8</n>";
        assert!(text(input).ends_with("<n>\u{201c}hei\u{201d} \u{20ac} \u{2026} \u{f8}</n>"));
        // The five bytes it leaves undefined are the replacement character, not a control.
        let undefined = b"<?xml version=\"1.0\" encoding=\"cp1252\"?>\x81\x8d\x8f\x90\x9d";
        assert!(text(undefined).ends_with("\u{fffd}\u{fffd}\u{fffd}\u{fffd}\u{fffd}"));
    }

    #[test]
    fn every_name_in_the_aliases_list_is_known_in_any_case() {
        for name in ["ISO-8859-1", "iso8859-1", "ISO_8859-1", "Latin1", "latin-1", "L1"] {
            let mut bytes = format!("<?xml version=\"1.0\" encoding=\"{name}\"?>").into_bytes();
            bytes.push(0xe5);
            assert!(text(&bytes).ends_with('\u{e5}'), "{name}");
        }
        for name in [
            "windows-1252",
            "WINDOWS-1252",
            "windows1252",
            "CP1252",
            "cp-1252",
            "x-cp1252",
        ] {
            let mut bytes = format!("<?xml version=\"1.0\" encoding=\"{name}\"?>").into_bytes();
            bytes.push(0x80);
            assert!(text(&bytes).ends_with('\u{20ac}'), "{name}");
        }
    }

    #[test]
    fn a_file_that_says_latin_1_but_is_valid_utf_8_is_read_as_utf_8() {
        let input = "<?xml version=\"1.0\" encoding=\"ISO-8859-1\"?><n>Bjørnstad</n>".as_bytes();
        assert!(matches!(to_utf8(input).unwrap(), Cow::Borrowed(_)));
        assert!(text(input).ends_with("<n>Bjørnstad</n>"));
    }

    #[test]
    fn other_encodings_are_named_and_refused() {
        for (input, name) in [
            (
                &b"<?xml version=\"1.0\" encoding=\"Shift_JIS\"?><gpx/>"[..],
                "Shift_JIS",
            ),
            (&b"<?xml version=\"1.0\" encoding=\"UTF-16\"?><gpx/>"[..], "UTF-16"),
            (&b"<?xml version=\"1.0\" encoding = 'koi8-r' ?><gpx/>"[..], "koi8-r"),
            (
                &b"\xef\xbb\xbf<?xml version=\"1.0\" encoding=\"GBK\"?><gpx/>"[..],
                "GBK",
            ),
            (&b"\xff\xfe<\0g\0p\0x\0/\0>\0"[..], "UTF-16"),
            (&b"\xfe\xff\0<\0g\0p\0x\0/\0>"[..], "UTF-16"),
            (&b"<\0?\0x\0m\0l\0"[..], "UTF-16"),
            (&b"\0<\0?\0x\0m\0l"[..], "UTF-16"),
        ] {
            assert_eq!(
                to_utf8(input).unwrap_err(),
                Error::UnsupportedEncoding { encoding: name.into() },
                "{name}"
            );
        }
    }

    #[test]
    fn an_encoding_name_in_an_error_is_cut() {
        let input = format!("<?xml version=\"1.0\" encoding=\"{}\"?>", "x".repeat(200));
        let Error::UnsupportedEncoding { encoding } = to_utf8(input.as_bytes()).unwrap_err() else {
            panic!("not refused as an unsupported encoding");
        };
        assert_eq!(encoding.len(), MAX_NAME_CHARS);
    }

    #[test]
    fn bytes_that_are_not_utf_8_without_a_declaration_are_invalid_xml() {
        for input in [
            &b"<gpx><trk><name>\xC5</name></trk></gpx>"[..],
            &b"<?xml version=\"1.0\"?><gpx>\xC5</gpx>"[..],
            &b"<?xml version=\"1.0\" encoding=\"UTF-8\"?><gpx>\xC5</gpx>"[..],
            &b"<?xml version=\"1.0\" encoding=\"us-ascii\"?><gpx>\xC5</gpx>"[..],
        ] {
            assert!(matches!(to_utf8(input), Err(Error::InvalidXml { .. })), "{input:?}");
        }
    }

    #[test]
    fn a_declaration_that_is_cut_or_odd_names_nothing() {
        for input in [
            &b"<?xml version=\"1.0\" encoding=\"ISO-88"[..],
            &b"<?xml version=\"1.0\" encoding=ISO-8859-1?><gpx/>"[..],
            &b"<?xmlx encoding=\"koi8-r\"?><gpx/>"[..],
            &b"<gpx><!-- <?xml encoding=\"koi8-r\"?> --></gpx>"[..],
            &b""[..],
        ] {
            assert!(to_utf8(input).is_ok(), "{input:?}");
        }
    }
}
