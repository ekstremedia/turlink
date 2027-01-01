# Administration

`/admin` is where the people who run a site handle accounts, registration, submitted routes and reports. The rules for
changing the panel are in [`src/http/handlers/admin/AGENTS.md`](../src/http/handlers/admin/AGENTS.md).

## The first administrator

Nothing in a browser can make an administrator. Register the account on the site, then run the command where the site
runs. Write the username without its `@`.

```shell
make cmd c='admin:grant <username>'                     # the Docker stack
./target/release/turlink-web admin:grant <username>     # a native server
```

On your own machine, [`.env` can name an administrator](getting-started.md#accounts-that-are-always-there) that every
local site gets.

`admin:revoke` takes it back. Both count from the account's next request. A banned account cannot be made an
administrator.

A production site starts with registration closed. [The first account](self-hosting.md#the-first-account) says how to
make one anyway.

## Opening the panel

The panel puts your passkey first whenever the account has one and the browser supports WebAuthn. Any passkey on
the account opens the panel directly after device verification. Below it sits a password field, with the account
email kept off screen for password managers. The panel stays open for two hours on this device. A local site
outside Docker skips the question. For anyone else who is signed in, `/admin` is a `404`.

When the two hours are over, a page that is open asks again over itself as you press a button or save a field. Nothing
is done before you confirm. Then the same change is sent, and what you typed is still there.

If an administrator has no passkey yet, confirming with the password offers to add one on that device. **Skip**
takes you straight to the page you asked for. `admin:revoke` immediately closes `/admin` on the next request.

## What administrators see

| They see | They never see |
| --- | --- |
| Name, username, email, two settings, when the account was made and last seen | Private trips, tracks and positions |
| The number of trips, friends, passkeys and sign-ins | Which trips are shared, and with whom |
| The latest 50 sign-ins, with device and time | Passwords and tokens |
| Submitted copies of routes, and the place a report is about | The trip a route was made from |

## Accounts

Under **Users** an administrator can create an account, change its fields, sign it out everywhere, give it a new
password, ban it or delete it. A new password is shown once. Administrators' accounts cannot be changed here, not even
your own.

**Ban** signs the account out everywhere, its live sharing and public links stop, and its published routes are hidden.
Trips, friendships and shares stay, and friends see no difference. An optional note is for administrators only, and is
erased when the ban is lifted. Somebody who signs in with the right password or passkey is told that the account is
banned, and where to write if `CONTACT_EMAIL` is set.

**Delete** cannot be undone. The trips go with the account. A published route stays, without author, date and duration.
If the account was banned, its routes go too.

## Opening and closing registration

The panel's front page has a switch for new accounts, on the site and in the apps. In production, people can register
only when the switch is on and [every legal setting](self-hosting.md#settings) is filled in.

While registration is closed, administrators can still create accounts. The switch is stored in the database, so a
restart does not change it. A second switch opens and closes the submission of routes.

## A lost password

People reset their own, with a link by email that works once within an hour. This needs a real mailer. While
`MAIL_MAILER` is `log`, a production site does not offer it.

For an administrator, or when no email arrives, use the command:

```shell
make cmd c='account:password <username>'                     # the Docker stack
./target/release/turlink-web account:password <username>     # a native server
```

It prints a new password once and signs the account out everywhere. Passkeys stay, and a banned account stays banned.

## Reviews

At `/admin/turforslag`, search and sort pending routes, reports and photos together. The oldest items appear first.
Open review tabs refresh through private WebSocket hints. Only the guarded page supplies the rows.
Sender links open a public contributor page when available and the admin account page otherwise.
Photo approvals and declines send one email per uploader and route.
Select up to 25 routes and photos on the current page to publish together. You can also decline a selection of
photos. Reports need individual review. If any item has already been decided, the whole batch is cancelled.
What the sender says a photo shows stands beside it and is published with it. A photo whose text has changed since
you selected it leaves the selection and cancels any open bulk confirmation. A route submitted with photo descriptions
requires individual review. Open it in the queue to read the descriptions before approving it.

- Open the current version and choose **Approve and publish**. This records the review and approval together.
- For a change to a published route, compare it with the version the editor started with. The dashed line shows the
  other path. The comparison remains available from the decision in the log.
- New, changed and removed places have separate groups. Select an entry to zoom to its position. Unchanged
  places stay with the route details.
- Each moved place shows the distance in metres. Choose **Show move on map** to see **Before** and **After**
  together, joined by a dashed line. If moving one place is the only change, the map opens on it automatically.
- Declining a proposal sends the reason to the editor. Taking a route down sends the reason to its owner.
- Open a report to see the observation date, message, audience, optional pin and up to three photos. Press a
  thumbnail to inspect the full image. Check the pictures for personal details before approving.
- **Approve and publish** shows the message and its photos anonymously. A pin opens the dated report on the map.
  **Only TurLink** and privacy reports cannot be published. **Accept without publishing** closes any pending
  report privately. **Decline** requires a reason. The reply goes only to the sender with every decision.
  Mark a published report as resolved to remove it and revoke its photo addresses.
- A report belongs to the line it was made for. It stays when the author only corrects the text. Before you approve a
  version with another line, the page says how many published reports leave the route.
- A report that waits for a line the route no longer has cannot be published. The page says which version it is about. If
  it still applies, dismiss it and ask the sender to report it again.

With a real mailer, administrators get an email about each submission. The sender gets a receipt and a decision email.
Each administrator gets alerts in the language of their last website sign-in, with Bokmål as the default.
The report alert to administrators links to the queue and contains no message, location or photos. For a route it holds
the title, a drawing of the line with blue pins for places and, to administrators, the sender's username.
When an edit is published, the editor and the original uploader each receive the editor's note and one comparison
in their own language. Purple cameras on the drawing mark the public photo positions on the updated route.
The drawing highlights changed features and fades the rest. Photo changes count from the previous approval.
An uploader who edits their own route gets one message.

Confirmed administrators can open a pending thumbnail on the map and approve the full photo there.
The route and place galleries use the same review decision, audit log and email as the queue.
The viewer links the sender’s username to a public route or photo byline when one exists. Otherwise it shows the username alone.
The map loads up to 100 pending photos for the selected route, oldest first. Open the queue for declines or corrections.

The queue labels marker submissions with the place icon and type. The review dialog shows the place name.
Open a photo thumbnail to inspect the full image and its pin on the published route. The route link opens in
a new tab so you can keep your selection. Approval publishes the photo in both sizes. The uploader gets one email per route
with the approved thumbnails in route order, each beside its own pin and distance. Only regular route photos can be repositioned.
Clicking away from the route keeps your correction. If the route changes before approval, reopen the photo and check the new line.
Photos for catalogue entries that are no longer current leave the queue and cannot be approved from an older page.
A marker photo stays at its place when approved, including when the place is off the route. A decline leaves it in
the uploader’s private gallery. The queue excludes private trip and
plan photos. Photos selected when submitting a new route remain part of the route decision.

## The log

`/admin/logg` shows who did what to which account, when, and the names of the changed fields. It never holds a value,
password, token, note or position. A row about a route opens the submitted copy. Rows are kept for twelve months.
