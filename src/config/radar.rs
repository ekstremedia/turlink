//! The precipitation radar on the map (`GET /api/radar`, `docs/app-api.md`, "The radar").

use laravel::config::Section;

/// The `RADAR_*` settings. Who asks MET is the weather's `YR_USER_AGENT`.
#[derive(Debug, Clone, Section)]
pub struct Radar {
    /// Off until `RADAR_ENABLED` says otherwise. While off, both routes are a `404` and nothing is asked of MET.
    #[env("RADAR_ENABLED", default = false)]
    pub enabled: bool,
}
