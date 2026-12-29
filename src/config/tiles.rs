//! Where TurLink's own map tiles live and where browsers fetch them from.
//!
//! The tile files are built by `make tiles` (`bin/build-tiles.sh`) and are too big for git. The
//! directory is configuration so production can keep them on another disk, and the public address
//! is configuration so a web server (nginx, Apache) or another host can answer for the app.

use laravel::config::Section;

/// The `TILES_*` settings; see `docs/map-tiles.md`.
#[derive(Debug, Clone, Section)]
pub struct Tiles {
    /// The directory of versioned `.pmtiles` files. A relative path starts at the application's
    /// base path. The tests point it at the committed fixture set.
    #[env("TILES_PATH", default = "storage/tiles")]
    pub path: String,

    /// The address the files are fetched from, with no trailing slash: a path on this host or a
    /// full URL. The `/gpx` page reads it (the `tilesUrl` prop of `gpx::show`) and the map puts it in
    /// front of the archive names (`resources/js/map/style.ts`), as `resources/map/style.mjs` does for
    /// the style file. The app itself answers on `/tiles` whatever this says, so a web server in
    /// front may take the address over without the app noticing.
    #[env("TILES_URL", default = "/tiles")]
    pub url: String,

    /// Operators enable the external imagery only after reviewing the provider and terms of use.
    #[env("SATELLITE_ENABLED", default = false)]
    pub satellite_enabled: bool,
}
