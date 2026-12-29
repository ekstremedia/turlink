//! The cache policy of the tile files (`GET /tiles/{name}`), set by the status of the answer.

use laravel::http::{Next, Request, Response, middleware};

/// A year, so that a browser never asks again: the version is part of the name, and a new build
/// gets a new name.
const IMMUTABLE: &str = "public, max-age=31536000, immutable";

/// A file whose name carries no version may be replaced under the same name, so it is revalidated.
const REVALIDATE: &str = "public, no-cache";

/// Tells browsers how long to keep a tile file: a year for a versioned name, a revalidation for any
/// other. Only an answer that carries the file (200, 206) or confirms the browser's copy (304) gets
/// the header: a 404, 412 or 416 must not be remembered for a year.
///
/// This is middleware, not a header on the handler's `File`, because the file is read after the
/// handler returns and a header set on it would go out with every status. Middleware runs outside
/// that step and sees the answer's real status.
#[middleware]
pub async fn keep_tiles(request: Request, next: Next) -> Response {
    let versioned = request.path().rsplit('/').next().is_some_and(is_versioned);
    let response = next.run(request).await;

    if !matches!(response.status().as_u16(), 200 | 206 | 304) {
        return response;
    }
    response.with_header("cache-control", if versioned { IMMUTABLE } else { REVALIDATE })
}

/// Whether the name ends in a `-YYYY-MM` version, as `basemap-2026-12.pmtiles` does.
fn is_versioned(name: &str) -> bool {
    let Some(stem) = name.strip_suffix(".pmtiles") else {
        return false;
    };
    let bytes = stem.as_bytes();
    let Some(version) = bytes.len().checked_sub(8).map(|start| &bytes[start..]) else {
        return false;
    };
    let month = &version[6..];

    version[0] == b'-'
        && version[1..5].iter().all(u8::is_ascii_digit)
        && version[5] == b'-'
        && matches!(month, [b'0', b'1'..=b'9'] | [b'1', b'0'..=b'2'])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_name_is_versioned_when_it_ends_in_a_year_and_month() {
        assert!(is_versioned("basemap-2026-12.pmtiles"));
        assert!(is_versioned("terrain-1999-01.pmtiles"));

        for name in [
            "basemap.pmtiles",
            "basemap-2026.pmtiles",
            "basemap-2026-13.pmtiles",
            "basemap-2026-00.pmtiles",
            "basemap-26-12.pmtiles",
            "basemap2026-12.pmtiles",
            "2026-12.pmtiles",
            "x.pmtiles",
        ] {
            assert!(!is_versioned(name), "{name:?} is not versioned");
        }
    }
}
