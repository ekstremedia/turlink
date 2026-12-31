//! What the passkey ceremonies share, on the site and in the API: the relying party, the state a
//! ceremony leaves on the server between its two requests, and the security-critical steps of both
//! ceremonies (`docs/passkeys.md`). The handlers only speak HTTP; the rules are here so that the site and the
//! API use the same ones and do not copy them.
//!
//! A ceremony is two requests. The first (`options`) makes a challenge and the state that goes with it;
//! the second (`finish`) brings the authenticator's signed answer and needs that state, which must never
//! come from the client. Either way the state is used once, whether or not the answer is right, and expires
//! after [`LIFETIME`]. The two kinds of client keep it in different places:
//!
//! - The site keeps it in the visitor's session ([`begin`], [`finish`]).
//! - The API has no session. It keeps the same [`Pending`] value in the cache under a random ceremony id the
//!   app sends back ([`begin_for_app`], [`finish_for_app`]), and takes it out atomically: see [`finish_for_app`].
//!
//! Both share [`relying_party`] and [`build`], [`start_registration`] and [`finish_registration`],
//! [`start_login`] and [`finish_login`], and the way a new passkey is named and kept ([`given_name`], [`keep`]).

use std::sync::OnceLock;
use std::time::Duration;

use laravel::config::session::Driver;
use laravel::db::{self, Json as JsonColumn};
use laravel::model::{create, update};
use laravel::session::Session;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::json;
use webauthn_rs::prelude::{
    AuthenticationResult, CredentialID, DiscoverableAuthentication, Passkey as Credential, PasskeyAuthentication,
    PasskeyRegistration, PublicKeyCredential, RegisterPublicKeyCredential, Url, Uuid, Webauthn, WebauthnBuilder,
};

use crate::config::passkeys::Passkeys;
use crate::models::{Passkey, User};
use crate::support::Locale;
use crate::support::clashes::refuse_clash;
use crate::support::security_mail::{self, Change};

/// How long a challenge may wait for the authenticator: the five minutes the options ask the browser
/// for (`timeout`), so an answer that comes later was not asked for.
pub const LIFETIME: Duration = Duration::from_secs(300);

/// Letters and digits in a ceremony id: 40 of 62 is about 238 bits, and the id is the only thing that finds the state.
const CEREMONY_ID_LENGTH: usize = 40;

/// The ceremonies, each with the key that holds its state (in the session on the site, in the cache
/// for the app, which has no confirmation). A visitor has at most one of each under way: starting another
/// replaces the first.
/// (An app may have several, each under its own ceremony id.)
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Ceremony {
    /// A signed-in account adds a passkey.
    Registration,
    /// A visitor logs in with one.
    Login,
    /// A signed-in administrator confirms who they are at the door of `/admin`.
    Confirmation,
    /// After the admin password check, one existing passkey proves it can be approved.
    AdminApproval,
    /// A signed-in person confirms who they are before adding a passkey.
    RecentSignIn,
}

/// What a signed-in person confirms who they are for, which decides which of their passkeys may answer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Confirming {
    /// A recent sign-in: any passkey of the account.
    RecentSignIn,
    /// The door of `/admin`: only a passkey that may open it ([`Passkey::opens_admin`]).
    AdminDoor,
    /// Approve an existing passkey after confirming with the password at the door.
    AdminApproval,
}

impl Confirming {
    fn accepts(self, passkey: &Passkey) -> bool {
        match self {
            Self::RecentSignIn => true,
            Self::AdminDoor => passkey.opens_admin,
            Self::AdminApproval => !passkey.opens_admin,
        }
    }
}

impl Ceremony {
    /// Session key, also used to cancel an approval when a new confirmation replaces it.
    pub(crate) fn key(self) -> &'static str {
        match self {
            Self::Registration => "passkey_ceremony.registration",
            Self::Login => "passkey_ceremony.login",
            Self::Confirmation => "passkey_ceremony.confirmation",
            Self::AdminApproval => "passkey_ceremony.admin_approval",
            Self::RecentSignIn => "passkey_ceremony.recent_sign_in",
        }
    }
}

/// A ceremony's state with the moment it stops being good.
#[derive(Debug, Serialize, Deserialize)]
pub struct Pending<T> {
    state: T,
    expires_at: i64,
}

impl<T> Pending<T> {
    /// `state`, good for [`LIFETIME`] from now (the application's clock, so tests can move it).
    pub fn new(state: T) -> Self {
        Self {
            state,
            expires_at: laravel::now().timestamp().as_second() + LIFETIME.as_secs() as i64,
        }
    }

    /// The state, unless its time has run out.
    pub fn live(self) -> Option<T> {
        (laravel::now().timestamp().as_second() < self.expires_at).then_some(self.state)
    }
}

/// Keeps `state` in the session for the second request of `ceremony`.
///
/// Refuses (a server error that names the setting) when sessions live in the cookie, which is the
/// framework's default driver: the state would then sit in the browser, and a copy of the cookie from before
/// the answer would bring the challenge back, so "used once" could not hold.
pub fn begin<T: Serialize>(session: &Session, ceremony: Ceremony, state: T) -> laravel::Result<()> {
    refuse_cookie_sessions(&laravel::config().session.driver)?;
    session.put(ceremony.key(), Pending::new(state));

    Ok(())
}

/// The rule of [`begin`], for a driver.
fn refuse_cookie_sessions(driver: &Driver) -> laravel::Result<()> {
    if *driver == Driver::Cookie {
        return Err(laravel::Error::msg(
            "passkeys keep a challenge in the session, so SESSION_DRIVER must be a server-side store \
             (database, redis, file), not the cookie",
        ));
    }

    Ok(())
}

/// Takes the state of `ceremony` out of the session: gone from it either way, so a challenge cannot
/// be answered twice. `None` when none was begun, it has expired, or it is not what this ceremony keeps.
pub fn finish<T: DeserializeOwned>(session: &Session, ceremony: Ceremony) -> Option<T> {
    session.pull::<Pending<T>>(ceremony.key())?.live()
}

/// Keeps `state` in the cache for the second request of `ceremony` and returns the random ceremony id the
/// app must send back with it. The entry outlives the state by nothing: the cache drops it after
/// [`LIFETIME`], and [`Pending`] checks the same time.
pub async fn begin_for_app<T: Serialize>(ceremony: Ceremony, state: T) -> laravel::Result<String> {
    let id = laravel::str::random(CEREMONY_ID_LENGTH);

    laravel::cache::put(&cache_key(ceremony, &id), Pending::new(state), LIFETIME).await?;

    Ok(id)
}

/// Takes the state of `ceremony` `id` out of the cache, once. `None` when the id was never made, was
/// used already, has expired, or belongs to the other ceremony.
///
/// The take is atomic because the delete decides it. A `get` followed by a `forget` would let two requests
/// with one id both read the state, and both finish; here each reads, then only the request whose
/// `forget` reports that it removed the entry (Redis `DEL`, SQL `DELETE`, the in-memory map under its lock)
/// goes on, and the other is refused. The framework's own `cache::pull` is the unsafe get-then-forget,
/// which is why it is not used.
pub async fn finish_for_app<T: DeserializeOwned>(ceremony: Ceremony, id: &str) -> laravel::Result<Option<T>> {
    // An id of any other shape was not made here, and must not reach the cache as a key of any length.
    if id.len() != CEREMONY_ID_LENGTH || !id.bytes().all(|byte| byte.is_ascii_alphanumeric()) {
        return Ok(None);
    }
    let key = cache_key(ceremony, id);
    let Some(pending) = laravel::cache::get::<Pending<T>>(&key).await? else {
        return Ok(None);
    };
    if !laravel::cache::forget(&key).await? {
        return Ok(None);
    }

    Ok(pending.live())
}

/// Where the cache keeps a ceremony: the kind is part of the key, so a login's id cannot finish a registration.
fn cache_key(ceremony: Ceremony, id: &str) -> String {
    format!("{}:{id}", ceremony.key())
}

/// The relying party, built from configuration the first time a ceremony needs it. A bad
/// configuration is a server error (and says so in the log) and not a refused login.
pub fn relying_party() -> laravel::Result<&'static Webauthn> {
    static RELYING_PARTY: OnceLock<Webauthn> = OnceLock::new();

    if let Some(webauthn) = RELYING_PARTY.get() {
        return Ok(webauthn);
    }
    let built = build(laravel::config().section::<Passkeys>())?;

    Ok(RELYING_PARTY.get_or_init(|| built))
}

/// A relying party for `config`: the ID and origin of the site, and any extra origins (the app's).
pub fn build(config: &Passkeys) -> laravel::Result<Webauthn> {
    let origin = origin(&config.origin)?;
    let mut builder = WebauthnBuilder::new(&config.rp_id, &origin)
        .map_err(|error| {
            laravel::Error::msg(format!(
                "PASSKEY_RP_ID `{}` does not fit the origin: {error}",
                config.rp_id
            ))
        })?
        .rp_name(&config.rp_name)
        .timeout(LIFETIME);

    for extra in &config.extra_origins {
        builder = builder.append_allowed_origin(&self::origin(extra)?);
    }

    builder
        .build()
        .map_err(|error| laravel::Error::msg(format!("the passkey relying party cannot be built: {error}")))
}

fn origin(text: &str) -> laravel::Result<Url> {
    Url::parse(text).map_err(|error| laravel::Error::msg(format!("`{text}` is not an origin for passkeys: {error}")))
}

/// What the first request of adding a passkey keeps ([`begin`]): the library's state, the account it was
/// made for, and the opaque handle the new passkey will carry. The handle is made once, here, and not
/// again when the answer comes, because the authenticator stores it with the credential.
#[derive(Debug, Serialize, Deserialize)]
pub struct Registering {
    user_id: u64,
    handle: Uuid,
    registration: PasskeyRegistration,
}

/// A credential the authenticator made and the server accepted, ready to be stored.
#[derive(Debug)]
pub struct NewCredential {
    /// The handle the authenticator keeps for the account: the same on all of its passkeys.
    pub handle: Uuid,
    pub credential: Credential,
}

/// Starts adding a passkey for `user`: the options for `navigator.credentials.create` in the WebAuthn JSON
/// form, and the state to [`begin`] with.
///
/// The passkey must be discoverable (login asks for no email first), and the account's own passkeys are
/// excluded so the same authenticator is not offered twice.
pub async fn start_registration(user: &User) -> laravel::Result<(serde_json::Value, Registering)> {
    let existing = Passkey::of(user.id).await?;
    // Every passkey of an account carries one handle: an authenticator replaces a credential that
    // has the same relying party and handle.
    let handle = existing
        .first()
        .map_or_else(Uuid::new_v4, |passkey| passkey.user_handle);
    let excluded: Vec<CredentialID> = existing.iter().map(|passkey| passkey.credential_id.clone()).collect();

    let (options, registration) = relying_party()?.start_passkey_registration(
        handle,
        &user.email,
        &user.name,
        (!excluded.is_empty()).then_some(excluded),
    )?;

    // The library asks for a resident key only when told to, and a credential that is not resident
    // cannot be found again by a login that starts with no email.
    let mut public_key = json!(options.public_key);
    public_key["authenticatorSelection"]["residentKey"] = json!("required");
    public_key["authenticatorSelection"]["requireResidentKey"] = json!(true);

    Ok((
        public_key,
        Registering {
            user_id: user.id,
            handle,
            registration,
        },
    ))
}

/// Finishes adding a passkey: `None` (a refusal, whatever the reason) unless the state was made for
/// `user`, the answer is a valid, user-verified attestation for it, and no passkey with that credential
/// id exists yet: a credential belongs to one account only (the unique index says it too).
pub async fn finish_registration(
    user: &User,
    state: Registering,
    credential: &RegisterPublicKeyCredential,
) -> laravel::Result<Option<NewCredential>> {
    // A state made for one account must not finish for another that shares the session.
    if state.user_id != user.id {
        return Ok(None);
    }
    let passkey = match relying_party()?.finish_passkey_registration(credential, &state.registration) {
        Ok(passkey) => passkey,
        Err(error) => {
            tracing::info!(%error, "a passkey registration was refused");
            return Ok(None);
        }
    };
    if Passkey::with_credential_id(passkey.cred_id()).await?.is_some() {
        return Ok(None);
    }

    Ok(Some(NewCredential {
        handle: state.handle,
        credential: passkey,
    }))
}

/// The longest name a passkey is given.
pub const NAME_MAX: usize = 60;

/// A passkey's name is longer than [`NAME_MAX`] characters.
#[derive(Debug, PartialEq, Eq)]
pub struct NameTooLong;

/// A label a person typed (a passkey's or a device's name), made fit to store and show: control
/// characters dropped (a NUL cannot be stored in a Postgres text column and would answer 500; a newline or an
/// escape code breaks a list or a log line) and the ends trimmed.
pub fn tidy(label: &str) -> String {
    label
        .chars()
        .filter(|c| !c.is_control())
        .collect::<String>()
        .trim()
        .to_owned()
}

/// The name a person gave a new passkey: [`tidy`], `None` when they gave none (or only spaces or control
/// characters), and [`NameTooLong`] when it is over [`NAME_MAX`] characters. Checked before a ceremony's state
/// is spent, so a name that is too long is the person's to correct without touching the authenticator again.
pub fn given_name(name: Option<&str>) -> Result<Option<String>, NameTooLong> {
    let Some(name) = name.map(tidy).filter(|name| !name.is_empty()) else {
        return Ok(None);
    };

    if name.chars().count() > NAME_MAX {
        return Err(NameTooLong);
    }

    Ok(Some(name))
}

/// Lock the account before its passkeys, in the same order as `admin:revoke`. Either we see that
/// the role has gone, or a later revoke waits for this transaction and clears the new approval.
async fn still_admin(id: u64) -> laravel::Result<bool> {
    Ok(
        db::query!("SELECT is_admin FROM users WHERE id = {id} FOR NO KEY UPDATE")
            .scalar::<bool>()
            .await?
            .unwrap_or(false),
    )
}

/// Keeps a credential the server accepted as one of `user`'s passkeys, under `name` or, when the person gave
/// none, "Passkey 3" in `locale`. At registration only a web passkey added while the panel is open
/// can open it later. An existing passkey can qualify through [`Confirming::AdminApproval`].
/// A credential id another request kept since [`finish_registration`] found it free is refused as
/// `account.error.passkey`.
pub async fn keep(
    user: &User,
    new: NewCredential,
    name: Option<String>,
    locale: Locale,
    opens_admin: bool,
) -> laravel::Result<Passkey> {
    let name = match name {
        Some(name) => name,
        None => default_name(locale, &Passkey::of(user.id).await?),
    };

    let stored = refuse_clash(async move || {
        let opens_admin = opens_admin && still_admin(user.id).await?;

        create!(Passkey {
            user: user,
            user_handle: new.handle,
            credential_id: new.credential.cred_id().to_vec(),
            credential: JsonColumn(new.credential),
            name,
            opens_admin,
        })
        .await
    })
    .await?;
    security_mail::notify(user, locale, Change::PasskeyAdded).await;

    Ok(stored)
}

/// "Passkey 3": the first number after the ones the account has that no passkey of it carries already. Counting
/// the passkeys alone would repeat a name once one in the middle was removed.
fn default_name(locale: Locale, existing: &[Passkey]) -> String {
    let template = locale.t("account.passkey.default_name");

    (existing.len() + 1..)
        .map(|number| template.replace("{number}", &number.to_string()))
        .find(|name| existing.iter().all(|passkey| passkey.name != *name))
        .expect("the numbers do not run out")
}

/// Starts a login: the options for `navigator.credentials.get` in the WebAuthn JSON form, and the state
/// to [`begin`] with. No credential is named (`allowCredentials` is empty), because no account is known yet.
pub fn start_login() -> laravel::Result<(serde_json::Value, DiscoverableAuthentication)> {
    let (options, state) = relying_party()?.start_discoverable_authentication()?;

    Ok((json!(options.public_key), state))
}

/// Finishes a login: the passkey that was used, with its counter and last use written down, or `None`
/// (a refusal, whatever the reason). The account is the passkey's `user_id`.
///
/// The steps, each of which refuses: the answer names a credential and a user handle; the credential
/// is one we hold (the unique index serves the lookup); the handle is the one that passkey was made with
/// (a credential id alone does not name an account); the signature, challenge, origin, relying party and
/// user verification are right; and the counter went up (a copied key shows as a counter that did not),
/// except that a counter that is zero every time is allowed, as synced passkeys keep none.
///
/// The passkey's row is locked from that read of the counter to the write of the new one, so two logins with one
/// passkey at once take turns and the second is held to what the first wrote.
pub async fn finish_login(
    credential: &PublicKeyCredential,
    state: DiscoverableAuthentication,
) -> laravel::Result<Option<Passkey>> {
    let webauthn = relying_party()?;
    let Ok((handle, credential_id)) = webauthn.identify_discoverable_authentication(credential) else {
        return Ok(None);
    };
    db::transaction(async |_| {
        let Some(passkey) = Passkey::lock_with_credential_id(credential_id)
            .await?
            .filter(|passkey| passkey.user_handle == handle)
        else {
            return Ok(None);
        };

        let result = match webauthn.finish_discoverable_authentication_v2(credential, state, &passkey.credential.0) {
            Ok(result) => result,
            Err(error) => {
                tracing::info!(%error, "a passkey login was refused");
                return Ok(None);
            }
        };

        Ok(Some(record_use(passkey, &result).await?))
    })
    .await
}

/// Starts a confirmation by `user`, who is signed in already and confirms who they are for `confirming`: options
/// that name the account's own passkeys that may answer it and no other, and the state to [`begin`] with. `None`
/// for an account with none of those.
pub async fn start_confirmation(
    user: &User,
    confirming: Confirming,
) -> laravel::Result<Option<(serde_json::Value, PasskeyAuthentication)>> {
    let own: Vec<Credential> = Passkey::of(user.id)
        .await?
        .into_iter()
        .filter(|passkey| confirming.accepts(passkey))
        .map(|passkey| passkey.credential.0)
        .collect();
    if own.is_empty() {
        return Ok(None);
    }
    let (options, state) = relying_party()?.start_passkey_authentication(&own)?;

    Ok(Some((json!(options.public_key), state)))
}

/// Finishes a confirmation by `user`: the passkey that was used, with its use written down, or `None`
/// unless the answer is a valid, user-verified one from a passkey the state named that is still `user`'s,
/// still may answer `confirming`, and whose counter is past the one stored by now.
pub async fn finish_confirmation(
    user: &User,
    confirming: Confirming,
    credential: &PublicKeyCredential,
    state: PasskeyAuthentication,
) -> laravel::Result<Option<Passkey>> {
    let result = match relying_party()?.finish_passkey_authentication(credential, &state) {
        Ok(result) => result,
        Err(error) => {
            tracing::info!(%error, "a passkey confirmation was refused");
            return Ok(None);
        }
    };
    // Locked as a login locks it, so that neither writes the counter it read before the other's.
    db::transaction(async |_| {
        if confirming == Confirming::AdminApproval && !still_admin(user.id).await? {
            return Ok(None);
        }
        // Removed since the ceremony started, another account's, or not one for this: no confirmation.
        let Some(passkey) = Passkey::lock_with_credential_id(result.cred_id())
            .await?
            .filter(|passkey| passkey.user_id == user.id && confirming.accepts(passkey))
        else {
            return Ok(None);
        };
        // The library compared the answer with the counter copied into `state` when the ceremony started, and
        // the passkey may have been used since.
        if !counter_went_up(&passkey, &result)? {
            tracing::info!("a passkey confirmation was refused: its counter had been used");
            return Ok(None);
        }

        let mut used = record_use(passkey, &result).await?;
        if confirming == Confirming::AdminApproval {
            update!(used { opens_admin: true }).await?;
        }
        Ok(Some(used))
    })
    .await
}

/// Whether the answer's counter is past the stored one, or both are zero: a synced passkey keeps none.
fn counter_went_up(passkey: &Passkey, result: &AuthenticationResult) -> laravel::Result<bool> {
    // The library has no accessor for a stored counter; the form the row is kept in names it.
    #[derive(Deserialize)]
    struct Stored {
        cred: Counted,
    }
    #[derive(Deserialize)]
    struct Counted {
        counter: u32,
    }
    let stored: Stored = serde_json::from_value(serde_json::to_value(&passkey.credential.0)?)?;
    let (stored, answered) = (stored.cred.counter, result.counter());

    Ok(answered > stored || (answered == 0 && stored == 0))
}

/// Writes down that `passkey` was used: its counter and when. `passkey` was read by
/// [`Passkey::lock_with_credential_id`] in the transaction this runs in.
async fn record_use(mut passkey: Passkey, result: &AuthenticationResult) -> laravel::Result<Passkey> {
    let mut stored = passkey.credential.0.clone();
    stored.update_credential(result);
    update!(passkey {
        credential: JsonColumn(stored),
        last_used_at: laravel::now().timestamp()
    })
    .await?;

    Ok(passkey)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_session_in_the_cookie_is_refused_and_every_other_store_is_not() {
        let refusal = refuse_cookie_sessions(&Driver::Cookie).unwrap_err().to_string();
        assert!(refusal.contains("SESSION_DRIVER"), "{refusal}");

        for driver in [Driver::Database, Driver::Redis, Driver::File, Driver::Memory] {
            assert!(refuse_cookie_sessions(&driver).is_ok(), "{driver:?}");
        }
    }
}
