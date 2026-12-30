//! The `smtp` mail transport (`src/support/smtp.rs`) and its settings (`src/config/mail.rs`), against a
//! small fake SMTP server in this file: a listener on a free local port that speaks enough of the
//! protocol (EHLO, AUTH PLAIN and LOGIN, MAIL FROM, RCPT TO, DATA, QUIT) to record what a client sends.
//!
//! The email is rendered by the framework (`mail::fake` captures the `Email` it would have sent) and
//! handed to the transport, so what arrives is what a real send would put on the wire. Every address is
//! made up. For TLS the fake server gets a certificate made for the test (`rcgen`), and the transport is told to trust
//! the authority that signed it (`SmtpTransport::trusting`, which no setting leads to): both modes deliver over a
//! verified connection, and a certificate of another authority, for another host or out of date is refused before a login
//! or a message is sent. The modes are not skipped either: a server that offers STARTTLS is asked for it (and hears
//! no `AUTH` or `MAIL` before the handshake), `tls` refuses a server that does not offer it, an unset
//! `MAIL_ENCRYPTION` does the same when a login is set, and `ssl` fails against a server that does not speak TLS.

#[path = "../database/migrations/2026_12_19_150000_repair_interim_friend_mail_schema.rs"]
mod repair_interim_friend_mail;
mod support;

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use app::config::mail::{Encryption, Smtp};
use app::support::smtp::SmtpTransport;
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use laravel::config::mail::MailerConfig;
use laravel::db;
use laravel::foundation::StartupError;
use laravel::mail::{self, Address, Email, Message, Transport};
use laravel::testing::prelude::*;
use rcgen::{BasicConstraints, CertificateParams, CertifiedIssuer, IsCa, KeyPair, KeyUsagePurpose, date_time_ymd};
use serde_json::json;
use support::people::{Mount, Site};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio_rustls::TlsAcceptor;
use tokio_rustls::rustls::ServerConfig;
use tokio_rustls::rustls::crypto::ring;
use tokio_rustls::rustls::pki_types::PrivatePkcs8KeyDer;

// ---------------------------------------------------------------------------------------------
// The fake server
// ---------------------------------------------------------------------------------------------

/// What one connection delivered.
#[derive(Debug, Default, Clone)]
struct Received {
    /// The login of `AUTH PLAIN` or `AUTH LOGIN`, if the client sent one.
    login: Option<(String, String)>,
    mail_from: String,
    rcpt_to: Vec<String>,
    /// The message as sent after `DATA`, headers and body.
    data: String,
    /// The conversation was encrypted.
    over_tls: bool,
}

/// How the fake server misbehaves.
#[derive(Debug, Default, Clone)]
struct Behaviour {
    /// Answers `RCPT TO` for this address with a permanent refusal.
    refuse: Option<&'static str>,
    /// One temporary refusal for the test destination.
    retry_once: Option<&'static str>,
    /// A temporary refusal for the test destination, every time.
    always_busy: Option<&'static str>,
    /// Accept and record the message, but close before its final acknowledgement.
    lose_receipt: Option<&'static str>,
    /// Pause one recipient reply until the test has withdrawn the request.
    rcpt_gate: Option<Arc<RecipientGate>>,
    /// Accepts the connection and never says a word.
    silent: bool,
    /// Says hello, then never answers again.
    stalls_after_greeting: bool,
    /// Lists `STARTTLS` among its extensions. When asked for it, it agrees and goes on over TLS with its
    /// `certificate`, or hangs up when it has none.
    offers_starttls: bool,
    /// Expects the handshake before the first word, as a server of implicit TLS does.
    implicit_tls: bool,
    /// What it proves itself with.
    certificate: Option<Arc<ServerConfig>>,
}

/// A connection, plain or encrypted.
trait Wire: AsyncRead + AsyncWrite + Send + Unpin {}
impl<T: AsyncRead + AsyncWrite + Send + Unpin> Wire for T {}

/// An authority that signs for the fake servers, valid from 2020 to 2049.
struct Authority(CertifiedIssuer<'static, KeyPair>);

impl Authority {
    fn new() -> Self {
        let mut params = CertificateParams::new(Vec::new()).unwrap();
        params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
        params.key_usages = vec![KeyUsagePurpose::KeyCertSign];
        params.not_before = date_time_ymd(2020, 1, 1);
        params.not_after = date_time_ymd(2049, 1, 1);

        Self(CertifiedIssuer::self_signed(params, KeyPair::generate().unwrap()).unwrap())
    }

    /// The certificate a client trusts it by.
    fn root(&self) -> Vec<u8> {
        self.0.der().to_vec()
    }

    /// The settings of a server that proves to be `host` until `year`.
    fn server(&self, host: &str, year: i32) -> Arc<ServerConfig> {
        let key = KeyPair::generate().unwrap();
        let mut params = CertificateParams::new(vec![host.to_owned()]).unwrap();
        params.not_before = date_time_ymd(2020, 1, 1);
        params.not_after = date_time_ymd(year, 1, 1);
        let certificate = params.signed_by(&key, &self.0).unwrap();

        #[expect(
            deprecated,
            reason = "ring is what lettre speaks here too; aws-lc would add a C library for a test"
        )]
        let provider = ring::default_provider();
        let config = ServerConfig::builder_with_provider(Arc::new(provider))
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(
                vec![certificate.der().clone()],
                PrivatePkcs8KeyDer::from(key.serialize_der()).into(),
            )
            .unwrap();
        Arc::new(config)
    }
}

#[derive(Debug, Default)]
struct RecipientGate {
    waiting: tokio::sync::Notify,
    release: tokio::sync::Notify,
}

/// What the server saw, across every connection.
#[derive(Debug, Default)]
struct Record {
    delivered: Vec<Received>,
    /// The first word of every command a client sent (`EHLO`, `STARTTLS`, `AUTH`, `MAIL`, ...), in order:
    /// what a client did even when the send failed before anything was delivered.
    commands: Vec<String>,
    retries: usize,
    reject_all: bool,
}

type Log = Arc<Mutex<Record>>;

struct FakeSmtp {
    port: u16,
    log: Log,
}

impl FakeSmtp {
    async fn start(behaviour: Behaviour) -> Self {
        Self::on(TcpListener::bind("127.0.0.1:0").await.unwrap(), behaviour)
    }

    fn on(listener: TcpListener, behaviour: Behaviour) -> Self {
        let log = Log::default();
        let port = listener.local_addr().unwrap().port();
        let record = Arc::clone(&log);

        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                tokio::spawn(serve(stream, behaviour.clone(), Arc::clone(&record)));
            }
        });

        Self { port, log }
    }

    fn delivered(&self) -> Vec<Received> {
        self.log.lock().unwrap().delivered.clone()
    }

    fn commands(&self) -> Vec<String> {
        self.log.lock().unwrap().commands.clone()
    }
}

/// One SMTP conversation. A dropped connection ends it quietly: the client is what is under test.
async fn serve(stream: TcpStream, behaviour: Behaviour, log: Log) {
    let _ = greet(stream, behaviour, log).await;
}

async fn greet(stream: TcpStream, behaviour: Behaviour, log: Log) -> std::io::Result<()> {
    let mut stream: Box<dyn Wire> = Box::new(stream);
    if behaviour.implicit_tls {
        stream = handshake(stream, &behaviour).await?;
    }
    if behaviour.silent {
        return std::future::pending().await;
    }
    stream.write_all(b"220 fake.test ESMTP ready\r\n").await?;
    let over_tls = behaviour.implicit_tls;

    conversation(stream, over_tls, behaviour, log).await
}

async fn handshake(stream: Box<dyn Wire>, behaviour: &Behaviour) -> std::io::Result<Box<dyn Wire>> {
    let certificate = behaviour.certificate.clone().ok_or(std::io::ErrorKind::NotFound)?;

    Ok(Box::new(TlsAcceptor::from(certificate).accept(stream).await?))
}

async fn conversation(stream: Box<dyn Wire>, over_tls: bool, behaviour: Behaviour, log: Log) -> std::io::Result<()> {
    let (reader, mut writer) = tokio::io::split(stream);
    let mut lines = BufReader::new(reader).lines();
    if behaviour.stalls_after_greeting {
        return std::future::pending().await;
    }

    let mut current = Received {
        over_tls,
        ..Received::default()
    };
    while let Some(line) = lines.next_line().await? {
        let command = line.to_ascii_uppercase();
        let verb = command.split([' ', ':']).next().unwrap_or_default().to_owned();
        log.lock().unwrap().commands.push(verb);
        let reply: &[u8] = if command.starts_with("EHLO") || command.starts_with("HELO") {
            if behaviour.offers_starttls && !over_tls {
                b"250-fake.test\r\n250-STARTTLS\r\n250-AUTH PLAIN LOGIN\r\n250 8BITMIME\r\n"
            } else {
                b"250-fake.test\r\n250-AUTH PLAIN LOGIN\r\n250 8BITMIME\r\n"
            }
        } else if command.starts_with("STARTTLS") && behaviour.offers_starttls && !over_tls {
            writer.write_all(b"220 2.0.0 ready to start TLS\r\n").await?;
            let stream = lines.into_inner().into_inner().unsplit(writer);
            let stream = handshake(stream, &behaviour).await?;
            // The client starts over with `EHLO`, without a new greeting.
            return Box::pin(conversation(stream, true, behaviour, log)).await;
        } else if let Some(argument) = command.strip_prefix("AUTH PLAIN") {
            let blob = if argument.trim().is_empty() {
                writer.write_all(b"334 \r\n").await?;
                lines.next_line().await?.unwrap_or_default()
            } else {
                line["AUTH PLAIN".len()..].trim().to_owned()
            };
            // The blob is `authzid NUL username NUL password`.
            let decoded = String::from_utf8(STANDARD.decode(blob).unwrap_or_default()).unwrap_or_default();
            let mut parts = decoded.split('\0').skip(1);
            current.login = Some((
                parts.next().unwrap_or_default().to_owned(),
                parts.next().unwrap_or_default().to_owned(),
            ));
            b"235 2.7.0 welcome\r\n"
        } else if command.starts_with("AUTH LOGIN") {
            writer.write_all(b"334 VXNlcm5hbWU6\r\n").await?;
            let username = decode(&lines.next_line().await?.unwrap_or_default());
            writer.write_all(b"334 UGFzc3dvcmQ6\r\n").await?;
            let password = decode(&lines.next_line().await?.unwrap_or_default());
            current.login = Some((username, password));
            b"235 2.7.0 welcome\r\n"
        } else if command.starts_with("MAIL FROM:") {
            current.mail_from = between_angle_brackets(&line);
            b"250 2.1.0 ok\r\n"
        } else if command.starts_with("RCPT TO:") {
            let recipient = between_angle_brackets(&line);
            if let Some(gate) = &behaviour.rcpt_gate {
                gate.waiting.notify_one();
                gate.release.notified().await;
            }
            let retry = if behaviour.retry_once == Some(recipient.as_str()) {
                let mut record = log.lock().unwrap();
                record.retries += 1;
                record.retries == 1
            } else {
                behaviour.always_busy == Some(recipient.as_str())
            };
            if behaviour.refuse == Some(recipient.as_str()) || log.lock().unwrap().reject_all {
                b"550 5.1.1 no such mailbox here\r\n"
            } else if retry {
                b"451 4.3.0 try again\r\n"
            } else {
                current.rcpt_to.push(recipient);
                b"250 2.1.5 ok\r\n"
            }
        } else if command.starts_with("DATA") {
            writer.write_all(b"354 end with a lone dot\r\n").await?;
            current.data.clear();
            loop {
                let Some(data_line) = lines.next_line().await? else {
                    return Ok(());
                };
                if data_line == "." {
                    break;
                }
                current.data.push_str(&data_line);
                current.data.push('\n');
            }
            log.lock().unwrap().delivered.push(current.clone());
            if behaviour
                .lose_receipt
                .is_some_and(|to| current.rcpt_to.iter().any(|address| address == to))
            {
                return Ok(());
            }
            b"250 2.0.0 queued as FAKE1\r\n"
        } else if command.starts_with("QUIT") {
            writer.write_all(b"221 2.0.0 bye\r\n").await?;
            return Ok(());
        } else if command.starts_with("RSET") || command.starts_with("NOOP") {
            b"250 2.0.0 ok\r\n"
        } else {
            b"502 5.5.2 command not recognised\r\n"
        };
        writer.write_all(reply).await?;
    }

    Ok(())
}

fn decode(encoded: &str) -> String {
    String::from_utf8(STANDARD.decode(encoded.trim()).unwrap_or_default()).unwrap_or_default()
}

fn between_angle_brackets(line: &str) -> String {
    let (_, rest) = line.split_once('<').unwrap_or_default();

    rest.split('>').next().unwrap_or_default().to_owned()
}

// ---------------------------------------------------------------------------------------------
// The mail under test
// ---------------------------------------------------------------------------------------------

/// The settings of a plain connection to the fake server, without a login. Timeouts are short so the
/// tests of a dead server stay quick.
fn plain(port: u16) -> Smtp {
    Smtp {
        host: Some("127.0.0.1".into()),
        port,
        encryption: Encryption::None,
        credentials: None,
        timeout: Duration::from_secs(2),
    }
}

/// An email as the framework renders it, with a blind copy so the envelope has something to show.
async fn email() -> Email {
    let fake = mail::fake();
    mail::to("mari@example.test")
        .cc("kari@example.test")
        .bcc("hidden@example.test")
        .send(
            Message::new()
                .from(Address::new("hello@example.test").with_name("TurLink"))
                .subject("Confirm your email")
                .text("Follow this link: https://example.test/confirm/abc123"),
        )
        .await
        .unwrap();

    let sent = fake.sent::<Message>();
    Email::clone(&sent[0])
}

async fn send(smtp: &Smtp) -> laravel::Result<()> {
    let email = email().await;

    SmtpTransport::new(smtp)?.send(&email).await.map(drop)
}

// ---------------------------------------------------------------------------------------------
// Delivery
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn a_message_arrives_with_its_sender_recipients_subject_and_body(_app: Application) -> laravel::Result<()> {
    let server = FakeSmtp::start(Behaviour::default()).await;

    send(&plain(server.port)).await?;

    let delivered = server.delivered();
    assert_eq!(delivered.len(), 1);
    let message = &delivered[0];
    assert_eq!(message.mail_from, "hello@example.test");
    // The blind copy is in the envelope and only there.
    assert_eq!(
        message.rcpt_to,
        ["mari@example.test", "kari@example.test", "hidden@example.test"]
    );
    assert!(message.data.contains("Subject: Confirm your email"), "{}", message.data);
    assert!(message.data.contains("\nTo: <mari@example.test>\n"), "{}", message.data);
    assert!(message.data.contains("\nCc: <kari@example.test>\n"), "{}", message.data);
    assert!(
        message.data.contains("From: \"TurLink\" <hello@example.test>"),
        "{}",
        message.data
    );
    assert!(
        message
            .data
            .contains("Follow this link: https://example.test/confirm/abc123"),
        "{}",
        message.data
    );
    assert!(!message.data.contains("hidden@example.test"), "{}", message.data);

    Ok(())
}

#[laravel::test]
async fn the_login_is_sent_only_when_a_username_is_set(_app: Application) -> laravel::Result<()> {
    let server = FakeSmtp::start(Behaviour::default()).await;
    let mut smtp = plain(server.port);
    smtp.credentials = Some(("turlink".into(), "s3cret-pass".into()));
    send(&smtp).await?;

    smtp.credentials = None;
    send(&smtp).await?;

    let delivered = server.delivered();
    assert_eq!(delivered.len(), 2);
    assert_eq!(delivered[0].login, Some(("turlink".into(), "s3cret-pass".into())));
    assert_eq!(delivered[1].login, None);

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Failure: an error, never a hang
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn a_refused_recipient_is_an_error_and_nothing_is_delivered(_app: Application) {
    let server = FakeSmtp::start(Behaviour {
        refuse: Some("kari@example.test"),
        ..Behaviour::default()
    })
    .await;

    let error = send(&plain(server.port))
        .await
        .expect_err("a refused recipient fails the send");

    assert!(error.to_string().contains("550"), "{error}");
    assert!(server.delivered().is_empty());
}

#[laravel::test]
async fn a_dead_port_is_an_error_at_once(_app: Application) {
    // A port that was free a moment ago and has nothing listening now.
    let dead = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = dead.local_addr().unwrap().port();
    drop(dead);

    let started = Instant::now();
    let error = send(&plain(port)).await.expect_err("nothing listens there");

    assert!(error.to_string().contains("Connection refused"), "{error}");
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "a refused connection is no wait"
    );
}

#[laravel::test]
async fn a_server_that_never_greets_times_out_instead_of_hanging(_app: Application) {
    let server = FakeSmtp::start(Behaviour {
        silent: true,
        ..Behaviour::default()
    })
    .await;
    let mut smtp = plain(server.port);
    smtp.timeout = Duration::from_millis(400);

    let started = Instant::now();
    let result = send(&smtp).await;

    assert!(result.is_err());
    assert!(
        started.elapsed() >= Duration::from_millis(300),
        "it waited for the server first"
    );
    assert!(started.elapsed() < Duration::from_secs(3), "and gave up in time");
}

#[laravel::test]
async fn a_server_that_stalls_after_greeting_times_out_too(_app: Application) {
    let server = FakeSmtp::start(Behaviour {
        stalls_after_greeting: true,
        ..Behaviour::default()
    })
    .await;
    let mut smtp = plain(server.port);
    smtp.timeout = Duration::from_millis(400);

    let started = Instant::now();
    let result = send(&smtp).await;

    assert!(result.is_err());
    assert!(started.elapsed() < Duration::from_secs(3));
}

// ---------------------------------------------------------------------------------------------
// Encryption modes never fall back to plain text
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn tls_refuses_a_server_that_does_not_offer_starttls(_app: Application) {
    let server = FakeSmtp::start(Behaviour::default()).await;
    let mut smtp = plain(server.port);
    smtp.encryption = Encryption::StartTls;
    // A login in the clear is what this must not do either.
    smtp.credentials = Some(("turlink".into(), "s3cret-pass".into()));

    let error = send(&smtp).await.expect_err("no STARTTLS, no mail");

    assert!(format!("{error:?}").contains("STARTTLS is not supported"), "{error:?}");
    assert!(server.delivered().is_empty());
}

/// The settings the `.env` of this port and these `MAIL_*` values would give: what an operator who left
/// `MAIL_ENCRYPTION` out, or wrote one of its spellings, ends up with.
fn from_env(port: u16, vars: &[(&str, &str)]) -> Smtp {
    let port = port.to_string();
    let env = laravel::config::Env::from_iter(
        [
            ("MAIL_HOST", "127.0.0.1"),
            ("MAIL_PORT", port.as_str()),
            ("MAIL_TIMEOUT", "2"),
        ]
        .into_iter()
        .chain(vars.iter().copied()),
    );
    let smtp = Smtp::from_env(&env, true);
    env.validate().expect("the settings are valid");

    smtp
}

/// `MAIL_ENCRYPTION` unset, empty or `null` (what Laravel's own `.env` files say) never means "no TLS":
/// the client asks for STARTTLS when the server lists it. The fake cannot finish the handshake (no
/// certificate the bundled roots trust), so the send fails there: the test pins that the client asked,
/// and that it sent neither a login nor the message before the connection was protected.
#[laravel::test]
async fn without_an_encryption_setting_starttls_is_used_when_the_server_offers_it(_app: Application) {
    for value in [None, Some(""), Some("null")] {
        for login in [false, true] {
            let server = FakeSmtp::start(Behaviour {
                offers_starttls: true,
                ..Behaviour::default()
            })
            .await;
            let mut vars = Vec::new();
            vars.extend(value.map(|value| ("MAIL_ENCRYPTION", value)));
            if login {
                vars.extend([("MAIL_USERNAME", "turlink"), ("MAIL_PASSWORD", "s3cret-pass")]);
            }

            let result = send(&from_env(server.port, &vars)).await;

            let commands = server.commands();
            assert!(result.is_err(), "{value:?} login={login}: the handshake cannot finish");
            assert!(
                commands.contains(&"STARTTLS".to_owned()),
                "{value:?} login={login}: {commands:?}"
            );
            assert!(
                !commands.iter().any(|verb| verb == "AUTH" || verb == "MAIL"),
                "{value:?} login={login}: nothing in the clear after the offer: {commands:?}"
            );
            assert!(server.delivered().is_empty());
        }
    }
}

/// Without a login nothing secret is at risk, so a server that offers no STARTTLS still gets the mail in
/// plain text (an unprotected relay on the same network is how SMTP has always worked).
#[laravel::test]
async fn without_an_encryption_setting_and_without_a_login_a_server_without_starttls_gets_plain_text(
    _app: Application,
) -> laravel::Result<()> {
    let server = FakeSmtp::start(Behaviour::default()).await;

    send(&from_env(server.port, &[("MAIL_ENCRYPTION", "null")])).await?;

    assert_eq!(server.delivered().len(), 1);
    assert_eq!(server.delivered()[0].login, None);

    Ok(())
}

/// The password is sent only over an encrypted connection: with a login set and no STARTTLS to be had,
/// the send fails before `AUTH`, as `tls` does, instead of putting `MAIL_PASSWORD` on the wire in the clear.
#[laravel::test]
async fn without_an_encryption_setting_a_login_is_never_sent_to_a_server_without_starttls(_app: Application) {
    for value in [None, Some(""), Some("null")] {
        let server = FakeSmtp::start(Behaviour::default()).await;
        let mut vars = vec![("MAIL_USERNAME", "turlink"), ("MAIL_PASSWORD", "s3cret-pass")];
        vars.extend(value.map(|value| ("MAIL_ENCRYPTION", value)));

        let error = send(&from_env(server.port, &vars))
            .await
            .expect_err("no encryption, no login, no mail");

        assert!(format!("{error:?}").contains("STARTTLS is not supported"), "{error:?}");
        assert!(
            !server.commands().contains(&"AUTH".to_owned()),
            "{:?}",
            server.commands()
        );
        assert!(server.delivered().is_empty());
    }
}

/// `MAIL_ENCRYPTION=none` is the explicit "plain on purpose" for a catcher on this machine or network
/// (the Docker stack's Mailpit): the login goes out, and STARTTLS is not even asked for.
#[laravel::test]
async fn none_is_plain_text_on_purpose_even_with_a_login(_app: Application) -> laravel::Result<()> {
    let server = FakeSmtp::start(Behaviour {
        offers_starttls: true,
        ..Behaviour::default()
    })
    .await;

    send(&from_env(
        server.port,
        &[
            ("MAIL_ENCRYPTION", "none"),
            ("MAIL_USERNAME", "turlink"),
            ("MAIL_PASSWORD", "s3cret-pass"),
        ],
    ))
    .await?;

    assert_eq!(server.delivered().len(), 1);
    assert_eq!(
        server.delivered()[0].login,
        Some(("turlink".into(), "s3cret-pass".into()))
    );
    assert!(!server.commands().contains(&"STARTTLS".to_owned()));

    Ok(())
}

#[laravel::test]
async fn tls_asks_for_starttls_and_sends_nothing_before_it(_app: Application) {
    let server = FakeSmtp::start(Behaviour {
        offers_starttls: true,
        ..Behaviour::default()
    })
    .await;

    let result = send(&from_env(
        server.port,
        &[
            ("MAIL_ENCRYPTION", "tls"),
            ("MAIL_USERNAME", "turlink"),
            ("MAIL_PASSWORD", "s3cret-pass"),
        ],
    ))
    .await;

    let commands = server.commands();
    assert!(result.is_err());
    assert!(commands.contains(&"STARTTLS".to_owned()), "{commands:?}");
    assert!(
        !commands.iter().any(|verb| verb == "AUTH" || verb == "MAIL"),
        "{commands:?}"
    );
}

/// Every way in to a TLS connection: how the settings ask for it, and what the server does.
const TLS_MODES: [(Encryption, bool); 4] = [
    (Encryption::StartTls, true),
    (Encryption::Opportunistic, true),
    (Encryption::Opportunistic, false),
    (Encryption::Implicit, true),
];

/// Settings for `encryption`, with a login or without one, and a server for them that proves itself with `certificate`.
async fn over_tls(encryption: Encryption, login: bool, certificate: Arc<ServerConfig>) -> (Smtp, FakeSmtp) {
    let implicit_tls = matches!(encryption, Encryption::Implicit);
    let server = FakeSmtp::start(Behaviour {
        implicit_tls,
        offers_starttls: !implicit_tls,
        certificate: Some(certificate),
        ..Behaviour::default()
    })
    .await;
    let smtp = Smtp {
        // The name the certificate has to be for.
        host: Some("localhost".into()),
        encryption,
        credentials: login.then(|| ("hello".into(), "secret".into())),
        ..plain(server.port)
    };

    (smtp, server)
}

#[laravel::test]
async fn both_tls_modes_deliver_to_a_server_whose_certificate_is_right(_app: Application) -> laravel::Result<()> {
    let authority = Authority::new();
    for (encryption, login) in TLS_MODES {
        let what = format!("{encryption:?}, login: {login}");
        let (smtp, server) = over_tls(encryption, login, authority.server("localhost", 2049)).await;

        SmtpTransport::trusting(&smtp, authority.root())?
            .send(&email().await)
            .await?;

        let delivered = server.delivered();
        assert_eq!(delivered.len(), 1, "{what}");
        assert!(delivered[0].over_tls, "{what}");
        assert_eq!(delivered[0].login.is_some(), login, "{what}");
        assert!(
            delivered[0].data.contains("https://example.test/confirm/abc123"),
            "{what}"
        );
    }

    Ok(())
}

#[laravel::test]
async fn a_server_that_cannot_prove_who_it_is_gets_no_login_and_no_message(_app: Application) -> laravel::Result<()> {
    let authority = Authority::new();
    let stranger = Authority::new();
    for (encryption, login) in TLS_MODES {
        for (wrong, certificate, root) in [
            (
                "signed by another",
                stranger.server("localhost", 2049),
                Some(authority.root()),
            ),
            (
                "for another host",
                authority.server("mail.example.test", 2049),
                Some(authority.root()),
            ),
            (
                "out of date",
                authority.server("localhost", 2021),
                Some(authority.root()),
            ),
            // What the application itself builds trusts the public roots only.
            ("of no public root", authority.server("localhost", 2049), None),
        ] {
            let what = format!("{encryption:?}, login: {login}, a certificate {wrong}");
            let (smtp, server) = over_tls(encryption, login, certificate).await;
            let transport = match root {
                Some(root) => SmtpTransport::trusting(&smtp, root)?,
                None => SmtpTransport::new(&smtp)?,
            };

            let refused = transport.send(&email().await).await.expect_err(&what);

            let reason = format!("{refused:?}").to_lowercase();
            assert!(reason.contains("certificate"), "{what}: {reason}");
            assert!(server.delivered().is_empty(), "{what}");
            let sent = server.commands();
            assert!(
                sent.iter().all(|verb| verb == "EHLO" || verb == "STARTTLS"),
                "{what}: {sent:?}"
            );
        }
    }

    Ok(())
}

#[laravel::test]
async fn ssl_fails_against_a_server_that_does_not_speak_tls(_app: Application) {
    let server = FakeSmtp::start(Behaviour::default()).await;
    let mut smtp = plain(server.port);
    smtp.encryption = Encryption::Implicit;

    assert!(send(&smtp).await.is_err());
    assert!(server.delivered().is_empty());
}

// ---------------------------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn a_mailer_without_a_host_names_the_variable(_app: Application) {
    let smtp = Smtp {
        host: None,
        ..plain(25)
    };

    let Err(error) = SmtpTransport::new(&smtp) else {
        panic!("no host, no transport");
    };

    assert!(error.to_string().contains("MAIL_HOST"), "{error}");
}

#[test]
fn smtp_as_the_default_mailer_without_a_host_stops_the_application_at_startup() {
    let Err(error) = app::testing::configure()
        .with_envs([("MAIL_MAILER", "smtp"), ("MAIL_HOST", "")])
        .try_create()
    else {
        panic!("the application should refuse to start");
    };

    assert!(matches!(error, StartupError::Env(_)), "{error}");
    assert!(error.to_string().contains("MAIL_HOST"), "{error}");
}

#[test]
fn a_bad_encryption_name_stops_the_application_at_startup_whatever_the_mailer() {
    let Err(error) = app::testing::configure()
        .with_envs([("MAIL_MAILER", "log"), ("MAIL_ENCRYPTION", "starttls")])
        .try_create()
    else {
        panic!("the application should refuse to start");
    };

    assert!(error.to_string().contains("MAIL_ENCRYPTION"), "{error}");
}

/// The listener the end-to-end test's application is configured for, bound when the application is built
/// and taken by the test: the application is made by a function that cannot be handed the port.
static END_TO_END: Mutex<Option<std::net::TcpListener>> = Mutex::new(None);

fn app_that_sends_over_smtp() -> Application {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let port = listener.local_addr().unwrap().port().to_string();
    *END_TO_END.lock().unwrap() = Some(listener);

    app::testing::configure()
        .with_envs([
            ("MAIL_MAILER", "smtp"),
            ("MAIL_HOST", "127.0.0.1"),
            ("MAIL_PORT", port.as_str()),
            ("MAIL_USERNAME", "turlink"),
            ("MAIL_PASSWORD", "any-password"),
            // Plain on purpose: a login over an unencrypted connection is only for this catcher.
            ("MAIL_ENCRYPTION", "none"),
            ("MAIL_TIMEOUT", "5"),
            ("MAIL_FROM_ADDRESS", "hello@example.test"),
            ("MAIL_FROM_NAME", "TurLink"),
        ])
        .create()
}

#[laravel::test(app = app_that_sends_over_smtp)]
async fn the_environment_alone_sends_a_real_email_over_smtp(_app: Application) -> laravel::Result<()> {
    let listener = END_TO_END
        .lock()
        .unwrap()
        .take()
        .expect("the application bound a listener");
    let server = FakeSmtp::on(TcpListener::from_std(listener)?, Behaviour::default());

    mail::to("test@example.test")
        .send(Message::new().subject("From the real mailer").text("Plain body"))
        .await?;

    let delivered = server.delivered();
    assert_eq!(delivered.len(), 1);
    assert_eq!(delivered[0].login, Some(("turlink".into(), "any-password".into())));
    assert_eq!(delivered[0].mail_from, "hello@example.test");
    assert_eq!(delivered[0].rcpt_to, ["test@example.test"]);
    assert!(delivered[0].data.contains("Subject: From the real mailer"));

    Ok(())
}

#[laravel::test]
async fn without_mail_settings_the_default_mailer_is_the_log(_app: Application) {
    assert_eq!(laravel::config().mail.default, "log");
}

static FRIEND_MAIL: Mutex<BTreeMap<u16, std::net::TcpListener>> = Mutex::new(BTreeMap::new());

fn friend_mail_app() -> Application {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let port = listener.local_addr().unwrap().port();
    FRIEND_MAIL.lock().unwrap().insert(port, listener);
    let port = port.to_string();

    app::testing::configure()
        .with_envs([
            ("APP_URL", "http://localhost:8159"),
            ("FRIEND_MAIL_DEMO", "true"),
            ("FRIEND_MAIL_TEST_CATCHER", "true"),
            ("MAIL_MAILER", "smtp"),
            ("MAIL_HOST", "127.0.0.1"),
            ("MAIL_PORT", &port),
            ("MAIL_ENCRYPTION", "none"),
            ("MAIL_USERNAME", ""),
            ("MAIL_TIMEOUT", "1"),
            ("MAIL_FROM_ADDRESS", "ordinary_sender@example.test"),
        ])
        .create()
}

fn friend_catcher(behaviour: Behaviour) -> laravel::Result<FakeSmtp> {
    let config = laravel::config();
    let Some(MailerConfig::Custom(mailer)) = config.mail.mailers.get("smtp") else {
        panic!("test needs SMTP")
    };
    let smtp = laravel::config::DriverSettings::downcast::<Smtp>(mailer.settings.as_ref(), "test SMTP")?;
    let listener = FRIEND_MAIL.lock().unwrap().remove(&smtp.port).unwrap();
    Ok(FakeSmtp::on(TcpListener::from_std(listener)?, behaviour))
}

#[laravel::test(app = friend_mail_app)]
async fn friend_mail_queues_only_current_events_and_keeps_smtp_outcomes_safe(app: Application) -> laravel::Result<()> {
    let catcher = friend_catcher(Behaviour {
        retry_once: Some("invitation@turlink.invalid"),
        lose_receipt: Some("acceptance@turlink.invalid"),
        ..Behaviour::default()
    })?;
    let web = Site::on(&app, Mount::Account);
    let sender = web.person("demo_sender").await?;
    let recipient = web.person("demo_recipient").await?;
    let other = web.person("demo_other").await?;
    let sender_num = sender.id();
    let sender_id = sender_num.to_string();
    let recipient_id = recipient.id();

    // The web sign-in sets the language. Keep its independent security alert out of the demo catcher.
    let login_mail = laravel::mail::fake();
    app.post("/en/login")
        .json(json!({"email":recipient.user.email,"password":support::people::test_password()}))
        .await
        .assert_redirect_to("/en/profile");
    login_mail.assert_queued_times::<app::mail::SecurityMail>(1);
    drop(login_mail);
    let rollback = db::transaction(async |_| {
        db::query!(
            "INSERT INTO friendships(requester_id,addressee_id,created_at,updated_at)
             VALUES ({recipient_id},{sender_num},now(),now())"
        )
        .statement()
        .await?;
        Err::<(), _>(laravel::Error::msg("synthetic rollback"))
    })
    .await;
    assert!(rollback.unwrap_err().to_string().contains("synthetic rollback"));
    app.tick("friend-mail").await?;
    assert_eq!(mail_count().await?, 0);

    let invitation = "/account/friend-invitation/es";
    app.get(invitation).await.assert_status(401);
    app.post(invitation).acting_as(&sender.user).await.assert_status(412);
    app.post(invitation)
        .acting_as(&sender.user)
        .header("x-expected-account", other.id().to_string())
        .await
        .assert_status(412)
        .assert_header("x-account-mismatch", "1");
    let json_body = app
        .post(invitation)
        .acting_as(&sender.user)
        .header("x-expected-account", &sender_id)
        .json(json!({"email":"disallowed@example.test"}))
        .await;
    json_body.assert_status(422);
    assert_eq!(json_body.json()["errors"]["body"], json!(["api.error.invalid"]));
    let multipart = app
        .post(invitation)
        .acting_as(&sender.user)
        .header("x-expected-account", &sender_id)
        .header("content-type", "multipart/form-data; boundary=sample")
        .body("--sample\r\nContent-Disposition: form-data; name=to\r\n\r\ndisallowed@example.test\r\n--sample--\r\n")
        .await;
    multipart.assert_status(422);
    assert_eq!(multipart.json()["errors"]["body"], json!(["api.error.invalid"]));
    let query = app
        .post(format!("{invitation}?to=disallowed@example.test"))
        .acting_as(&sender.user)
        .header("x-expected-account", &sender_id)
        .await;
    query.assert_status(422);
    assert_eq!(query.json()["errors"]["query"], json!(["api.error.invalid"]));

    let preview = app.get(invitation).acting_as(&sender.user).await;
    preview
        .assert_ok()
        .assert_header_contains("cache-control", "private, no-store");
    assert_eq!(preview.json()["status"], "ready");
    assert_eq!(preview.json()["to"], "invitation@turlink.invalid");
    assert_eq!(preview.json()["subject"], "Prueba TurLink");
    assert!(
        preview.json()["body"]
            .as_str()
            .unwrap()
            .ends_with("https://turlink.no/es")
    );
    assert_eq!(mail_count().await?, 0);

    for path in [invitation, "/account/friend-invitation/en"] {
        let result = app
            .post(path)
            .acting_as(&sender.user)
            .header("x-expected-account", &sender_id)
            .await;
        result.assert_status(202);
        assert_eq!(result.json()["status"], "queued");
        assert_eq!(result.json()["subject"], "Prueba TurLink");
    }
    assert_eq!(mail_count().await?, 1);
    assert_eq!(
        app.get(invitation).acting_as(&other.user).await.json()["status"],
        "ready"
    );
    assert!(catcher.commands().is_empty());
    app.tick("friend-mail").await?;
    assert!(catcher.delivered().is_empty());
    assert_eq!(delivery_state("invitation").await?, "queued");
    assert_eq!(catcher.log.lock().unwrap().retries, 1);
    assert_eq!(
        app.get(invitation).acting_as(&sender.user).await.json()["status"],
        "queued"
    );
    db::query!(
        "UPDATE friend_mail_deliveries SET created_at=clock_timestamp()-interval '2 hours' WHERE kind='invitation'"
    )
    .statement()
    .await?;
    make_due().await?;
    app.tick("friend-mail").await?;
    assert_eq!(delivery_state("invitation").await?, "sent");
    assert_eq!(
        app.get(invitation).acting_as(&sender.user).await.json()["status"],
        "sent"
    );
    let repeat = app
        .post(invitation)
        .acting_as(&sender.user)
        .header("x-expected-account", &sender_id)
        .await;
    assert_eq!(repeat.json()["status"], "sent");
    assert_eq!(catcher.delivered().len(), 1);

    // A cancelled request and a request superseded by a crossed request must both be suppressed.
    let asked = web
        .post(&sender, "/friends", json!({"username":other.username()}))
        .await;
    asked.assert_status(201);
    let pair = asked.json()["friendship"]["id"].as_u64().unwrap();
    web.delete(&sender, &format!("/friends/{pair}"))
        .await
        .assert_status(204);
    app.tick("friend-mail").await?;
    assert_eq!(mail_count().await?, 1);

    let asked = web
        .post(&sender, "/friends", json!({"username":recipient.username()}))
        .await;
    asked.assert_status(201);
    app.tick("friend-mail").await?;
    assert_eq!(delivery_state("request").await?, "sent");
    let pair = asked.json()["friendship"]["id"].as_u64().unwrap();
    web.post(&recipient, &format!("/friends/{pair}/accept"), json!({}))
        .await
        .assert_ok();
    app.tick("friend-mail").await?;
    assert_eq!(delivery_state("accepted").await?, "uncertain");
    make_due().await?;
    app.tick("friend-mail").await?;
    assert_eq!(delivery_state("accepted").await?, "uncertain");
    assert_eq!(
        web.get(&sender, "/friends").await.json()["friendships"][0]["state"],
        "accepted"
    );

    let messages = catcher.delivered();
    assert_eq!(messages.len(), 3);
    let ids = db::query!("SELECT message_id FROM friend_mail_deliveries ORDER BY id")
        .select_as::<laravel::str::Uuid>()
        .await?;
    assert_eq!(ids.len(), 3);
    for (message, id) in messages.iter().zip(ids) {
        let expected = format!("X-TurLink-Delivery: {id}");
        assert!(message.data.lines().any(|line| line.eq_ignore_ascii_case(&expected)));
    }
    for (message, to) in messages.iter().zip(["invitation", "request", "acceptance"]) {
        assert_eq!(message.rcpt_to, [format!("{to}@turlink.invalid")]);
        assert_eq!(message.mail_from, "demo@turlink.invalid");
        assert_eq!(message.login, None);
        assert!(!message.data.contains("@example.com"));
        assert!(!message.data.contains("ordinary_sender"));
        assert!(!message.data.contains("demo_sender"));
        assert!(!message.data.contains("demo_recipient"));
    }
    assert!(messages[0].data.contains("Subject: Prueba TurLink"));
    assert!(messages[0].data.contains("https://turlink.no/es"));
    assert!(messages[1].data.contains("Subject: New friend request on TurLink"));
    assert!(messages[1].data.contains("http://localhost:8159/en/friends"));
    assert!(messages[2].data.contains("http://localhost:8159/friends"));

    let api = Site::on(&app, Mount::Api);
    api.post(&sender, "/friends", json!({"username":other.username()}))
        .await
        .assert_status(201);
    api.post(&other, "/friends", json!({"username":sender.username()}))
        .await
        .assert_status(201);
    catcher.log.lock().unwrap().reject_all = true;
    app.tick("friend-mail").await?;
    assert_eq!(delivery_state("request").await?, "sent");
    assert_eq!(delivery_state("accepted").await?, "failed");
    assert_eq!(
        web.get(&other, "/friends").await.json()["friendships"][0]["state"],
        "accepted"
    );
    assert_eq!(catcher.delivered().len(), 3);

    // A recorded claim with no receipt after a worker crash cannot be replayed automatically.
    let third = web.person("demo_crashed").await?;
    web.post(&third, "/friends", json!({"username":other.username()}))
        .await
        .assert_status(201);
    db::query!(
        "UPDATE friend_mail_deliveries SET state='sending',created_at=clock_timestamp()-interval '2 hour',
           due=clock_timestamp() WHERE kind='invitation'"
    )
    .statement()
    .await?;
    app.tick("friend-mail").await?;
    assert_eq!(delivery_state("invitation").await?, "uncertain");
    let repeat = app
        .post("/account/friend-invitation/en")
        .acting_as(&sender.user)
        .header("x-expected-account", &sender_id)
        .await;
    assert_eq!(repeat.json()["status"], "uncertain");
    assert_eq!(repeat.json()["subject"], "Prueba TurLink");
    assert_eq!(
        app.get(invitation).acting_as(&sender.user).await.json()["status"],
        "uncertain"
    );
    assert_eq!(catcher.delivered().len(), 3);

    let mut throttled = false;
    for _ in 0..10 {
        if app
            .post(invitation)
            .acting_as(&sender.user)
            .header("x-expected-account", &sender_id)
            .await
            .status()
            == 429
        {
            throttled = true;
            break;
        }
    }
    assert!(throttled);
    assert_eq!(
        app.get(invitation).acting_as(&other.user).await.json()["status"],
        "ready"
    );
    Ok(())
}

async fn mail_count() -> laravel::Result<i64> {
    Ok(db::query!("SELECT count(*) FROM friend_mail_deliveries")
        .select_one_as::<i64>()
        .await?
        .unwrap())
}

async fn delivery_state(kind: &str) -> laravel::Result<String> {
    Ok(
        db::query!("SELECT state FROM friend_mail_deliveries WHERE kind={kind} ORDER BY id DESC LIMIT 1")
            .select_one_as::<String>()
            .await?
            .unwrap(),
    )
}

async fn make_due() -> laravel::Result<()> {
    db::query!("UPDATE friend_mail_deliveries SET due=clock_timestamp() WHERE state IN ('queued','uncertain')")
        .statement()
        .await?;
    Ok(())
}

fn disabled_friend_mail_app() -> Application {
    app::testing::configure()
        .with_envs([
            ("APP_ENV", "testing"),
            ("APP_URL", "http://localhost:8159"),
            ("FRIEND_MAIL_DEMO", "true"),
            ("MAIL_MAILER", "smtp"),
            ("MAIL_HOST", "unsafe-relay.example.test"),
            ("MAIL_ENCRYPTION", "none"),
            ("MAIL_USERNAME", ""),
        ])
        .create()
}

#[laravel::test(app = disabled_friend_mail_app)]
async fn disabled_catcher_cannot_preview_queue_or_execute_friend_mail(app: Application) -> laravel::Result<()> {
    let queue = laravel::queue::fake();
    let web = Site::on(&app, Mount::Account);
    let sender = web.person("prod_sender").await?;
    let recipient = web.person("prod_recipient").await?;
    app.get("/account/friend-invitation/en")
        .acting_as(&sender.user)
        .await
        .assert_status(404);
    app.post("/account/friend-invitation/en")
        .acting_as(&sender.user)
        .header("x-expected-account", sender.id().to_string())
        .await
        .assert_status(404);
    app.get("/en/friends")
        .acting_as(&sender.user)
        .await
        .assert_ok()
        .assert_dont_see("friends_invite.open");
    app.get("/en/map/friends-texts")
        .await
        .assert_ok()
        .assert_dont_see("friends_invite.open");
    web.post(&sender, "/friends", json!({"username":recipient.username()}))
        .await
        .assert_status(201);
    queue.assert_not_pushed::<app::account_mail::SendAccountNotice>();
    assert_eq!(mail_count().await?, 0);
    assert_eq!(
        db::query!("SELECT mail_pending FROM social_activity WHERE kind='request'")
            .select_one_as::<bool>()
            .await?,
        Some(false)
    );
    // Even a row left behind by an enabled process is never claimed by this worker.
    let sender_id = sender.id();
    db::query!("INSERT INTO friend_mail_deliveries(recipient,kind,locale) VALUES ({sender_id},'invitation','nb')")
        .statement()
        .await?;
    app.tick("friend-mail").await?;
    assert_eq!(delivery_state("invitation").await?, "queued");
    Ok(())
}

#[laravel::test(app = friend_mail_app)]
async fn friend_mail_recovers_after_the_delivery_insert_and_pre_send_lookup_fail(
    app: Application,
) -> laravel::Result<()> {
    let catcher = friend_catcher(Behaviour::default())?;
    let web = Site::on(&app, Mount::Account);
    let sender = web.person("queue_sender").await?;
    let recipient = web.person("queue_recipient").await?;

    db::query!(
        "CREATE FUNCTION refuse_demo_insert() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN RAISE EXCEPTION 'synthetic mail staging failure'; END $$"
    )
    .statement()
    .await?;
    db::query!(
        "CREATE TRIGGER refuse_demo_insert BEFORE INSERT ON friend_mail_deliveries
                FOR EACH ROW EXECUTE FUNCTION refuse_demo_insert()"
    )
    .statement()
    .await?;

    web.post(&sender, "/friends", json!({"username":recipient.username()}))
        .await
        .assert_status(201);
    assert_eq!(mail_count().await?, 0);
    assert!(db::transaction(async |_| app.tick("friend-mail").await).await.is_err());
    assert_eq!(
        db::query!("SELECT count(*) FROM social_activity WHERE mail_pending")
            .select_one_as::<i64>()
            .await?,
        Some(1)
    );
    assert_eq!(
        web.get(&recipient, "/friends").await.json()["friendships"][0]["state"],
        "pending"
    );
    db::query!("DROP TRIGGER refuse_demo_insert ON friend_mail_deliveries")
        .statement()
        .await?;

    db::query!("ALTER FUNCTION activity_for(bigint,bigint,bigint) RENAME TO hidden_fixture_activity")
        .statement()
        .await?;
    app.tick("friend-mail").await?;
    assert_eq!(delivery_state("request").await?, "queued");
    assert!(!catcher.commands().iter().any(|cmd| cmd == "MAIL"));
    assert_eq!(
        db::query!("SELECT count(*) FROM social_activity WHERE mail_pending")
            .select_one_as::<i64>()
            .await?,
        Some(0)
    );
    make_due().await?;
    db::query!("ALTER FUNCTION hidden_fixture_activity(bigint,bigint,bigint) RENAME TO activity_for")
        .statement()
        .await?;
    app.tick("friend-mail").await?;
    app.tick("friend-mail").await?;
    assert_eq!(delivery_state("request").await?, "sent");
    assert_eq!(catcher.delivered().len(), 1);
    Ok(())
}

#[laravel::test(app = friend_mail_app)]
async fn friend_mail_rechecks_after_a_stalled_rcpt_without_sending_a_withdrawn_message(
    app: Application,
) -> laravel::Result<()> {
    let gate = Arc::new(RecipientGate::default());
    let catcher = friend_catcher(Behaviour {
        rcpt_gate: Some(Arc::clone(&gate)),
        ..Behaviour::default()
    })?;
    let web = Site::on(&app, Mount::Account);
    let sender = web.person("stalled_sender").await?;
    let recipient = web.person("stalled_peer").await?;
    let pending = web
        .post(&sender, "/friends", json!({"username":recipient.username()}))
        .await;
    pending.assert_status(201);
    let pair = pending.json()["friendship"]["id"].as_u64().unwrap();
    let (delivery, cancelled) = tokio::join!(app.tick("friend-mail"), async {
        tokio::time::timeout(Duration::from_secs(5), gate.waiting.notified())
            .await
            .unwrap();
        let reply = web.delete(&sender, &format!("/friends/{pair}")).await;
        gate.release.notify_one();
        reply
    });
    cancelled.assert_status(204);
    delivery?;
    assert_eq!(delivery_state("request").await?, "suppressed");
    assert!(catcher.commands().iter().any(|cmd| cmd == "RCPT"));
    assert!(catcher.delivered().is_empty());
    Ok(())
}

/// Mail queued before a ban stops at the delivery guard, before the recipient is named to the server.
#[laravel::test(app = friend_mail_app)]
async fn friend_mail_to_a_banned_account_is_suppressed(app: Application) -> laravel::Result<()> {
    let catcher = friend_catcher(Behaviour::default())?;
    let web = Site::on(&app, Mount::Account);
    let sender = web.person("banned_sender").await?;
    let recipient = web.person("banned_peer").await?;
    web.befriend(&sender, &recipient).await;
    let id = sender.id();
    db::query!("UPDATE users SET banned_at = now() WHERE id = {id}")
        .update()
        .await?;

    app.tick("friend-mail").await?;

    assert_eq!(delivery_state("accepted").await?, "suppressed");
    assert!(catcher.delivered().is_empty());
    Ok(())
}

#[laravel::test(app = friend_mail_app)]
async fn friend_mail_suppresses_pending_acceptances_after_remove_block_and_deletion(
    app: Application,
) -> laravel::Result<()> {
    let catcher = friend_catcher(Behaviour::default())?;
    let web = Site::on(&app, Mount::Account);
    let api = Site::on(&app, Mount::Api);
    let sender = web.person("retired_sender").await?;

    for action in ["remove", "block", "delete", "share"] {
        let peer = web.person(&format!("peer_{action}")).await?;
        let pair = web.befriend(&sender, &peer).await;
        if action == "share" {
            let trip = web.ended_walk(&sender, 20).await;
            web.post(&sender, &format!("/trips/{trip}/shares"), json!({"kind":"all_friends"}))
                .await
                .assert_status(201);
            assert_eq!(
                db::query!("SELECT count(*) FROM social_activity WHERE kind='share' AND mail_pending")
                    .select_one_as::<i64>()
                    .await?,
                Some(0)
            );
            app.tick("friend-mail").await?;
            assert_eq!(catcher.delivered().len(), 1);
            assert_eq!(catcher.delivered()[0].rcpt_to, ["acceptance@turlink.invalid"]);
            continue;
        }
        // A staged acceptance may wait in the queue before its relationship is withdrawn.
        db::query!(
            "INSERT INTO friend_mail_deliveries(recipient,event_id,kind)
             SELECT recipients[1],id,kind FROM social_activity WHERE relationship={pair} AND kind='accepted'"
        )
        .statement()
        .await?;
        match action {
            "remove" => web
                .delete(&sender, &format!("/friends/{pair}"))
                .await
                .assert_status(204),
            "block" => web
                .post(&peer, "/blocks", json!({"username":sender.username()}))
                .await
                .assert_status(201),
            "delete" => api
                .send(
                    Some(&peer),
                    support::people::Method::Delete,
                    "/me",
                    Some(json!({"password": support::people::test_password()})),
                )
                .await
                .assert_status(204),
            _ => unreachable!(),
        };
        app.tick("friend-mail").await?;
        assert_eq!(delivery_state("accepted").await?, "suppressed");
        assert!(catcher.commands().is_empty());
    }
    assert_eq!(mail_count().await?, 4);
    Ok(())
}

#[laravel::test(app = friend_mail_app)]
async fn a_delayed_failed_invitation_keeps_its_receipt_window(app: Application) -> laravel::Result<()> {
    let catcher = friend_catcher(Behaviour {
        refuse: Some("invitation@turlink.invalid"),
        ..Behaviour::default()
    })?;
    let web = Site::on(&app, Mount::Account);
    let sender = web.person("demo_delayed").await?;
    let invite = "/account/friend-invitation/es";
    let send = || {
        app.post(invite)
            .acting_as(&sender.user)
            .header("x-expected-account", sender.id().to_string())
    };
    assert_eq!(send().await.json()["status"], "queued");
    db::query!("UPDATE friend_mail_deliveries SET created_at=clock_timestamp()-interval '2 hours'")
        .statement()
        .await?;
    app.tick("friend-mail").await?;
    assert_eq!(send().await.json()["status"], "failed");
    assert_eq!(app.get(invite).acting_as(&sender.user).await.json()["status"], "failed");
    assert_eq!(catcher.commands().iter().filter(|cmd| *cmd == "RCPT").count(), 1);
    assert!(catcher.delivered().is_empty());

    let before = db::query!("SELECT message_id FROM friend_mail_deliveries")
        .select_one_as::<laravel::str::Uuid>()
        .await?;
    db::query!("UPDATE friend_mail_deliveries SET completed_at=clock_timestamp()-interval '1 hour 1 second'")
        .statement()
        .await?;
    assert_eq!(app.get(invite).acting_as(&sender.user).await.json()["status"], "ready");
    assert_eq!(send().await.json()["status"], "queued");
    let after = db::query!("SELECT message_id FROM friend_mail_deliveries")
        .select_one_as::<laravel::str::Uuid>()
        .await?;
    assert_ne!(before, after);
    Ok(())
}

/// The hour an invitation's result is kept runs out while the next one is being sent. The answer and what was done must
/// agree: kept and still told, or replaced and queued. It must not say `ready` for one that was not sent.
#[laravel::test(app = friend_mail_app)]
async fn an_invitation_sent_as_the_window_closes_gets_one_answer(app: Application) -> laravel::Result<()> {
    let web = Site::on(&app, Mount::Account);
    let sender = web.person("demo_boundary").await?;
    let sender_id = sender.id();
    let invite = "/account/friend-invitation/es";
    db::query!(
        "CREATE FUNCTION wait_out_the_window() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
             PERFORM pg_sleep(GREATEST(0,extract(epoch FROM (SELECT completed_at FROM friend_mail_deliveries)
                                       +interval '1 hour 50 milliseconds'-clock_timestamp())));
             RETURN NEW;
         END $$"
    )
    .statement()
    .await?;
    db::query!(
        "INSERT INTO friend_mail_deliveries(recipient,kind,locale,state,completed_at)
         VALUES ({sender_id},'invitation','es','sent',clock_timestamp()-interval '1 hour'+interval '1.5 seconds')"
    )
    .insert()
    .await?;
    db::query!(
        "CREATE TRIGGER wait_out_the_window BEFORE INSERT ON friend_mail_deliveries
         FOR EACH ROW EXECUTE FUNCTION wait_out_the_window()"
    )
    .statement()
    .await?;
    let send = || {
        app.post(invite)
            .acting_as(&sender.user)
            .header("x-expected-account", sender_id.to_string())
    };

    assert_eq!(
        send().await.json()["status"],
        "sent",
        "the window was open when it was sent"
    );
    assert_eq!(delivery_state("invitation").await?, "sent");
    assert_eq!(app.get(invite).acting_as(&sender.user).await.json()["status"], "ready");
    assert_eq!(send().await.json()["status"], "queued");
    Ok(())
}

#[laravel::test(app = friend_mail_app)]
async fn three_temporary_refusals_fail_a_delivery_and_it_is_not_tried_again(app: Application) -> laravel::Result<()> {
    let catcher = friend_catcher(Behaviour {
        always_busy: Some("invitation@turlink.invalid"),
        ..Behaviour::default()
    })?;
    let sender = Site::on(&app, Mount::Account).person("demo_busy").await?;
    let invite = "/account/friend-invitation/es";
    app.post(invite)
        .acting_as(&sender.user)
        .header("x-expected-account", sender.id().to_string())
        .await
        .assert_status(202);
    let tries = || catcher.commands().iter().filter(|verb| *verb == "RCPT").count() as i64;

    for (attempt, state) in [(1_i64, "queued"), (2, "queued"), (3, "failed")] {
        app.tick("friend-mail").await?;
        assert_eq!(delivery_state("invitation").await?, state, "attempt {attempt}");
        assert_eq!(tries(), attempt);
        // Each refusal waits longer than the one before: 5, 25 and 125 seconds.
        let wait = 5_i64.pow(u32::try_from(attempt).unwrap());
        assert_eq!(
            db::query!(
                "SELECT attempts={attempt} AND due>clock_timestamp()+({wait}-3)*interval '1 second'
                    AND due<=clock_timestamp()+{wait}*interval '1 second' FROM friend_mail_deliveries"
            )
            .scalar::<bool>()
            .await?,
            Some(true),
            "attempt {attempt}"
        );
        db::query!("UPDATE friend_mail_deliveries SET due=clock_timestamp()")
            .update()
            .await?;
    }
    app.tick("friend-mail").await?;

    assert_eq!(tries(), 3);
    assert_eq!(delivery_state("invitation").await?, "failed");
    assert_eq!(app.get(invite).acting_as(&sender.user).await.json()["status"], "failed");
    assert!(catcher.delivered().is_empty());
    Ok(())
}

#[laravel::test]
async fn the_interim_mail_repair_is_a_no_op_on_a_fresh_schema(app: Application) -> laravel::Result<()> {
    let recipient = Site::on(&app, Mount::Account).person("fresh_catcher").await?.id();
    let inserted = db::query!(
        "INSERT INTO friend_mail_deliveries(recipient,kind,locale,state) VALUES ({recipient},'invitation','nb','uncertain')
         RETURNING message_id"
    )
    .select_one_as::<laravel::str::Uuid>()
    .await?;

    db::transaction(async |tx| repair_interim_friend_mail::migrate(tx).await).await?;

    assert!(inserted.is_some());
    assert_eq!(
        db::query!("SELECT message_id FROM friend_mail_deliveries WHERE recipient={recipient} AND state='uncertain'")
            .select_one_as::<laravel::str::Uuid>()
            .await?,
        inserted,
    );
    Ok(())
}

/// The deployed interim shape, made inside a test's disposable database.
async fn interim_schema() -> laravel::Result<()> {
    db::transaction(async |tx| {
        for sql in [
            "DROP TRIGGER mark_friend_mail_pending ON social_activity",
            "DROP FUNCTION mark_friend_mail_pending()",
            "ALTER TABLE social_activity DROP COLUMN mail_pending",
            "ALTER TABLE friend_mail_deliveries DROP COLUMN completed_at, DROP COLUMN message_id, DROP COLUMN claim",
            "CREATE FUNCTION queue_friend_mail() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
             IF NEW.kind IN ('request','accepted') AND current_setting('turlink.friend_mail',true)='on' THEN
                 INSERT INTO friend_mail_deliveries(recipient,event_id,kind)
                 VALUES (NEW.recipients[1], NEW.id, NEW.kind) ON CONFLICT DO NOTHING;
             END IF;
             RETURN NULL;
         END $$",
            "CREATE TRIGGER queue_friend_mail AFTER INSERT ON social_activity
         FOR EACH ROW EXECUTE FUNCTION queue_friend_mail()",
        ] {
            tx.query(sql).statement().await?;
        }
        Ok(())
    })
    .await
}

#[laravel::test]
async fn the_interim_mail_repair_keeps_deliveries_and_flags_only_new_activity(app: Application) -> laravel::Result<()> {
    interim_schema().await?;

    let web = Site::on(&app, Mount::Account);
    let sender = web.person("interim_sender").await?;
    let prior = web.person("interim_history").await?;
    let recipient = web.person("interim_recipient").await?;
    let next = web.person("repaired_recipient").await?;
    let recipient_id = recipient.id();
    web.post(&sender, "/friends", json!({"username":prior.username()}))
        .await
        .assert_status(201);
    assert_eq!(mail_count().await?, 0);
    db::query!("SET LOCAL turlink.friend_mail='on'").statement().await?;
    web.post(&sender, "/friends", json!({"username":recipient.username()}))
        .await
        .assert_status(201);
    db::query!(
        "UPDATE friend_mail_deliveries SET state='sent', attempts=1,
             created_at='2026-12-19 12:00:00+00', due='2026-12-19 12:00:30+00'"
    )
    .statement()
    .await?;
    let invitation = db::query!(
        "INSERT INTO friend_mail_deliveries(recipient,kind,locale,state,attempts)
         VALUES ({recipient_id},'invitation','es','uncertain',2) RETURNING id"
    )
    .select_one_as::<i64>()
    .await?
    .unwrap();

    db::transaction(async |tx| repair_interim_friend_mail::migrate(tx).await).await?;

    assert_eq!(mail_count().await?, 2);
    assert_eq!(
        db::query!("SELECT count(*) FROM social_activity WHERE mail_pending")
            .select_one_as::<i64>()
            .await?,
        Some(0)
    );
    assert_eq!(
        db::query!(
            "SELECT count(*) FROM friend_mail_deliveries WHERE id={invitation} AND state='uncertain'
              AND attempts=2 AND locale='es' AND claim IS NULL AND completed_at IS NULL
              AND message_id IS NOT NULL"
        )
        .select_one_as::<i64>()
        .await?,
        Some(1)
    );
    assert_eq!(
        db::query!(
            "SELECT count(*) FROM friend_mail_deliveries d JOIN social_activity a ON a.id=d.event_id
              WHERE d.recipient={recipient_id} AND d.state='sent' AND d.attempts=1
                AND d.created_at='2026-12-19 12:00:00+00' AND d.due='2026-12-19 12:00:30+00'
                AND d.message_id IS NOT NULL AND NOT a.mail_pending"
        )
        .select_one_as::<i64>()
        .await?,
        Some(1)
    );

    web.post(&sender, "/friends", json!({"username":next.username()}))
        .await
        .assert_status(201);
    assert_eq!(mail_count().await?, 2);
    let next_id = next.id() as i64;
    assert_eq!(
        db::query!("SELECT recipients[1] FROM social_activity WHERE mail_pending")
            .select_as::<i64>()
            .await?,
        [next_id],
    );
    Ok(())
}

/// A schema that is neither the interim one nor the new one was changed by hand. The repair refuses it, and leaves both
/// what is stored and what queues mail as it was.
#[laravel::test]
async fn the_interim_mail_repair_refuses_a_partial_schema_and_changes_nothing(app: Application) -> laravel::Result<()> {
    interim_schema().await?;
    let web = Site::on(&app, Mount::Account);
    let sender = web.person("partial_sender").await?.id();
    let recipients = [
        web.person("partial_first").await?.id(),
        web.person("partial_next").await?.id(),
    ];
    db::query!("SET LOCAL turlink.friend_mail='on'").statement().await?;
    let ask = async |recipient: u64| {
        db::query!(
            "INSERT INTO friendships(requester_id,addressee_id,created_at,updated_at)
             VALUES ({sender},{recipient},now(),now())"
        )
        .insert()
        .await
    };
    ask(recipients[0]).await?;
    db::query!("UPDATE friend_mail_deliveries SET state='uncertain', attempts=2")
        .update()
        .await?;
    let stored = async || {
        db::query!("SELECT COALESCE(string_agg(to_jsonb(d)::text,' ' ORDER BY id),'') FROM friend_mail_deliveries d")
            .scalar::<String>()
            .await
    };

    for (count, partial) in [
        "ALTER TABLE social_activity ADD COLUMN mail_pending boolean NOT NULL DEFAULT false",
        "ALTER TABLE friend_mail_deliveries ADD COLUMN completed_at timestamptz",
        "ALTER TABLE friend_mail_deliveries ADD COLUMN claim uuid",
        "CREATE INDEX activity_mail_pending ON social_activity(id)",
        "CREATE FUNCTION mark_friend_mail_pending() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END'",
    ]
    .into_iter()
    .enumerate()
    {
        let before = stored().await?;
        let undone = db::transaction(async |tx| {
            tx.query(partial).statement().await?;
            let with_partial = stored().await?;
            let refused = db::transaction(async |tx| repair_interim_friend_mail::migrate(tx).await).await;
            let reason = format!("{:?}", refused.expect_err(partial));
            assert!(
                reason.contains("Unexpected interim friend mail schema"),
                "{partial}: {reason}"
            );
            assert_eq!(stored().await?, with_partial, "{partial}");
            // The original trigger is there and still queues.
            ask(recipients[1]).await?;
            assert_eq!(mail_count().await?, 2, "{partial}");
            Err::<(), _>(laravel::Error::msg("undo the partial schema"))
        })
        .await;
        assert!(undone.is_err());
        assert_eq!(stored().await?, before, "after {count}: {partial}");
    }

    // And the schema none of them touched is repaired.
    db::transaction(async |tx| repair_interim_friend_mail::migrate(tx).await).await?;
    assert_eq!(mail_count().await?, 1);
    Ok(())
}

/// What the repaired schema queues: requests and answers while the demo is on. Never a shared trip, nothing while it is off.
#[laravel::test]
async fn the_repaired_schema_flags_requests_and_answers_only_while_mail_is_on(app: Application) -> laravel::Result<()> {
    interim_schema().await?;
    db::transaction(async |tx| repair_interim_friend_mail::migrate(tx).await).await?;
    let web = Site::on(&app, Mount::Account);
    let owner = web.person("repaired_owner").await?;
    let flagged = async || {
        let kinds = db::query!("SELECT kind FROM social_activity WHERE mail_pending ORDER BY id")
            .select_as::<String>()
            .await?;
        db::query!("UPDATE social_activity SET mail_pending=false")
            .update()
            .await?;
        Ok::<_, laravel::Error>(kinds)
    };

    for (on, friend) in [(true, "repaired_on"), (false, "repaired_off")] {
        let friend = web.person(friend).await?;
        let setting = if on { "on" } else { "off" };
        db::query!("SELECT set_config('turlink.friend_mail',{setting},true)")
            .select_one_as::<String>()
            .await?;
        let asked = web
            .post(&owner, "/friends", json!({"username":friend.username()}))
            .await
            .json();
        let expected: &[&str] = if on { &["request"] } else { &[] };
        assert_eq!(flagged().await?, expected, "{setting}");

        let pair = asked["friendship"]["id"].as_i64().unwrap();
        web.post(&friend, &format!("/friends/{pair}/accept"), json!({}))
            .await
            .assert_ok();
        let expected: &[&str] = if on { &["accepted"] } else { &[] };
        assert_eq!(flagged().await?, expected, "{setting}");

        // A finished trip that is shared is activity too, and never mail.
        db::query!("SET CONSTRAINTS grant_change IMMEDIATE").statement().await?;
        let uuid = web.ended_walk(&owner, 3).await;
        web.post(
            &owner,
            &format!("/trips/{uuid}/shares"),
            json!({"kind":"friend","friends":[pair],"hide_ends_m":0}),
        )
        .await
        .assert_status(201);
        let viewer = friend.id();
        assert_eq!(
            db::query!("SELECT count(*) FROM social_activity WHERE kind='share' AND {viewer}=ANY(recipients)")
                .scalar::<i64>()
                .await?,
            Some(1)
        );
        assert!(flagged().await?.is_empty(), "{setting}");
    }
    assert_eq!(mail_count().await?, 0, "nothing is queued by the trigger itself");
    Ok(())
}
