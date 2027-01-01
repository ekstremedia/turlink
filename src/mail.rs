//! The emails the site sends to its accounts, each in the language of the page that asked for it. The views
//! are `resources/views/mail/`; the framework renders the plain-text version from the same one.

use laravel::mail::{Attachment, Mailable, Message};
use laravel::view::{ViewData, data, view};

use crate::config::contact::Contact;
use crate::http::handlers::{friends, profile};
use crate::support::Locale;
use crate::support::public_pages::PublicPage;

/// Publication is the end of the trail. All other notices show its start.
pub(crate) enum Header {
    /// The walker setting out.
    Trailhead,
    /// The walker on the peak.
    Summit,
}

impl Header {
    /// Embed the existing icon and just one illustration. Static bytes need no file access in a worker.
    pub(crate) fn render(self, message: Message, template: &str, mut data: ViewData) -> Message {
        let (name, scene): (_, &[u8]) = match self {
            Self::Trailhead => ("trailhead.jpg", include_bytes!("../resources/mail/trailhead.jpg")),
            Self::Summit => ("summit.jpg", include_bytes!("../resources/mail/summit.jpg")),
        };
        let icon = include_bytes!("../public/icons/gpx-192.png");
        let header_id = laravel::str::uuid().to_string();
        let icon_id = laravel::str::uuid().to_string();
        data.insert("header", format!("cid:{header_id}"));
        data.insert("icon", format!("cid:{icon_id}"));
        message
            .embed(header_id, Attachment::from_bytes(scene, name))
            .embed(icon_id, Attachment::from_bytes(icon.as_slice(), "turlink-icon.png"))
            .view(view(template, data))
    }
}

/// A private explanation for earlier uploaders, with no route names, places or account identifiers.
#[derive(Clone)]
pub struct RouteSearchNotice {
    /// The recipient's language, falling back to that of the submission.
    pub locale: Locale,
}

impl Mailable for RouteSearchNotice {
    fn build(&self) -> laravel::Result<Message> {
        let locale = self.locale;
        let subject = locale.t("mail.routes.subject");
        Ok(Header::Trailhead.render(
            Message::new().subject(subject),
            "mail.security",
            data! {
                lang => locale.code(),
                title => subject,
                body => locale.t("mail.routes.body"),
                note => locale.t("mail.routes.withdraw"),
                button => locale.t("community.editor.submissions"),
                fallback => locale.t("mail.reset.fallback"),
                url => format!("{}{}#submissions", laravel::config().app.url.trim_end_matches('/'), locale.path(PublicPage::Gpx.path())),
            },
        ))
    }
}

/// The account event, without device details, addresses, authentication material or location.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Change {
    /// A browser or app completed a new sign-in.
    SignIn,
    /// The owner added a passkey.
    PasskeyAdded,
    /// The current password was used to set a new one.
    PasswordChanged,
    /// An emailed link was used to set a new password.
    PasswordReset,
    /// The sign-in address changed. Only the previously verified address receives this.
    EmailChanged,
}

/// A notice that takes the recipient to the ordinary profile without signing anyone in.
#[derive(Clone)]
pub struct SecurityMail {
    /// The page language, or Bokmål for requests without one.
    pub locale: Locale,
    /// Which change was committed.
    pub change: Change,
}

impl Mailable for SecurityMail {
    fn build(&self) -> laravel::Result<Message> {
        let locale = self.locale;
        let subject = locale.t("mail.security.subject");
        let body = match self.change {
            Change::SignIn => locale.t("mail.security.sign_in"),
            Change::PasskeyAdded => locale.t("mail.security.passkey_added"),
            Change::PasswordChanged => locale.t("mail.security.password_changed"),
            Change::PasswordReset => locale.t("mail.security.password_reset"),
            Change::EmailChanged => locale.t("mail.security.email_changed"),
        };
        Ok(Header::Trailhead.render(
            Message::new().subject(subject),
            "mail.security",
            data! {
                lang => locale.code(),
                title => subject,
                body => body,
                note => locale.t("mail.security.note"),
                contact => Contact::address(),
                button => locale.t("account.profile.title"),
                fallback => locale.t("mail.reset.fallback"),
                url => format!("{}{}", laravel::config().app.url.trim_end_matches('/'), locale.path(profile::PATH)),
            },
        ))
    }
}

/// The link to a new password (`handlers::password_resets`). Queued with `mail::to(..).queue(..)`, which
/// encrypts it: the address in it holds the single-use token.
#[derive(Debug, Clone)]
pub struct ResetPasswordMail {
    /// The language of the page the link was asked for on.
    pub locale: Locale,
    /// Whose password the link changes, without the `@`.
    pub username: String,
    /// The reset page's full address, with the token and the email address in it.
    pub url: String,
}

impl Mailable for ResetPasswordMail {
    fn build(&self) -> laravel::Result<Message> {
        let locale = self.locale;
        let subject = locale.t("mail.reset.subject");
        let body = locale.t("mail.reset.body").replace("{username}", &self.username);

        Ok(Header::Trailhead.render(
            Message::new().subject(subject),
            "mail.security",
            data! {
                lang => locale.code(),
                title => subject,
                body => body,
                button => locale.t("mail.reset.button"),
                note => locale.t("mail.reset.note"),
                fallback => locale.t("mail.reset.fallback"),
                url => self.url,
            },
        ))
    }
}

/// A one-time code for the profile that requested it. Queue encryption protects the message at rest.
#[derive(Clone)]
pub struct VerifyEmail {
    /// Language of the signed-in page.
    pub locale: Locale,
    /// The short-lived code, kept out of the URL and subject.
    pub code: String,
}

impl Mailable for VerifyEmail {
    fn build(&self) -> laravel::Result<Message> {
        let locale = self.locale;
        let subject = locale.t("mail.verify.subject");
        Ok(Header::Trailhead.render(
            Message::new().subject(subject),
            "mail.verify",
            data! {
                lang => locale.code(),
                title => subject,
                body => locale.t("mail.verify.body"),
                code => &self.code,
                fallback => locale.t("mail.reset.fallback"),
                button => locale.t("account.profile.title"),
                url => format!("{}{}", laravel::config().app.url.trim_end_matches('/'), locale.path(profile::PATH)),
                note => locale.t("mail.verify.note"),
            },
        ))
    }
}

/// A localized invitation to open the map or respond to a request after signing in.
#[derive(Debug, Clone)]
pub enum AccountNotice {
    /// A new account created through public registration.
    Welcome(Locale),
    /// A new request still waiting for an answer.
    FriendRequest(Locale),
}

impl Mailable for AccountNotice {
    fn build(&self) -> laravel::Result<Message> {
        let (locale, title, body, button, page) = match *self {
            Self::Welcome(locale) => (
                locale,
                locale.t("mail.welcome.subject"),
                locale.t("mail.welcome.body"),
                locale.t("mail.welcome.button"),
                PublicPage::Map.path(),
            ),
            Self::FriendRequest(locale) => (
                locale,
                locale.t("mail.request.subject"),
                locale.t("mail.request.body"),
                locale.t("mail.request.button"),
                friends::PATH,
            ),
        };
        let url = format!(
            "{}{}",
            laravel::config().app.url.trim_end_matches('/'),
            locale.path(page)
        );
        Ok(Header::Trailhead.render(
            Message::new().subject(title),
            "mail.base",
            data! {
                lang => locale.code(), title, body, button, url,
                fallback => locale.t("mail.reset.fallback"),
            },
        ))
    }
}
