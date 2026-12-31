# Being found, read and shared

How search engines find TurLink's public pages, and what shows when somebody shares a link. Read this before you make a
page or change a title. `tests/public_pages.rs` holds every page to these rules.

## A new page

If the page is for people who do not know TurLink yet, it is public:

1. Add it to `PublicPage` in `src/support/public_pages.rs`. It is then in `/sitemap.xml` and `/llms.txt`, and tested.
2. Its handler calls `head::merge(PublicPage::….head(locale))`, which gives the title, the description, the canonical
   address, the four languages and the preview. Only `twitter:card` stands in the view.
3. Its route goes in `src/routes/pages.rs`: no session, no cookie, an ETag.
4. Its words are in the HTML the server sends. A page that is mostly text is a plain view, like `/om`.
5. Another public page links to it with an ordinary `<a href>` whose words say where it leads.

If it is not, add it to `NOT_LISTED` in `tests/public_pages.rs` with the reason, or to `SIGNED_IN`. If anyone with the
address can open it and it is not for everyone, it also answers `noindex`: `Head::hidden_from_robots`, or the
`keep_private` middleware for what must not be stored either.

The tests fail on a page in neither list.

## The rules

| What | Rule | Why |
| --- | --- | --- |
| Title | What you can do there, in the words people search with. 20 to 65 characters, counting the " · TurLink" that the framework adds | A search result cuts a longer one |
| Description | One or two true sentences, 50 to 160 characters | It is shown under the title |
| Both | Different on every page of a language | Two alike look like the same page |
| Words | One `<h1>`, and what the page is for, can be read without scripts | Most AI crawlers run none |
| The same for all | A robot gets the words a person gets | Search engines punish anything else |
| Languages | One address for each, and each names the others (`Locale::head`) | Otherwise the wrong one is shown |
| An answer | The question is a heading, and the first sentence under it answers | Easy to quote |

A Vue page has no words until its script has run. `/rediger-kart` therefore sends its first ones (`opening` in
`resources/views/app.html`), and `/kart`, which is all map, says what it is in a `<noscript>`.

Robots are welcome, the AI ones too. Do not add a `Disallow` to `public/robots.txt` for a page that must not be found: a
robot has to be let in to read its `noindex`.

There are no analytics, no scripts from another host, and no dates in the sitemap, since we have no true ones.

## Published routes

About links to the directory at `/ruter`. It links to 40 routes at a time, including short ones.
The next page uses the last route code as its cursor. Only the directory's first page is in the sitemap.

A route lives at `/ruter/<name>-<code>`. Only the 22-character map code finds it. An old spelling redirects with
`301` after the server has checked that the route is public. The heading keeps the submitted name. The title adds
the activity and a nearby place and can be longer than a search result. The area comes from the basemap near the
public start or a named stop on the route. If neither is available, leave the area out. The description includes
the distance, known climb and an excerpt of the submitted text.

All four languages show the same submitted text. The approved version's submission language is the best available
indication of its language. Only that address is canonical and enters the sitemap. A description needs 100 characters
apart from whitespace, roughly a couple of sentences, before the route can be indexed. Shorter ones answer
`noindex`. The server writes the route, photos, profile, `TouristTrip` and `BreadcrumbList` into the HTML.
The share image uses the approved outline and public pins.

The fixed part of the sitemap stays in memory. Browsers and proxies can store the XML, directory, route and image,
but must revalidate their ETags with each use. The SQL view checks publication, bans and the
[notice to earlier uploaders](route-catalogue.md#opening-route-pages) before even a conditional request can succeed.

## A shared link

`public_pages::preview` writes the tags that X, Facebook, LinkedIn, Slack and iMessage read. The card has the page's own
title and description. Its picture, `public/images/share.jpg`, is made by `npm run share-image`. The services keep it
for a long time, so a changed picture gets a new file name.

**A shared trip** (`/t/{code}`) has a card too, and is `noindex`. The services keep a card after the share is taken
back, so it says nothing of the trip: not whose it is, not its name, not its place.

**A live walk** (`/w#CODE`, and older links to `/live#CODE`) has the same picture and is `noindex`. The code stays in
the fragment, which a browser never sends. If the walker chooses to show a map, the link is `/w/{preview}#CODE`. Its
picture shows the trail that is shared, and the position only if that is shared too. It never shows names or a planned
route, and its id does not open the walk. Ending the share stops new downloads, but services may keep their copies.

[Facebook's debugger](https://developers.facebook.com/tools/debug/) and
[LinkedIn's inspector](https://www.linkedin.com/post-inspector/) show a card, and fetch the page again.

## Moving a page

A page has one address in Bokmål, the same under `/nn`, `/en` and `/es`. An address that is given up gets a row in
`src/support/moved.rs`. Every language then answers it with `301` to the new one, with the query and the fragment kept,
and no session. Set `private` on a row whose address holds an id or a token, or is an account's or the panel's page.

- A row is never taken out: shared links, mails and exported GPX files keep the old address.
- Only what is read moves. A form's endpoint keeps its address, so that a tab open during a deploy still works. The one
  exception is the lock of the hidden page, whose POST moved from `/tech-stack` to `/teknologi` with it.
- Our own links go straight to the new address: `tests/addresses.test.mjs` and `tests/public_pages.rs` check it.

**`/gpx` is the one exception.** It moved to `/rediger-kart` without a redirect and serves the same page, whose
canonical address is the new one. A copy of the tool installed from `/gpx` keeps its scope, and an iPhone would open a
redirect out of it in a browser sheet, perhaps without the projects saved in the app. An ordinary tab changes its
address bar itself. Only `/rediger-kart` is in the sitemap.

## After a deploy that adds or renames a page

In Google Search Console, inspect the new address and request indexing, and send in the sitemap again.
