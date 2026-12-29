# Accounts, trips and sharing

For work on an account, a sign-in, a trip or who may see it, wherever the code is. The rules for every change are in
[the main file](../AGENTS.md), and the administrators' pages have [their own](http/handlers/admin/AGENTS.md).

## Accounts and signing in

- **Do not tell a stranger whether an account exists.** Signing in and asking for a new password answer the same either
  way, and every friend request that cannot be made gets the same refusal. Two places do say that a username or an email
  address is taken: signing up and the profile form. Each is limited to 20 tries an hour. Do not add a third.
- **A new email address needs the password**, and the old verified address hears about it. Security mail goes out only
  after the change is saved (`src/support/security_mail.rs`).
- **Each signed-in browser has a row** in `browser_sign_ins` and a cookie of its own, so that one can be ended and the
  others stay. `Browser::sign_in` makes it. The framework's remember cookie is never used. `models::SignIn` is the one
  place that lists and ends sign-ins.
- **A recent sign-in** is asked for before a passkey is added (`src/http/middleware/recent_sign_in.rs`). Call
  `recent_sign_in::record` only where a password or a passkey has just been checked.
- **Sign-up** needs both the administrator's switch and approved legal notices (`features::can_register`).
  Both public registration routes and the signup username suggestion use `while_registration_is_open` to spend
  a fresh ALTCHA proof before any account lookup. Keep them in the same `register` throttle bucket. Keep the
  signed profile in `support::registration_proof` compatible with all three clients.
- **A deleted account's devices** are told that it is gone. Only a hash of their tokens is kept, for 90 days.

## Passkeys

They come in addition to the password. [Passkeys](../docs/passkeys.md) has the rules for the site and the apps, and the
settings they need.

## The two mounts, `/api` and `/account`

The same handlers are mounted twice (`src/routes/trips.rs`).

| | `/api` | `/account` |
| --- | --- | --- |
| For | The apps | The web map |
| Signed in by | A bearer token, stored only as its SHA-256 | The site's session |
| A write needs | The token | The CSRF token or `Sec-Fetch-Site: same-origin` |

Both answer JSON, never a redirect. What a person should read in a refusal is a text key. What an owner reads, and every
refusal, is `private, no-store`. [The API](../docs/app-api.md) is the contract.

## Shares, friends and blocks

- **Read [Privacy](../docs/privacy.md) first.** It says who reads what of a trip, and ends with the rules a change must
  keep.
- **The cuts are rebuilt under the trip's lock** when a share or the points change (`trip_cut::refresh`).
- **The friends' heatmap reads the cells and the shares apart**, on purpose: as a join, the database planner chose one
  that took seven seconds. The order of the two matters when a share changes in between (`src/models/trip_cell.rs`).

## Trips

- **A batch of points is decided from `next_seq` under the trip's row lock** (`Trip::lock`), never from a key conflict.
  A lower number is ignored, so that a deleted stretch cannot come back.
- **A cut end stays cut.** Points after `trips.cut_after_seq` are acknowledged and not stored.
- **While a walk is recorded,** its numbers grow from each batch and the trip's row. `Trip::refold` works them out again
  from the stored points when the walk ends.
- **A name that a person typed is never replaced.** Otherwise it is the date, with a place from our own map tiles if one
  is near. The ends that the account hides do not count, so that the name does not point at a home.
