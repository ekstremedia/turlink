//! The account's own pages: see the profile, edit it, delete it. The edit and the delete are also what the
//! app does over JSON (`handlers::api::me`), with the same input and the same rules: there is one rule set.

use laravel::auth::Auth;
use laravel::hash::Password;
use laravel::head::{self, Head};
use laravel::inertia::{self, Inertia, Page, props};
use laravel::prelude::*;
use laravel::rate_limit::{self, Limit};
use laravel::time::Timestamp;
use laravel::validation::{Rule, Rules, Sometimes, ValidatesRequest, invalid};

use crate::http::middleware::browser::{Browser, COOKIE};
use crate::http::middleware::reset_by_email_offered;
use crate::models::{Friendship, MapLayer, Passkey, SignIn, Standing, User};
use crate::rules::UsernameFormat;
use crate::support::Locale;
use crate::support::clashes::refuse_clash;
use crate::support::security_mail::{self, Change};

/// The profile's address, without the language's prefix. Its forms send to `/profile` and under it, which stay.
pub const PATH: &str = "/profil";

/// The address of the form that edits the profile, without the language's prefix.
pub const EDIT_PATH: &str = "/profil/rediger";

/// How many times an hour one account may try a username or an email address that is not its own:
/// `username_taken` and `email_taken` tell whether a name or an address exists, so the lookup is limited
/// (`docs/app-api.md`, "Edit the profile and the settings"). The site's `PUT /profile`, `PATCH /api/me` and
/// `PATCH /account/me` count in the one key ([`identity_key`]).
const IDENTITY_LIMIT: Limit = Limit::per_hour(20);

/// What the identity count of `user_id` is kept under.
fn identity_key(user_id: u64) -> String {
    format!("profile-identity:{user_id}")
}

/// What an edit may change: the three things a profile holds, with the rules of a new account
/// (`registrations::Register`) except that the username and the email address may stay what they are (the
/// account's own row does not count as "taken"), and the account's settings. Every field is optional and
/// only the ones sent change: the site's form sends the three fields and the app sends what it likes.
/// A field that is sent has the rules it would have on the register form, `required` included.
///
/// A new email address also needs `current_password`: whoever holds a stolen session or token could otherwise
/// move the account to a mailbox of their own and reset the password from there.
#[laravel::input]
pub struct UpdateProfile {
    #[validate(
        required.message("account.error.name_required"),
        max_length(95).message("account.error.name_long"),
        // As on the register form: a NUL would answer 500.
        regex(r"\A[^\p{Cc}]*\z").message("account.error.name_chars")
    )]
    name: Sometimes<String>,
    #[transform(lowercase)]
    #[validate(
        bail,
        required.message("account.error.username_required"),
        UsernameFormat
    )]
    username: Sometimes<String>,
    #[transform(lowercase)]
    #[validate(
        bail,
        required.message("account.error.email_required"),
        email.message("account.error.email_format"),
        max_length(255).message("account.error.email_format")
    )]
    email: Sometimes<String>,
    /// Asked for, and looked at, only with a new address (`rules`).
    #[validate(invalid = "account.error.password_long")]
    current_password: Option<Password>,
    settings: Sometimes<UpdateSettings>,
}

/// The account's settings. The sharing defaults are read as 64-bit integers so out-of-range values
/// can be refused before narrowing them to the database's `smallint`.
#[laravel::input]
pub struct UpdateSettings {
    #[validate(
        required.message("api.error.required"),
        min_value(0).message("api.error.out_of_range"),
        max_value(2000).message("api.error.out_of_range")
    )]
    share_hide_ends_m: Sometimes<i64>,
    #[validate(required.message("api.error.required"))]
    share_gpx: Sometimes<bool>,
    // `null` is "never expires": `Present(None)`.
    #[validate(
        min_value(1).message("api.error.out_of_range"),
        max_value(365).message("api.error.out_of_range")
    )]
    share_link_days: Sometimes<Option<i64>>,
    #[validate(required.message("api.error.required"))]
    accept_friend_requests: Sometimes<bool>,
    // A missing measurement stays as it was. Sending null removes it.
    #[validate(
        min_value(10).message("api.error.out_of_range"),
        max_value(500).message("api.error.out_of_range"),
        decimal(0, 1).message("api.error.invalid"),
        invalid = "api.error.invalid"
    )]
    weight_kg: Sometimes<Option<f64>>,
    #[validate(
        min_value(50).message("api.error.out_of_range"),
        max_value(280).message("api.error.out_of_range"),
        invalid = "api.error.invalid"
    )]
    height_cm: Sometimes<Option<i32>>,
    map: Sometimes<UpdateMapChoices>,
}

/// What was pressed in the map's layers panel (`docs/app-api.md`, "The map's choices"). Each key writes its own
/// column and no other, so two devices that choose different things at once both keep theirs.
#[laravel::input(fills = User)]
pub struct UpdateMapChoices {
    #[fill(column = "map_layer")]
    #[validate(required.message("api.error.required"), invalid = "api.error.invalid")]
    layer: Sometimes<MapLayer>,
    #[fill(column = "map_routes")]
    #[validate(required.message("api.error.required"), invalid = "api.error.invalid")]
    routes: Sometimes<bool>,
    #[fill(column = "map_tracks")]
    #[validate(required.message("api.error.required"), invalid = "api.error.invalid")]
    tracks: Sometimes<bool>,
    #[fill(column = "map_heat")]
    #[validate(required.message("api.error.required"), invalid = "api.error.invalid")]
    heat: Sometimes<bool>,
    #[fill(column = "map_heat_friends")]
    #[validate(required.message("api.error.required"), invalid = "api.error.invalid")]
    heat_friends: Sometimes<bool>,
    #[fill(column = "map_paths")]
    #[validate(required.message("api.error.required"), invalid = "api.error.invalid")]
    paths: Sometimes<bool>,
    #[fill(column = "map_contours")]
    #[validate(required.message("api.error.required"), invalid = "api.error.invalid")]
    contours: Sometimes<bool>,
    #[fill(column = "map_huts")]
    #[validate(required.message("api.error.required"), invalid = "api.error.invalid")]
    huts: Sometimes<bool>,
    #[fill(column = "map_peaks")]
    #[validate(required.message("api.error.required"), invalid = "api.error.invalid")]
    peaks: Sometimes<bool>,
    #[fill(column = "map_avalanche")]
    #[validate(required.message("api.error.required"), invalid = "api.error.invalid")]
    avalanche: Sometimes<bool>,
    #[fill(column = "map_flood")]
    #[validate(required.message("api.error.required"), invalid = "api.error.invalid")]
    flood: Sometimes<bool>,
    #[fill(column = "map_landslide")]
    #[validate(required.message("api.error.required"), invalid = "api.error.invalid")]
    landslide: Sometimes<bool>,
}

impl ValidatesRequest for UpdateProfile {
    async fn authorize(request: &Request) -> laravel::Result<bool> {
        request.authenticated().await
    }

    /// Counts the request in the account's hour of lookups before the rules look anything up, when it
    /// asks for a username or an address other than the account's own. Past the limit the app and the web map
    /// get the `429` with `Retry-After`; the site's form gets the text key on the field it was about, as the
    /// login form does (`account.error.throttled`), because Inertia would show a bare error page for a `429`.
    ///
    /// The password of a new address is checked only behind that count, so it cannot be guessed any faster.
    ///
    /// The two lookups are added here, behind the count, and are not on the fields: when some other field of the
    /// request cannot be read, the framework drops what this method refuses and runs the fields' own rules.
    async fn rules(&self, request: &Request, mut rules: Rules) -> laravel::Result<Rules> {
        let Some(user) = request.user::<User>().await? else {
            return Ok(rules);
        };
        if self.changes_identity_of(&user)
            && let Err(throttled) = rate_limit::attempt(&identity_key(user.id), IDENTITY_LIMIT).await?
        {
            if request.expects_json() {
                return Err(throttled.into());
            }
            if self
                .username
                .present()
                .is_some_and(|username| *username != user.username)
            {
                invalid!("username" => "account.error.throttled");
            }
            invalid!("email" => "account.error.throttled");
        }
        if self.changes_address_of(&user) {
            rules = rules.field(
                "current_password",
                [
                    Rule::required().message("account.error.password_required"),
                    Rule::current_password().message("account.error.password_wrong"),
                ],
            );
        }

        // Another account's name or address is taken; the account's own is not.
        Ok(rules
            .field(
                "username",
                [Rule::unique(User::username)
                    .ignore(user.id)
                    .message("account.error.username_taken")],
            )
            .field(
                "email",
                [Rule::unique(User::email)
                    .ignore(user.id)
                    .message("account.error.email_taken")],
            ))
    }
}

impl UpdateProfile {
    /// Whether the request sends a username or an email address that differs from `user`'s own (both are
    /// lower-cased already). Sending one's own again is not a lookup of anything.
    fn changes_identity_of(&self, user: &User) -> bool {
        self.username
            .present()
            .is_some_and(|username| *username != user.username)
            || self.changes_address_of(user)
    }

    /// Whether the request sends another email address than `user`'s.
    fn changes_address_of(&self, user: &User) -> bool {
        self.email.present().is_some_and(|email| *email != user.email)
    }

    /// Saves what the request sent and leaves the rest as it was. A new address has not been confirmed by
    /// anyone, whatever the old one was. Returns the account as it is now.
    pub async fn save(self, mut user: User, locale: Locale) -> laravel::Result<User> {
        let new_address = self.changes_address_of(&user);
        // The account as the password was checked against it, to hold the row to (`User::standing`).
        let checked = new_address.then(|| user.clone());
        let mut update = user.update();

        if let Some(name) = self.name.present() {
            update = update.name(name.as_str());
        }
        if let Some(username) = self.username.present() {
            update = update.username(username.as_str());
        }
        // Only a new address is written: the one path to this column is the one that asked for the password.
        if new_address && let Some(email) = self.email.present() {
            update = update.email(email.as_str()).email_verified_at(None::<Timestamp>);
        }
        if let Some(settings) = self.settings.present() {
            // The rules have run, so both sharing defaults fit a `smallint`.
            let fits = |number: &i64| i16::try_from(*number).expect("a validated setting fits a smallint");

            if let Some(metres) = settings.share_hide_ends_m.present() {
                update = update.share_hide_ends_m(fits(metres));
            }
            if let Some(gpx) = settings.share_gpx.present() {
                update = update.share_gpx(*gpx);
            }
            if let Some(days) = settings.share_link_days.present() {
                update = update.share_link_days(days.as_ref().map(fits));
            }
            if let Some(accept) = settings.accept_friend_requests.present() {
                update = update.accept_friend_requests(*accept);
            }
            if let Some(weight) = settings.weight_kg.present() {
                update = update.weight_kg(*weight);
            }
            if let Some(height) = settings.height_cm.present() {
                update = update.height_cm(*height);
            }
            if let Some(map) = settings.map.present() {
                update = update.fill(map);
            }
        }
        let previous = refuse_clash(async move || {
            let previous = if let Some(checked) = checked {
                match checked.standing_with_address(true).await? {
                    // A reset or an administrator has set a new password since the old one was checked.
                    (Standing::PasswordChanged, _) => invalid!(current_password => "account.error.password_wrong"),
                    // Closed since this request was let in: nothing changes, and the next one finds no account.
                    (Standing::Banned, _) => return Ok(None),
                    (Standing::AsChecked, previous) => previous,
                }
            } else {
                None
            };
            update.await?;
            Ok(previous)
        })
        .await?;
        if let Some(address) = previous.filter(|address| address != &user.email) {
            security_mail::notify_address(user.id, &address, locale, Change::EmailChanged).await;
        }

        Ok(user)
    }
}

/// Deleting cannot be undone, so the password is asked for again: a phone left unlocked on a
/// table is not enough to remove the account.
#[laravel::input]
#[validate(authenticated)]
pub struct DeleteProfile {
    /// Older clients omit this choice and retain anonymous public routes.
    #[validate(invalid = "api.error.invalid")]
    pub remove_routes: Option<bool>,
    #[validate(
        required.message("account.error.password_required"),
        current_password.message("account.error.password_wrong"),
        invalid = "account.error.password_long"
    )]
    password: Password,
}

/// The profile in `locale`. The account itself is the shared `auth.user` prop
/// (`HandleInertiaRequests`); the page is not for search engines. The passkeys are the account's
/// own, with what a person needs to tell them apart: a name and two dates (`PasskeySummary`). So are the
/// places the account is signed in (`SignIn`). The settings are
/// saved from here one by one with `PATCH /account/me`, so the page has the words of what that can refuse.
pub async fn show(locale: Locale, session: Session, Authenticated(user): Authenticated<User>) -> laravel::Result<Page> {
    head::merge(private_head(locale.t("account.profile.title")));
    let (gravatar, legacy_gravatar) = super::gravatars::current(user.id).await?;
    let friend_requests = Friendship::incoming_count(user.id).await?;
    let passkeys = Passkey::of(user.id).await?;
    let sign_ins = SignIn::of_browser(user.id, Browser::row(&session), locale).await?;

    Ok(inertia::render(
        "account/Profile",
        props! {
            messages => locale.messages(&[
                "account.profile.",
                "account.gravatar.",
                "account.verify.",
                "account.settings.",
                "account.field.",
                "account.placeholder.",
                "account.password.",
                "account.delete.",
                "account.passkey.",
                "account.confirm.",
                "account.sign_ins.",
                "account.notice.",
                "account.forgot.title",
                "account.forgot.sent_own",
                "account.error.",
                "api.error.",
                "error.generic",
                "nav.",
                "common.",
            ]),
            languages => Locale::switcher(PATH),
            viewerId => user.id,
            friendRequests => friend_requests,
            emailVerified => user.email_verified_at.is_some(),
            gravatarOffered => laravel::config().section::<crate::config::gravatar::Gravatar>().lookups,
            verificationOffered => reset_by_email_offered(),
            verificationPending => super::email_verifications::pending(&session, &user),
            if legacy_gravatar { legacyGravatar => true, }
            if let Some(gravatar) = gravatar { gravatar, }
            passkeys => passkeys.iter().map(Passkey::summary).collect::<Vec<_>>(),
            signIns => sign_ins,
            settings => user.settings(),
            // Whether to show the way into `/admin`; the area itself checks again (`routes::admin`).
            admin => user.is_admin,
            canReset => reset_by_email_offered(),
        },
    ))
}

/// The form that edits the profile, in `locale`. The refusals it can get back are `account.error.*`.
pub fn edit(locale: Locale) -> Page {
    head::merge(private_head(locale.t("account.edit.title")));

    inertia::render(
        "account/ProfileEdit",
        props! {
            messages => locale.messages(&[
                "account.edit.",
                "account.field.",
                "account.placeholder.",
                "account.password.",
                "account.change_password.",
                "account.forgot.title",
                "account.forgot.sent_own",
                "account.error.",
                "error.generic",
                "nav.",
                "common.",
            ]),
            languages => Locale::switcher(EDIT_PATH),
            canReset => reset_by_email_offered(),
        },
    )
}

/// Saves the profile and goes back to it.
pub async fn update(
    locale: Locale,
    Authenticated(user): Authenticated<User>,
    Valid(form): Valid<UpdateProfile>,
) -> laravel::Result<Redirect> {
    form.save(user, locale).await?;
    inertia::flash("notice", "account.notice.saved")?;

    Ok(Redirect::to(locale.path(PATH)))
}

/// Deletes the account for good, after the password was checked, and goes to the landing page
/// with a full page load. What hangs on the account goes with it (`User::erase`), and the hashes of its
/// sessions and tokens are kept for 90 days so that its other devices are told it is gone.
pub async fn destroy(
    locale: Locale,
    auth: Auth<User>,
    inertia: Inertia,
    Authenticated(user): Authenticated<User>,
    Valid(form): Valid<DeleteProfile>,
) -> laravel::Result<Response> {
    // The browsers' rows go with the account; `logout` ends this request's session.
    user.erase_with_routes(form.remove_routes.unwrap_or(false)).await?;
    auth.logout().await?;
    inertia.clear_history();

    Ok(inertia
        .location(locale.path("/"))
        .into_response()
        .without_cookie(COOKIE))
}

/// The head of a page only its owner sees: a title, and nothing for a search engine to keep.
fn private_head(title: &str) -> Head {
    Head::new().title(title).hidden_from_robots()
}
