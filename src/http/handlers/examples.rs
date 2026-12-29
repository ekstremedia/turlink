//! The example trip the tool offers as a way in without a file of your own.

use laravel::http::File;

/// The example trip behind the "try an example" button: a walk on Trollstien with times, heights, heart rate and
/// cadence. Its own route, and not the static copy in `public/`, so `routes::pages` can give it the cache policy a
/// static file lacks. The path is fixed; nothing of the request goes into it.
pub async fn show() -> File {
    File::new("public/examples/trollstien.gpx")
}
