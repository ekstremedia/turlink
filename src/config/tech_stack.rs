//! Configuration for the hidden `/tech-stack` lock (`TECH_STACK_PASSWORD`).
//!
//! The configured word is folded once at startup (Unicode NFC, lower case, all Unicode whitespace
//! removed) and stored only as its SHA-256 digest so no `Debug` output or config inspection can
//! reveal the plaintext word. A blank or whitespace-only setting counts as unset.

use std::fmt;

use laravel::config::{Env, Section};
use sha2::{Digest, Sha256};
use unicode_normalization::UnicodeNormalization;

/// Upper bound on a submitted word's byte length before folding. Any longer input is rejected
/// immediately as a wrong word without normalizing or hashing.
pub const MAX_WORD_BYTES: usize = 256;

/// The `/tech-stack` lock settings (`TECH_STACK_PASSWORD`).
#[derive(Clone, Section)]
pub struct TechStack {
    #[env(with = password_hash_from_env)]
    password_hash: Option<[u8; 32]>,
}

impl fmt::Debug for TechStack {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // Never print the word or its digest.
        f.debug_struct("TechStack")
            .field("configured", &self.password_hash.is_some())
            .finish()
    }
}

impl TechStack {
    /// Whether a non-blank `TECH_STACK_PASSWORD` is configured.
    pub fn is_configured(&self) -> bool {
        self.password_hash.is_some()
    }

    /// Returns `true` when a password is configured and `submitted` folds to the same SHA-256 digest.
    ///
    /// Empty, whitespace-only and overly long submissions never match. Digest comparison runs in
    /// constant time.
    pub fn matches(&self, submitted: &str) -> bool {
        let Some(expected) = &self.password_hash else {
            return false;
        };
        let Some(actual) = hash_word(submitted) else {
            return false;
        };
        constant_time_eq(expected, &actual)
    }
}

/// Folds a word to Unicode NFC, lower case, with all Unicode whitespace removed.
pub fn fold_word(word: &str) -> String {
    word.nfc()
        .filter(|ch| !ch.is_whitespace())
        .flat_map(char::to_lowercase)
        .nfc()
        .collect()
}

/// Folds `word` and returns its SHA-256 digest, or `None` if it exceeds [`MAX_WORD_BYTES`] or
/// nothing remains after folding.
pub fn hash_word(word: &str) -> Option<[u8; 32]> {
    if word.len() > MAX_WORD_BYTES {
        return None;
    }
    let folded = fold_word(word);
    if folded.is_empty() {
        return None;
    }
    Some(Sha256::digest(folded.as_bytes()).into())
}

fn password_hash_from_env(env: &Env) -> Option<[u8; 32]> {
    let raw = env.get::<String>("TECH_STACK_PASSWORD")?;
    hash_word(&raw)
}

fn constant_time_eq(a: &[u8; 32], b: &[u8; 32]) -> bool {
    let mut diff = 0u8;
    for i in 0..32 {
        diff |= a[i] ^ b[i];
    }
    std::hint::black_box(diff) == 0
}
