//! The map's own tile files: the basemap and the terrain, as versioned PMTiles archives.
//!
//! The browser reads a PMTiles archive with byte-range requests, a few kilobytes at a time. `File`
//! answers ranges, conditional requests (`ETag`, `Last-Modified`) and `HEAD`, so this handler only
//! decides which file may be sent. How long a browser may keep it is `keep_tiles`, the route's
//! middleware: it sees the status of the answer, which a header set here could not. In production a
//! web server can serve the same directory itself (`docs/map-tiles.md`); this route is the fallback
//! and what development and the tests use.

use std::path::{Path, PathBuf};

use laravel::config::Section;
use laravel::http::File;
use laravel::prelude::*;

use crate::config::tiles::Tiles;

/// Sends `{name}` from the tiles directory, or answers 404 for anything else.
///
/// No type is set here: `File` takes it from the extension, and PMTiles (which has no registered
/// type) comes out as `application/octet-stream`, as it does from every other host. Setting it on
/// the placeholder would also label the plain-text body of a 416.
pub async fn show(Params(name): Params<String>, tiles: Section<Tiles>) -> laravel::Result<File> {
    let root = laravel::config().app.base_path.join(&tiles.path);
    let path = locate(&root, &name).await.or_abort(404)?;

    Ok(File::new(path))
}

/// The real path of `name` in `root`, if it is a tile file that lives inside `root`.
///
/// The name check keeps separators, dots at the start and every odd character out; resolving both
/// paths then catches a symlink that leads out of the directory.
async fn locate(root: &Path, name: &str) -> Option<PathBuf> {
    if !is_tile_file_name(name) {
        return None;
    }
    let root = tokio::fs::canonicalize(root).await.ok()?;
    let path = tokio::fs::canonicalize(root.join(name)).await.ok()?;

    path.starts_with(&root).then_some(path)
}

/// A plain file name ending in `.pmtiles`: letters, digits, `.`, `-` and `_`, starting with a
/// letter or digit (so no `..`, no `.cache`, no hidden file), at most 100 bytes.
fn is_tile_file_name(name: &str) -> bool {
    let Some(stem) = name.strip_suffix(".pmtiles") else {
        return false;
    };

    name.len() <= 100
        && stem.starts_with(|c: char| c.is_ascii_alphanumeric())
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_plain_pmtiles_names_are_tile_files() {
        assert!(is_tile_file_name("basemap-2026-12.pmtiles"));
        assert!(is_tile_file_name("terrain_2026.12.pmtiles"));

        for name in [
            "",
            ".pmtiles",
            "a.png",
            "a.pmtiles.gz",
            "../a.pmtiles",
            "..pmtiles",
            ".hidden.pmtiles",
            "dir/a.pmtiles",
            "dir\\a.pmtiles",
            "a b.pmtiles",
            "a%2fb.pmtiles",
            "é.pmtiles",
            "a\0.pmtiles",
        ] {
            assert!(!is_tile_file_name(name), "{name:?} must be refused");
        }
        assert!(!is_tile_file_name(&format!("{}.pmtiles", "a".repeat(100))));
    }
}
