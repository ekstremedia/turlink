//! Validation rules of our own, for what more than one form or address asks.

use laravel::validation::{Field, RuleError, ValidationRule};

/// Whether `name` could be an account's username: 3 to 24 of `a-z`, `0-9` and `_`. The table has the same check.
pub fn is_username(name: &str) -> bool {
    (3..=24).contains(&name.len())
        && name
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
}

/// The form of a username, [`is_username`]. What is not text is left to the field's type to refuse. A form for people
/// lower-cases first (`#[transform(lowercase)]`); where a device names an account it knows, a capital is a mistake.
pub struct UsernameFormat;

impl ValidationRule for UsernameFormat {
    async fn validate(&self, field: &Field<'_>) -> Result<(), RuleError> {
        match field.value.and_then(|value| value.as_str()) {
            Some(name) if !is_username(name) => Err(field.reject("account.error.username_format")),
            _ => Ok(()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::is_username;

    #[test]
    fn a_username_is_3_to_24_of_small_letters_digits_and_underscores() {
        for name in ["kari", "a_1", "___", &"a".repeat(24)] {
            assert!(is_username(name), "{name}");
        }
        for name in ["", "ab", &"a".repeat(25), "Kari", "kå_ri", "ka ri", "ka-ri", "kari\n"] {
            assert!(!is_username(name), "{name:?}");
        }
    }
}
