//! The application of a test whose code asks MET or NVE. The tests fake the client, and what a test forgets to fake
//! fails here: no test may reach either of them.

use laravel::foundation::ApplicationBuilder;
use laravel::http::client::{Client, reqwest};
use laravel::time::Timestamp;

/// The application with these variables in its environment, and every connection sent to a dead local proxy.
pub fn configure(envs: impl IntoIterator<Item = (&'static str, &'static str)>) -> ApplicationBuilder {
    app::testing::configure().with_envs(envs).with_services(|app| {
        // Port 9 is the discard service, which nothing here runs.
        app.instance(Client::new().configure_transport(|transport| {
            transport.proxy(reqwest::Proxy::all("http://127.0.0.1:9").expect("a proxy address"))
        }));
    })
}

/// The moment that `text` names.
pub fn time(text: &str) -> Timestamp {
    text.parse().expect("a timestamp")
}
