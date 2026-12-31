//! A passkey: a credential an account can log in with instead of the password (`docs/passkeys.md`).

use laravel::db::Json;
use laravel::model::{BelongsTo, model};
use laravel::str::Uuid;
use laravel::time::Timestamp;
use serde::Serialize;
use webauthn_rs::prelude::Passkey as Credential;

use crate::models::User;

/// One credential of one account. The browser or the phone keeps the private key; the row holds
/// the public key and the signature counter (`credential`), found again by `credential_id`.
///
/// Nothing but the name and the two dates ever reaches a page (`Passkey::summary`), so the
/// credential and its ids are skipped when the model is serialised.
#[model]
pub struct Passkey {
    pub id: u64,
    pub user_id: u64,
    /// The opaque id the authenticator keeps for the account, the same on every passkey of it. It is
    /// what a login by passkey (no email typed) says about who is logging in.
    #[serde(skip)]
    pub user_handle: Uuid,
    /// The id of the credential, unique across all accounts (the index `passkeys_credential_id_unique`).
    #[serde(skip)]
    pub credential_id: Vec<u8>,
    #[serde(skip)]
    pub credential: Json<Credential>,
    /// What the person calls it ("Mari's phone"), 1–60 characters; they can change it.
    pub name: String,
    pub last_used_at: Option<Timestamp>,
    /// Whether it can open `/admin`. Granted at web registration while the door is open or by a
    /// separate assertion after the admin password check. Revoking the role clears it.
    #[default]
    #[serde(skip)]
    pub opens_admin: bool,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,

    #[belongs_to]
    pub user: BelongsTo<User>,
}

/// What a page or an app screen shows of a passkey: no key material, no ids but its own.
#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct Summary<'a> {
    pub id: u64,
    pub name: &'a str,
    pub created_at: Timestamp,
    pub last_used_at: Option<Timestamp>,
}

impl Passkey {
    /// The passkey as a page may show it.
    pub fn summary(&self) -> Summary<'_> {
        Summary {
            id: self.id,
            name: &self.name,
            created_at: self.created_at,
            last_used_at: self.last_used_at,
        }
    }

    /// The passkeys of an account, oldest first: the order the person made them in.
    pub async fn of(user_id: u64) -> laravel::Result<Vec<Passkey>> {
        Passkey::query()
            .filter(Passkey::user_id.eq(user_id))
            .order_by(Passkey::id.asc())
            .get()
            .await
    }

    /// The passkey `id` if it is `user_id`'s, or a 404. Anyone else's looks the same as one that is not there.
    pub async fn owned_by(user_id: u64, id: u64) -> laravel::Result<Passkey> {
        Passkey::query()
            .filter(Passkey::id.eq(id) & Passkey::user_id.eq(user_id))
            .first_or_fail()
            .await
    }

    /// The passkey with this credential id, whoever it belongs to: the lookup of a login, served by
    /// the unique index on `credential_id`.
    pub async fn with_credential_id(credential_id: &[u8]) -> laravel::Result<Option<Passkey>> {
        Passkey::query()
            .filter(Passkey::credential_id.eq(credential_id.to_vec()))
            .first()
            .await
    }

    /// [`Passkey::with_credential_id`], with the row locked until the transaction it is called in ends
    /// (outside one the lock is gone at once). What reads the counter in order to write it reads it so.
    pub async fn lock_with_credential_id(credential_id: &[u8]) -> laravel::Result<Option<Passkey>> {
        Passkey::query()
            .filter(Passkey::credential_id.eq(credential_id.to_vec()))
            .lock_for_update()
            .first()
            .await
    }
}
