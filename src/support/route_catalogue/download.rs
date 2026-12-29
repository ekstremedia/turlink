//! Fetching from Kartverket's download host: HTTPS to that host and path only, redirects followed by hand
//! and checked, bytes and time bounded, a failed transfer tried again from the start. The body goes to an
//! unlinked temporary file in a private directory, so it is gone when the handle is, however the run ends.

use std::fs::{self, File};
use std::io::{Seek, Write};
use std::os::unix::fs::DirBuilderExt;
use std::path::Path;
use std::time::Instant;

use laravel::http::client::{Client, reqwest};
use laravel::stream::StreamExt;
use sha2::{Digest as _, Sha256};

use super::{Failure, Limits, Reason};
use crate::support::hex;

pub const FEED_URL: &str = "https://nedlasting.geonorge.no/geonorge/ATOM-feeds/TurOgFriluftsruter_AtomFeedGML.xml";
pub const ARCHIVE_URL: &str = "https://nedlasting.geonorge.no/geonorge/Friluftsliv/TurOgFriluftsruter/GML/Friluftsliv_0000_Norge_25833_TurOgFriluftsruter_GML.zip";

const HOST: &str = "nedlasting.geonorge.no";
const PATH_PREFIX: &str = "/geonorge/";

/// The SHA-256 and the length of a stream of chunks, which is how a change of the publication is seen.
#[derive(Default)]
pub struct Digest {
    hasher: Sha256,
    bytes: u64,
}

impl Digest {
    pub fn update(&mut self, chunk: &[u8]) {
        self.hasher.update(chunk);
        self.bytes += chunk.len() as u64;
    }

    pub fn bytes(&self) -> u64 {
        self.bytes
    }

    /// The length and the digest in lower-case hex.
    pub fn finish(self) -> (u64, String) {
        (self.bytes, hex::encode(&self.hasher.finalize()))
    }
}

/// A fetched file, at its start.
#[derive(Debug)]
pub struct Download {
    pub file: File,
    pub bytes: u64,
    pub sha256: String,
    pub etag: Option<String>,
    pub last_modified: Option<String>,
}

/// What the server called the copy that is here already: with them it may answer that there is nothing new (304).
#[derive(Debug, Clone, Copy)]
pub struct Validators<'a> {
    pub etag: &'a str,
    pub last_modified: &'a str,
}

/// The client of a run. It follows no redirect by itself, and says nothing about the project.
pub fn client(limits: &Limits) -> Client {
    Client::new()
        .configure_transport(|transport| transport.redirect(reqwest::redirect::Policy::none()))
        .user_agent("route-catalogue-sync")
        .timeout(limits.idle_time)
}

/// Fetches `url`, at most `max_bytes` of it, into an unnamed file in `directory`. The whole of it, with
/// every retry, takes no longer than [`Limits::download_time`].
pub async fn fetch(
    client: &Client,
    url: &str,
    max_bytes: u64,
    directory: &Path,
    limits: &Limits,
) -> Result<Download, Failure> {
    // Nothing is named, so the server has nothing to say "not modified" about.
    fetch_since(client, url, None, max_bytes, directory, limits)
        .await?
        .ok_or_else(|| Reason::HttpStatus.into())
}

/// [`fetch`], unless the server says that what `since` names is still what it has: then `None`.
pub async fn fetch_since(
    client: &Client,
    url: &str,
    since: Option<Validators<'_>>,
    max_bytes: u64,
    directory: &Path,
    limits: &Limits,
) -> Result<Option<Download>, Failure> {
    make_private(directory)?;
    let deadline = Instant::now() + limits.download_time;

    let attempts = async {
        let mut attempt = 1;
        loop {
            match transfer(client, url, since, max_bytes, directory, limits, deadline).await {
                Err(failure) if attempt < limits.attempts && is_transient(&failure) => {
                    tokio::time::sleep(limits.retry_delay).await;
                    attempt += 1;
                }
                outcome => return outcome,
            }
        }
    };

    // The check after each chunk catches a slow body; this one catches a wait that never returns...
    tokio::time::timeout(limits.download_time, attempts)
        .await
        .unwrap_or_else(|_| Err(Reason::TimeLimit.into()))
}

/// One try, redirects included.
async fn transfer(
    client: &Client,
    url: &str,
    since: Option<Validators<'_>>,
    max_bytes: u64,
    directory: &Path,
    limits: &Limits,
    deadline: Instant,
) -> Result<Option<Download>, Failure> {
    let mut url = url.to_owned();

    for _ in 0..=limits.max_redirects {
        let mut request = client
            .get(&url)
            // The length that arrives is the file's, and no codec is run on it before it is checked.
            .header("accept-encoding", "identity");
        if let Some(since) = since {
            request = request
                .header("if-none-match", since.etag)
                .header("if-modified-since", since.last_modified);
        }
        let response = request
            .stream()
            .await
            .map_err(|_| Failure::from(Reason::RequestFailed))?;
        let status = response.status().as_u16();

        if matches!(status, 301 | 302 | 303 | 307 | 308) {
            url = redirect_target(&url, response.header("location"))?;
            continue;
        }
        if status == 304 && since.is_some() {
            return Ok(None);
        }
        if status != 200 {
            return Err(Failure {
                detail: Some(status.to_string()),
                ..Reason::HttpStatus.into()
            });
        }

        let announced = response
            .header("content-length")
            .and_then(|length| length.parse::<u64>().ok());
        if announced.is_some_and(|length| length > max_bytes) {
            return Err(Reason::FileTooLarge.into());
        }
        let etag = response.header("etag").map(str::to_owned);
        let last_modified = response.header("last-modified").map(str::to_owned);

        let mut file = tempfile::tempfile_in(directory)?;
        let mut digest = Digest::default();
        let mut chunks = response.chunks();

        while let Some(chunk) = chunks.next().await {
            let chunk = chunk.map_err(|_| Failure::from(Reason::DownloadTruncated))?;

            digest.update(&chunk);
            if digest.bytes() > max_bytes {
                return Err(Reason::FileTooLarge.into());
            }
            if Instant::now() > deadline {
                return Err(Reason::TimeLimit.into());
            }
            file.write_all(&chunk)?;
        }

        if announced.is_some_and(|length| length != digest.bytes()) {
            return Err(Reason::DownloadTruncated.into());
        }
        file.rewind()?;
        let (bytes, sha256) = digest.finish();

        return Ok(Some(Download {
            file,
            bytes,
            sha256,
            etag,
            last_modified,
        }));
    }

    Err(Reason::TooManyRedirects.into())
}

/// Where a redirect leads, if it stays on the download host, over HTTPS, under its data path.
fn redirect_target(from: &str, location: Option<&str>) -> Result<String, Failure> {
    let target = location
        .and_then(|location| reqwest::Url::parse(from).ok()?.join(location).ok())
        .filter(|target| {
            target.scheme() == "https"
                && target.host_str() == Some(HOST)
                && target.port().is_none()
                && target.username().is_empty()
                && target.password().is_none()
                && target.path().starts_with(PATH_PREFIX)
        })
        .ok_or(Reason::RedirectRefused)?;

    Ok(target.into())
}

/// Worth another try: the network or the server, not what we were sent.
fn is_transient(failure: &Failure) -> bool {
    match failure.reason {
        Reason::RequestFailed | Reason::DownloadTruncated => true,
        Reason::HttpStatus => failure
            .detail
            .as_deref()
            .is_some_and(|status| status == "429" || status.starts_with('5')),
        _ => false,
    }
}

/// Makes `directory`, if it is not there, for this user only. An existing one is left as it is, so a
/// mistaken `ROUTE_CATALOGUE_PATH` changes no one's permissions; the unnamed file in it is private (0600).
fn make_private(directory: &Path) -> Result<(), Failure> {
    fs::DirBuilder::new().recursive(true).mode(0o700).create(directory)?;

    Ok(())
}
