//! The tool's service worker script, which makes the tool open without a network.

use laravel::http::File;

/// The worker, built by `npm run build:sw` (`vite.sw.config.ts`) into `public/build/`. It is answered here, at `/gpx-sw.js`,
/// and not from the build directory, for two reasons. A service worker may control only the paths under its own script's
/// directory, and the tool lives at `/rediger-kart`, `/nn/rediger-kart`, ... (and `/gpx`, ...): the script must be at the root. And a browser looks for a new
/// version by fetching the same address again, so the route sets `Cache-Control: no-cache` (`routes::pages`): a worker
/// kept for a year would be a tool that never updates. The file is not named by the request, so there is nothing to
/// traverse; until the front end has been built there is no file, and the answer is a 404.
pub async fn show() -> File {
    File::new("public/build/gpx-sw.js")
}
