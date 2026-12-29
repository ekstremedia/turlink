//! The opaque cursor of a paged list (`GET trips`, `GET trips/shared`): hexadecimal of `number:uuid`, the keyset
//! of the last item of a page. The number is a time in the unit the list keeps (milliseconds, microseconds); what it
//! means is the list's, and a text that is not a cursor this server made is `None`.

use laravel::str::Uuid;

use crate::support::hex;

/// The cursor text of `number` and `uuid`.
pub fn encode(number: i64, uuid: Uuid) -> String {
    hex::encode(format!("{number}:{uuid}").as_bytes())
}

/// The number and the `uuid` of a cursor text, or `None` when it is not one.
pub fn decode(text: &str) -> Option<(i64, Uuid)> {
    if !text.len().is_multiple_of(2) || !text.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    let bytes: Vec<u8> = (0..text.len())
        .step_by(2)
        .map(|at| u8::from_str_radix(&text[at..at + 2], 16))
        .collect::<Result<_, _>>()
        .ok()?;
    let decoded = String::from_utf8(bytes).ok()?;
    let (number, uuid) = decoded.split_once(':')?;

    Some((number.parse().ok()?, Uuid::parse_str(uuid).ok()?))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_cursor_comes_back_as_it_was_made_and_nothing_else_is_one() {
        let uuid = Uuid::parse_str("6f9619ff-8b86-d011-b42d-00c04fc964ff").expect("a uuid");
        assert_eq!(
            decode(&encode(1_797_494_400_000, uuid)),
            Some((1_797_494_400_000, uuid))
        );
        assert_eq!(decode(&encode(-5, uuid)), Some((-5, uuid)));

        for text in ["", "abc", "zz", "3a", &encode(1, uuid)[1..], "31"] {
            assert_eq!(decode(text), None, "{text:?}");
        }
    }
}
