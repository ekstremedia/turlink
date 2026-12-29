//! Bytes as lower-case hexadecimal, two digits each: how a digest, a cursor and a `bytea` are written as text.

/// The text of `bytes`.
pub fn encode(bytes: &[u8]) -> String {
    let mut text = String::with_capacity(bytes.len() * 2);
    push(&mut text, bytes);

    text
}

/// Adds `bytes` to `text`. By table, not by `format!`: a national publication of the route catalogue is some 300 million
/// bytes of geometry.
pub fn push(text: &mut String, bytes: &[u8]) {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";

    for byte in bytes {
        text.push(char::from(DIGITS[usize::from(byte >> 4)]));
        text.push(char::from(DIGITS[usize::from(byte & 0xf)]));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_byte_is_two_lower_case_digits() {
        assert_eq!(encode(&[0x00, 0x0a, 0x7f, 0xff]), "000a7fff");
        assert_eq!(encode(&[]), "");
        for byte in 0..=u8::MAX {
            assert_eq!(encode(&[byte]), format!("{byte:02x}"));
        }
    }
}
