//! Same-origin upgrade gateway for the DEV server. It never proxies general HTTP or the publish API.

use std::time::Duration;

use hyper::{Request as Upgrade, client::conn::http1, upgrade};
use hyper_util::rt::TokioIo;
use laravel::axum::body::Body;
use laravel::http::{HeaderMap, Method, Request, Response, StatusCode, header};
use tokio::{io, net::TcpStream, time::timeout};

use crate::config::updates::broker;

/// Only the configured origin may open a transport. Private data still requires a session grant.
pub async fn show(mut request: Request) -> laravel::Result<Response> {
    let Some((port, key)) = broker() else {
        laravel::abort!(404)
    };
    let headers = request.headers();
    let Some(origin) = local_origin(headers, &laravel::config().app.url) else {
        laravel::abort!(403);
    };
    if request.method() != Method::GET {
        laravel::abort!(400);
    }
    if !headers
        .get(header::UPGRADE)
        .is_some_and(|value| value.as_bytes().eq_ignore_ascii_case(b"websocket"))
        || headers
            .get(header::SEC_WEBSOCKET_VERSION)
            .is_none_or(|version| version != "13")
    {
        laravel::abort!(400);
    }
    let Some(nonce) = headers.get(header::SEC_WEBSOCKET_KEY) else {
        laravel::abort!(400)
    };
    // Build a fresh request. Cookies, tokens, forwarded headers and the caller's target stay here.
    let handshake = Upgrade::get(format!("/app/{key}?protocol=7"))
        .header(header::HOST, format!("127.0.0.1:{port}"))
        .header(header::ORIGIN, origin)
        .header(header::CONNECTION, "Upgrade")
        .header(header::UPGRADE, "websocket")
        .header(header::SEC_WEBSOCKET_VERSION, "13")
        .header(header::SEC_WEBSOCKET_KEY, nonce)
        .body(Body::empty())?;
    let Some(browser) = request.extensions_mut().remove::<upgrade::OnUpgrade>() else {
        laravel::abort!(400)
    };
    let Ok(Some(mut reply)) = timeout(Duration::from_secs(3), connect(port, handshake)).await else {
        laravel::abort!(503);
    };
    let Some(accept) = reply.headers().get(header::SEC_WEBSOCKET_ACCEPT).cloned() else {
        laravel::abort!(503)
    };
    let upstream = upgrade::on(&mut reply);
    tokio::spawn(async move {
        if let Ok((browser, upstream)) = tokio::try_join!(browser, upstream) {
            let _ = io::copy_bidirectional(&mut TokioIo::new(browser), &mut TokioIo::new(upstream)).await;
        }
    });
    Ok(Response::new(StatusCode::SWITCHING_PROTOCOLS)
        .with_header(header::CONNECTION, "Upgrade")
        .with_header(header::UPGRADE, "websocket")
        .with_header(header::SEC_WEBSOCKET_ACCEPT, accept))
}

// Mark's handoff uses the IPv4 name. Both origins must match their own Host, on the configured port.
fn local_origin(headers: &HeaderMap, url: &str) -> Option<String> {
    let (name, port) = url.strip_prefix("http://")?.split_once(':')?;
    let names = ["localhost", "127.0.0.1"];
    if !names.contains(&name) || port.parse::<u16>().is_err() {
        return None;
    }
    let exact = |header: header::HeaderName, value: &str| {
        headers
            .get_all(header)
            .iter()
            .map(|v| v.as_bytes())
            .eq([value.as_bytes()])
    };
    for name in names {
        let host = format!("{name}:{port}");
        let origin = format!("http://{host}");
        if exact(header::HOST, &host) && exact(header::ORIGIN, &origin) {
            return Some(origin);
        }
    }
    None
}

async fn connect(port: u16, request: Upgrade<Body>) -> Option<hyper::Response<hyper::body::Incoming>> {
    let stream = TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, port)).await.ok()?;
    let (mut client, connection) = http1::handshake(TokioIo::new(stream)).await.ok()?;
    tokio::spawn(connection.with_upgrades());
    let reply = client.send_request(request).await.ok()?;
    (reply.status() == StatusCode::SWITCHING_PROTOCOLS).then_some(reply)
}
