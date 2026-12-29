//! The danger warnings of the map (`GET /api/warnings`, `docs/app-api.md`, "Warnings").

use laravel::config::Section;

/// The `WARNINGS_*` settings.
#[derive(Debug, Clone, Section)]
pub struct Warnings {
    /// Off until `WARNINGS_ENABLED` says otherwise, so that nothing is asked of a source before a person has read
    /// its rules. While off, every warnings route is a `404`.
    #[env("WARNINGS_ENABLED", default = false)]
    pub enabled: bool,
}
