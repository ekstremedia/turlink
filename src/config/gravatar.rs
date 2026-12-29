//! Control outbound Gravatar requests separately from serving pictures already saved here.

use laravel::config::Section;

/// The isolated browser suite disables the external service for its synthetic accounts.
#[derive(Debug, Clone, Section)]
pub struct Gravatar {
    /// Whether TurLink may look up a picture by email hash.
    #[env("GRAVATAR_LOOKUPS", default = false)]
    pub lookups: bool,
}
