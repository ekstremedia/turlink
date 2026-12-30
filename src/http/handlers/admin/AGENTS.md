# The administrators' area

`/admin` covers accounts, totals, route submissions, reports and the log. The rules for every change are in
[the main file](../../../../AGENTS.md), and those about accounts and trips in [`src/AGENTS.md`](../../../AGENTS.md).

**An administrator is a stranger to other people's trips.** `TripPolicy` has no exception for them, and the pages show
no private trip, share or token. A place is shown only in what somebody sent in, a route or a report.
[Administration](../../../../docs/administration.md#what-administrators-see) has the whole list.

- **Who gets in.** `users.is_admin`, set only by the commands `admin:grant` and `admin:revoke`, and by
  `dev:accounts` on a developer's own site. A guest is sent to log in, and anybody else gets an ordinary `404`. The door
  then asks for the password or a passkey again, except on a developer's own site. Both guards sit on route groups, never on one route.
- **Changing an account** locks it through `users::editable`, which refuses administrators and oneself.
- **The log** is written in the same transaction as the change (`AdminAction::record`). It names fields, never a value,
  address, token, note or position.
- **A generated password** is shown once, as JSON, and never as a page prop or a flash message.
- **Registration** has one switch. `while_registration_is_open` guards the sign-up of the site and of the API, not the
  panel's own form. A new way to sign up needs it too.
- **Banning an account** (`User::ban`) ends its sign-ins and live sharing. A sign-in says `account.error.banned` only
  after the password or passkey was right. Add new cases to `tests/bans.rs`.
- **A new page** is a route in `modules()`, a handler that calls `super::title`, a page inside `AdminShell.vue`, texts
  in four languages and a row in `ROUTES` in `tests/admin.rs`.

## The simulated walker's panel

`/admin/mark` runs the tools of [the simulated walker](../../../../docs/agent-tools.md) on a developer's own site.

- `developer_site_only` guards the route group. The tools refuse a production machine by themselves as well.
- The panel runs a fixed list of commands without a shell (`mark::Tool`, `bin/agent/mark-panel.mjs`). Never write a
  second version of what a tool does.
- `/mark-browser` signs a browser in, so it has the same guard, answers on `127.0.0.1` alone and needs a secret that
  works once.
- Only what a tool confirms is announced and logged.
- The time limits depend on each other, from the shortest question to the server's own shutdown.
  `tests/mark_panel.test.mjs` holds their order.
