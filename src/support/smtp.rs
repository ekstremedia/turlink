//! The `smtp` mail transport: Laravel for Rust ships Resend, SES and log transports but no SMTP
//! (its `docs/mail.md`, "Writing a transport"), and SMTP is what `MAIL_HOST` in a classic `.env` means, and
//! what Mailpit catches from the Docker stack.
//!
//! The framework renders the email and writes the MIME message itself ([`Email::to_mime`]); this only
//! speaks SMTP to the server of [`crate::config::mail::Smtp`], through `lettre`'s async client (pure Rust:
//! rustls, no OpenSSL). One connection per email, opened and closed inside [`SmtpTransport::send`]: the mail
//! this application sends (account links) is occasional and often queued, so a pool would only hold idle
//! sockets that a relay closes anyway.
//!
//! An error from [`send`](SmtpTransport::send) reaches the caller and, for a queued email, the queue's
//! retry. A server that is down, refuses a recipient, or says nothing is an error within
//! [`Smtp::timeout`](crate::config::mail::Smtp::timeout), never a hang.

use std::str::FromStr;
use std::time::Duration;

use laravel::mail::{Address, Email, SentMessage, Transport};
use lettre::address::Envelope;
use lettre::transport::smtp::authentication::Credentials;
use lettre::transport::smtp::client::{Certificate, Tls, TlsParameters};
use lettre::{Address as SmtpAddress, AsyncSmtpTransport, AsyncTransport, Tokio1Executor};

use crate::config::mail::{Encryption, Smtp};

/// Sends email over SMTP.
pub struct SmtpTransport {
    client: AsyncSmtpTransport<Tokio1Executor>,
    timeout: Duration,
}

impl SmtpTransport {
    /// Builds the client from the mailer's settings. Nothing connects yet.
    ///
    /// # Errors
    ///
    /// Fails when the settings have no host (`MAIL_HOST` unset on a mailer that is not the default one;
    /// the default mailer is refused at startup) or the host is not a valid TLS server name.
    pub fn new(smtp: &Smtp) -> laravel::Result<Self> {
        Self::build(smtp, None)
    }

    /// **For tests only**: [`new`](Self::new), trusting the DER certificate `root` besides the bundled public roots, so
    /// that a fake server can prove both TLS modes. No setting leads here.
    #[doc(hidden)]
    pub fn trusting(smtp: &Smtp, root: Vec<u8>) -> laravel::Result<Self> {
        let root = Certificate::from_der(root).map_err(|error| laravel::Error::new(500, error))?;

        Self::build(smtp, Some(root))
    }

    fn build(smtp: &Smtp, root: Option<Certificate>) -> laravel::Result<Self> {
        let host = smtp
            .host
            .as_deref()
            .ok_or_else(|| laravel::Error::msg("the smtp mailer needs `MAIL_HOST`, which isn't set"))?;

        // The server's certificate has to be for this host and lead to one of these roots.
        let verified = || {
            let tls = TlsParameters::builder(host.into());
            match root {
                Some(root) => tls.add_root_certificate(root),
                None => tls,
            }
            .build()
            .map_err(|error| laravel::Error::new(500, error).context(format!("couldn't set up SMTP for `{host}`")))
        };
        let tls = match smtp.encryption {
            Encryption::Implicit => Tls::Wrapper(verified()?),
            Encryption::StartTls => Tls::Required(verified()?),
            // lettre sends `AUTH` over whatever connection it ends up with, so a login must never meet
            // `Opportunistic`, which falls back to plain text: with one set, `STARTTLS` is required.
            Encryption::Opportunistic if smtp.credentials.is_some() => Tls::Required(verified()?),
            Encryption::Opportunistic => Tls::Opportunistic(verified()?),
            // The one place a connection is left unprotected, and only because the settings say so.
            Encryption::None => Tls::None,
        };

        // "Dangerous" is a builder without TLS: `tls` says here what every connection must do.
        let mut builder = AsyncSmtpTransport::<Tokio1Executor>::builder_dangerous(host)
            .tls(tls)
            .port(smtp.port)
            .timeout(Some(smtp.timeout));
        if let Some((username, password)) = &smtp.credentials {
            builder = builder.credentials(Credentials::new(username.clone(), password.clone()));
        }

        Ok(Self {
            client: builder.build(),
            timeout: smtp.timeout,
        })
    }
}

impl Transport for SmtpTransport {
    async fn send(&self, email: &Email) -> laravel::Result<SentMessage> {
        let envelope = envelope(email)?;
        let message = email.to_mime().await?;

        // lettre's own timeout bounds each step; this bounds the whole send, so a server that answers
        // every step slowly cannot hold the caller for steps times the timeout.
        tokio::time::timeout(self.timeout, self.client.send_raw(&envelope, &message))
            .await
            .map_err(|_| {
                laravel::Error::msg(format!(
                    "the mail server didn't accept the email within {} seconds",
                    self.timeout.as_secs()
                ))
            })?
            .map_err(|error| laravel::Error::new(500, error).context("couldn't send the email over SMTP"))?;

        // SMTP says "queued as ..." in free text and has no message ID to report.
        Ok(SentMessage::default())
    }
}

/// The SMTP envelope: who it is from and everyone it goes to, blind copies included (the MIME message has
/// no `Bcc` header, so the envelope is the only place they appear).
fn envelope(email: &Email) -> laravel::Result<Envelope> {
    let recipients = email
        .to()
        .iter()
        .chain(email.cc())
        .chain(email.bcc())
        .map(smtp_address)
        .collect::<laravel::Result<Vec<_>>>()?;

    Envelope::new(Some(smtp_address(email.from())?), recipients)
        .map_err(|error| laravel::Error::new(500, error).context("the email has no recipient"))
}

/// An address for the envelope. The error does not name it: a recipient's email is personal data, and
/// this message goes to the log and the queue's failure record.
fn smtp_address(address: &Address) -> laravel::Result<SmtpAddress> {
    SmtpAddress::from_str(address.email())
        .map_err(|error| laravel::Error::new(500, error).context("an address of the email can't be used in SMTP"))
}

/// Outcomes safe to record without an SMTP reply, which can contain addresses or credentials.
#[derive(Clone, Copy, Debug)]
pub(crate) enum CatcherError {
    /// The server never received a message or explicitly refused it for now.
    Retry,
    /// The server explicitly refused delivery or the local message was invalid.
    Failed,
    /// The delivery was withdrawn before the SMTP transaction.
    Suppressed,
    /// Sending started and the server may have accepted the message.
    Uncertain,
}

impl std::fmt::Display for CatcherError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Retry => "local catcher temporarily unavailable",
            Self::Failed => "local catcher rejected the message",
            Self::Suppressed => "local demo mail is no longer eligible",
            Self::Uncertain => "local catcher outcome unknown",
        })
    }
}

impl std::error::Error for CatcherError {}

/// Uses the checked catcher settings and keeps the SMTP reply out of application errors.
pub(crate) struct CatcherTransport;

impl Transport for CatcherTransport {
    async fn send(&self, email: &Email) -> laravel::Result<SentMessage> {
        let config = laravel::config();
        let settings = config.section::<crate::config::friend_mail::FriendMail>();
        let Some((_, smtp)) = settings.local() else {
            return Err(laravel::Error::new(503, CatcherError::Failed));
        };
        send_to_catcher(smtp, email)
            .await
            .map_err(|error| laravel::Error::new(503, error))?;
        Ok(SentMessage::default())
    }
}

async fn send_to_catcher(smtp: &Smtp, email: &Email) -> Result<(), CatcherError> {
    use lettre::transport::smtp::authentication::DEFAULT_MECHANISMS;
    use lettre::transport::smtp::client::AsyncSmtpConnection;
    use lettre::transport::smtp::commands::{Data, Mail, Rcpt};
    use lettre::transport::smtp::extension::{ClientId, Extension, MailBodyParameter, MailParameter};
    use lettre::transport::smtp::response::Severity;

    use crate::support::friend_mail::{DEMO_FROM, DeliveryGuard, recipient_kind};

    let host = smtp.host.as_deref().ok_or(CatcherError::Failed)?;
    let [to] = email.to() else {
        return Err(CatcherError::Failed);
    };
    if recipient_kind(to.email()).is_none()
        || email.from().email() != DEMO_FROM
        || !email.cc().is_empty()
        || !email.bcc().is_empty()
        || !email.reply_to().is_empty()
    {
        return Err(CatcherError::Failed);
    }
    let guard = email
        .option::<DeliveryGuard>()
        .map_err(|_| CatcherError::Failed)?
        .ok_or(CatcherError::Failed)?;
    let delivery = envelope(email).map_err(|_| CatcherError::Failed)?;
    let data = email.to_mime().await.map_err(|_| CatcherError::Failed)?;
    let limit = smtp.timeout.min(Duration::from_secs(5));
    let mut connection = tokio::time::timeout(limit, async {
        let mut connection = AsyncSmtpConnection::connect_tokio1(
            (host, smtp.port),
            Some(limit),
            &ClientId::Domain("turlink.invalid".into()),
            None,
            None,
        )
        .await?;
        if let Some((username, password)) = &smtp.credentials {
            connection
                .auth(
                    DEFAULT_MECHANISMS,
                    &Credentials::new(username.clone(), password.clone()),
                )
                .await?;
        }
        Ok::<_, lettre::transport::smtp::Error>(connection)
    })
    .await
    .map_err(|_| CatcherError::Retry)?
    .map_err(before_body)?;

    let options = if data.is_ascii() {
        Vec::new()
    } else if connection.server_info().supports_feature(Extension::EightBitMime) {
        vec![MailParameter::Body(MailBodyParameter::EightBitMime)]
    } else {
        return Err(CatcherError::Failed);
    };
    tokio::time::timeout(limit, async {
        let from = connection.command(Mail::new(delivery.from().cloned(), options)).await?;
        if from.code().severity != Severity::PositiveCompletion {
            return Ok(false);
        }
        let to = connection
            .command(Rcpt::new(delivery.to()[0].clone(), Vec::new()))
            .await?;
        if to.code().severity != Severity::PositiveCompletion {
            return Ok(false);
        }
        Ok::<_, lettre::transport::smtp::Error>(connection.command(Data).await?.has_code(354))
    })
    .await
    .map_err(|_| CatcherError::Retry)?
    .map_err(before_body)?
    .then_some(())
    .ok_or(CatcherError::Failed)?;

    // The catcher may stall during RCPT or DATA. Close the socket without a body if eligibility changed.
    if !guard.eligible(to.email()).await.map_err(|_| CatcherError::Retry)? {
        return Err(CatcherError::Suppressed);
    }

    // A successful DATA completion reply is the receipt. A missing or malformed reply may follow acceptance.
    let receipt = tokio::time::timeout(limit, connection.message(&data))
        .await
        .map_err(|_| CatcherError::Uncertain)?
        .map_err(|error| {
            if error.is_transient() {
                CatcherError::Retry
            } else if error.is_permanent() {
                CatcherError::Failed
            } else {
                CatcherError::Uncertain
            }
        })?;
    if receipt.code().severity != Severity::PositiveCompletion {
        return Err(CatcherError::Uncertain);
    }
    Ok(())
}

fn before_body(error: lettre::transport::smtp::Error) -> CatcherError {
    if error.is_permanent() || error.is_client() {
        CatcherError::Failed
    } else {
        CatcherError::Retry
    }
}
