# Being found, read and shared

How search engines find TurLink's public pages, and what shows when somebody shares a link. Read this before you make a
page or change a title. `tests/public_pages.rs` holds every page to these rules.

## A new page

If the page is for people who do not know TurLink yet, it is public:

1. Add it to `PublicPage` in `src/support/public_pages.rs`. It is then in `/sitemap.xml` and `/llms.txt`, and tested.
2. Its handler calls `head::merge(PublicPage::….head(locale))`, which gives the title, the description, the canonical
   address, the four languages and the preview. Only `twitter:card` stands in the view.
3. Its route goes in `src/routes/pages.rs`: no session, no cookie, an ETag.
4. Its words are in the HTML the server sends. A page that is mostly text is a plain view, like `/about`.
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

A Vue page has no words until its script has run. `/gpx` therefore sends its first ones (`opening` in
`resources/views/app.html`), and `/map`, which is all map, says what it is in a `<noscript>`.

Robots are welcome, the AI ones too. Do not add a `Disallow` to `public/robots.txt` for a page that must not be found: a
robot has to be let in to read its `noindex`.

There are no analytics, no scripts from another host, and no dates in the sitemap, since we have no true ones.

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

## After a deploy that adds or renames a page

- In Google Search Console, inspect the new address and request indexing.
- An address that is given up answers with a permanent redirect to the new one, in every language.
