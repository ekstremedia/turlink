# Passkeys

People can sign in with a passkey instead of their password, on the site and in the mobile apps. A passkey made in one
place works in the other. Read this before you change signing in or build an app against the API.

The rules are in `src/support/passkeys.rs`, on top of the `webauthn-rs` library. The site and the API share them, so
both refuse the same things. The browser side is `resources/js/account/passkeys.ts`.

## One relying party for the site and the apps

A device binds each passkey to a domain, the relying party ID. The site and the apps share one. If you change it, every
passkey stops working.

| Setting | Default | Meaning |
| --- | --- | --- |
| `PASSKEY_RP_ID` | The host of `APP_URL` | The domain, without scheme or port |
| `PASSKEY_ORIGIN` | The origin of `APP_URL` | The address the browser reports |
| `PASSKEY_RP_NAME` | `TurLink` | The name a device may show |
| `PASSKEY_EXTRA_ORIGINS` | None | Android apps that may sign in, as `android:apk-key-hash:<hash>` |
| `PASSKEY_ANDROID_PACKAGE` | None | The package name, such as `com.example.trips` |
| `PASSKEY_ANDROID_FINGERPRINTS` | None | SHA-256 of the signing certificates, as `AA:BB:…` |
| `PASSKEY_APPLE_APP_IDS` | None | iPhone app IDs, such as `TEAMID.com.example.trips` |

Extra origins, fingerprints and app IDs can be lists with commas between. For the site alone, `APP_URL` is enough. On
your own machine use `localhost`, because an IP address does not work.

## How a ceremony works

Adding a passkey and signing in are both a ceremony of two requests. `options` returns a challenge, the device signs it,
and the second request sends the answer.

- The server keeps the challenge for five minutes and uses it once, whether the answer is right or wrong. On the site it
  is in the session, so `SESSION_DRIVER=cookie` is refused. For the API it is in the cache under a random `ceremony` ID,
  so all server processes must share `CACHE_STORE`.
- The device must check who is holding it, with a fingerprint, a face or a PIN.
- The passkey says whose account it is, so nobody types a user name.
- Every failed answer gives the same `422` with `account.error.passkey` on `credential`, which never tells if an
  account exists.

The server stores the public key, the credential ID, a random ID for the account, a counter, a name and dates. It never
sees the private key. A credential belongs to one account and is deleted with it.

### Counters

Some devices count their signatures. The count must then go up each time, because a lower one can mean a copied key.
Passkeys that are synced between devices always send zero, which is allowed. The row is locked while it is checked, so
two sign-ins at once cannot both pass with the same count.

## Add a passkey

A new passkey is a lasting way in, so a phone left unlocked must not be enough to add one. It needs the password or a
passkey from the last ten minutes. Otherwise the site answers `423` and asks, and the API wants `password`.

An account can remove its last passkey, since the password still works. Removing one signs nobody out. A new password
signs out other devices but keeps the passkeys. Signing in and adding a passkey send a mail to a verified address. The
[administration panel](administration.md#opening-the-panel) has a rule of its own.

## Approve an existing passkey for administration

At [the admin confirmation](administration.md#opening-the-panel) the email is read-only and identifies the account
to password managers. The server checks the signed-in account's password. The profile's separate reminder still
asks password managers to leave it alone because submitting it immediately starts adding a new credential.

Only a password checked at the admin prompt in this session permits approval. Both requests must fall within the
same two-hour confirmation. A login, a profile check, an approved passkey opening the panel and the local
development shortcut give no such permission. The optional offer can be skipped.

Approval has its own single-use, five-minute challenge. It lists only this account's unapproved passkeys. The
server verifies the signed answer, checks the administrator role under the account lock, then checks ownership,
eligibility and the counter under the credential lock. Only the answering row gains `opens_admin`. This does
not extend the confirmation. A passkey added on the website during an open confirmation still gets the flag
at registration. Revoking the role clears every flag in the same lock order.

## The site's own routes

They also exist under `/nn`, `/en` and `/es`, and kept their addresses when the profile page moved to `/profil`. Like
any form they need the CSRF token, or `Sec-Fetch-Site: same-origin` from the browser. The `POST` routes answer JSON, or
an empty `204` from `/profile/confirm`. The others go back to the profile.

| Route | Does |
| --- | --- |
| `POST /login/passkey/options`, `POST /login/passkey` | Sign in, and get the page to open next |
| `POST /profile/passkeys/options`, `POST /profile/passkeys` | Add one |
| `PUT` and `DELETE /profile/passkeys/{id}` | Rename, remove |
| `POST /profile/confirm` | Confirm with the password |
| `POST /profile/confirm/passkey/options`, `POST /profile/confirm/passkey` | Confirm with a passkey |
| `POST /admin/confirm/passkey/options`, `POST /admin/confirm/passkey` | Open the panel with an approved passkey |
| `POST /admin/confirm/approve/options`, `POST /admin/confirm/approve` | Approve the existing passkey used for this challenge |

The login page offers passkeys in the email field and with a button.

## The API's routes

| Route | Sends | Gets |
| --- | --- | --- |
| `POST /api/auth/passkey/options` | Nothing | `ceremony`, `publicKey` |
| `POST /api/auth/passkey` | `ceremony`, `credential`, `device` (optional) | `token`, `user` |
| `GET /api/passkeys` | | The account's passkeys |
| `POST /api/passkeys/options` | `password`, if the token is older than ten minutes | `ceremony`, `publicKey` |
| `POST /api/passkeys` | `ceremony`, `credential`, `name` (optional) | `201`, `passkey` |
| `PATCH` and `DELETE /api/passkeys/{id}` | `name` for `PATCH` | Rename, remove |

### Log in with a passkey

1. Ask for options. Give `publicKey` to Credential Manager on Android or AuthenticationServices on iPhone.
2. Send the answer as `credential`, in WebAuthn's JSON form (base64url without padding), and the same `ceremony`.
3. Keep the token in protected storage and send it as `Authorization: Bearer <token>`. `user` has `id`, `name`,
   `username` and `email`.

After a refusal, start again from step 1, because the challenge is spent.

### Add a passkey from the app

The steps are the same with the two `/api/passkeys` routes and a token. Send a `name` of at most 60 characters, or the
passkey is called "Passnøkkel" and a number. A name that is too long does not spend the challenge.

The site and the API have the same limits: 10 answers a minute, 60 requests for options to sign in, and 20 to add.
Signing in is counted by address, adding by account.
[The app API](app-api.md) has the rules every route shares.

## A banned account

A banned account gets `account.error.banned`, but only after the passkey has been checked, so nobody else can find out.
The API adds `contact_email` if `CONTACT_EMAIL` is set. Older sessions and tokens count as signed out.

## Let an app use the site's passkeys

A phone only lets an app use a domain's passkeys if the domain names the app. The site makes two files for that from
the settings above. Each is a `404` until its settings are filled in.

- `/.well-known/assetlinks.json` for Android needs the package name and a fingerprint.
- `/.well-known/apple-app-site-association` for iPhone needs the app IDs. It also lets the app open links to shared
  trips (`/t/…`), and no other page.

Android also needs each certificate in `PASSKEY_EXTRA_ORIGINS`. This turns a fingerprint into that form:

```shell
printf 'android:apk-key-hash:%s\n' \
  "$(printf %s "AA:BB:…" | tr -d : | xxd -r -p | openssl base64 -A | tr '+/' '-_' | tr -d =)"
```

### Check that a signed app is trusted

Debug, release and store builds have different certificates. List each one you use.

```shell
apksigner verify --print-certs app-release.apk
curl -i https://example.com/.well-known/assetlinks.json
```

The second must answer `200` without a redirect, and contain the SHA-256 from the first. There it is in capitals with
colons between, as in the setting.

## Tests

`tests/passkeys.rs` and `tests/api_passkeys.rs` run whole ceremonies against the app with a software authenticator that
signs with real keys: expired and reused challenges, a wrong origin, counters, two sign-ins at once, limits and the
association files. `tests/bans.rs` covers banned accounts. `tests/admin.rs` checks approval and revocation.

`tests/unit/passkeys.test.ts` tests the browser module, and `tests/browser/passkeys.spec.ts` the built app with Chrome's
virtual authenticator. Try real phones and password managers by hand.
