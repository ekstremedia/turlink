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
| Title | What you can do there, in the words people search with. 20 to 65 characters, counting the " · TurLink" that the framework adds | Keep the main point in view on a small screen |
| Description | One or two true sentences, 50 to 160 characters | A search engine may use it for the snippet |
| Both | Different on every page of a language | Two alike look like the same page |
| Words | One `<h1>`, and what the page is for, can be read without scripts | Most AI crawlers run none |
| The same for all | A robot gets the words a person gets | Search engines punish anything else |
| Languages | One address for each, and each names the others (`Locale::head`) | Otherwise the wrong one is shown |
| An answer | The question is a heading, and the first sentence under it answers | Easy to quote |

The editor sends its opening panel in HTML. Both tools include the same directions in `resources/views/app.html`
for a visitor without scripts and in `AboutDialog.vue` for a visitor who opens Help or About. Keep the links to the
other tool and the questions page usable both ways. Check the HTML and the rendered page, since
[Google also reads the page after JavaScript runs](https://developers.google.com/search/docs/crawling-indexing/javascript/javascript-seo-basics).

Robots are welcome, the AI ones too. Do not add a `Disallow` to `public/robots.txt` for a page that must not be found: a
robot has to be let in to read its `noindex`.

There are no analytics, no scripts from another host, and no dates in the sitemap, since we have no true ones.

## Which page answers a search?

Introduce TurLink as a hiking map of Norway. Give each page a job of its own. These are examples of how people
might ask in each language. Check them against Search Console as more searches come in.

| Page | Bokmål | Nynorsk | English | Español |
| --- | --- | --- | --- | --- |
| `/` | gratis turkart, turapp for å dele turer | turkart for Noreg, turar i nærleiken | free hiking map of Norway, share a hike | mapa de senderismo de Noruega, compartir rutas |
| `/kart` | turkart på nett, merkede stier i Norge | merkte stiar, ta opp tur med GPS | Norway hiking map, find marked trails | rutas señalizadas, grabar una ruta con GPS |
| `/ruter` | turforslag fra turgåere | turforslag frå turgåarar | hikes suggested by walkers | rutas propuestas por senderistas |
| `/rediger-kart` | åpne og redigere GPX-filer | opne GPX-fil, teikne ei rute | edit a GPX track, draw a route on a map | editar un archivo GPX, trazar una ruta |
| `/om` | hvordan åpner jeg en GPX-fil? | kven kan sjå turane mine? | do I need an account to record a walk? | ¿cómo abro un archivo GPX? |
| `/kilder` | hvor kommer kartet fra? | kvar kjem turrutene frå? | Norway trail data sources | fuentes del mapa de senderismo |
| `/oppdateringer` | nytt i TurLink | nytt i turkartet | TurLink updates | novedades de TurLink |
| `/personvern` | deling av posisjon | kven ser kvar eg er? | location privacy | privacidad de la ubicación |
| `/vilkar` | bruksvilkår | vilkår for bruk | terms of service | condiciones de uso |
| `/tilgjengelighet` | turkart for blinde og svaksynte | turkart med skjermlesar | accessible hiking map, screen reader | mapa de senderismo accesible |

The sitemap has ten fixed pages in four languages, and one address for each
[published route](#published-routes) with enough text. Neither a location after `#` nor a selection such as `?r=…` belongs
in a sitemap address or an alternate. For links within the site use `BROWSER_MAP` (`/kart/`) so Android stays in
the browser. Its canonical address is `/kart` in the same language.

Only approved, published suggestions get a [route page](#published-routes). Use the real route name and area, as in “tur til …”, “tur i …”, “hike to …” or
“ruta a …”. Leave Kartverket trails on the map. Keep shared walks, profiles and author pages out of search.

## Structured data

The home pages identify one [WebSite](https://developers.google.com/search/docs/appearance/site-names) at
`https://turlink.no/` and use the same [Organization](https://developers.google.com/search/docs/appearance/structured-data/organization)
and logo as About. The editor's `WebApplication` has the name from its install manifest, the visible introduction,
the page language and its canonical address. Only describe what a visitor can verify. The JSON-LD loads no code.

Check the public URLs with the [Schema.org validator](https://validator.schema.org/) and
[Rich Results Test](https://search.google.com/test/rich-results) after deployment. The latter checks supported
Google features. Use Schema.org for the site name. The editor has no published reviews or ratings, so do not
expect a [software app rich result](https://developers.google.com/search/docs/appearance/structured-data/software-app).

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

## Checking a release in Search Console

1. In **Sitemaps**, check that `https://turlink.no/sitemap.xml` was submitted, read successfully and lists the
   expected number of URLs. Submit it if missing. A successful read alone says nothing about indexing.
2. [Inspect](https://support.google.com/webmasters/answer/9012289) the home page, `/kart`, `/en/kart` and
   `/rediger-kart`. Compare the declared canonical with Google's choice in the indexed result. Use **Test live URL**
   and **View tested page** to check the rendered heading, help, links and screenshot. Request indexing for changed
   canonical pages once they work.
3. Under **Pages**, open each exclusion reason to see examples. Check that old addresses redirect to the right
   language and the destination is indexable. For duplicates, compare both URLs before changing redirects.
4. In **Search results**, compare queries, pages, countries and devices over equal periods. Include the old paths
   when comparing across a move. Use the chart for site totals, since [pages are counted separately](https://support.google.com/webmasters/answer/7576553).
5. Read **Core Web Vitals** separately for mobile and desktop. Until there are enough visits, use
   [local measurements](performance.md#how-to-measure). Label simulated interactions separately from field INP.

Keep raw exports out of the repository. Record dates and aggregate results only, with no private URLs or account details.
