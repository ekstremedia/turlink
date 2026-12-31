# Working offline

Two parts of TurLink go on without a connection: the GPX tool, and a walk that is being recorded.

| Page | Without a connection |
| --- | --- |
| `/rediger-kart` | Opens after one earlier visit. Files can be opened, edited, saved and exported. |
| `/kart` | Does not open, but a page that is already open goes on recording. |
| Everything else | Needs a connection. |

The map in the GPX tool shows what has been looked at before, and says so. Importing a recorded walk and the routes
saved on the account need a connection, because both first check who is signed in. The recorder saves each position on
the device first and sends it when the connection is back. [The map's rules](map-screen.md) say how.

The tool can be installed as an app, with a manifest for each language (`src/http/handlers/gpx.rs`). Where the browser
supports it, the installed app opens `.gpx` files from the computer. They are read in the browser and not uploaded.

## The worker: an allow-list

A service worker (`resources/js/sw/`) answers for the files it knows and lets every other request pass. The list is in
`resources/js/sw/routes.ts`. That is what keeps a signed-in or shared page out of the cache: nobody wrote a rule for it.

| Kept on the device | Answered from |
| --- | --- |
| The tool's page and manifest, in the languages visited | The network. After 4 seconds or on a failure, the copy |
| Scripts, styles and WebAssembly with a hash in the name | The copy |
| The example trip, icons, fonts, map style and label glyphs | The copy, refreshed in the background |
| Map tiles that have been looked at | The copy, up to 100 MB |

It never keeps answers from the API or the account, shared trips, the satellite layer, anything from another host, or
an address with a query string (except the `?lane=` of a [map tile](map-tiles.md#how-the-app-serves-the-tiles)). The
page itself is kept only if the server marks it `public`.

`bin/sw-plan.ts` decides which files are downloaded in advance: what `Gpx.vue` reaches in the build, and the list
`STATIC_FILES`. A new file without a hash must be added there and in `routes.ts`. If one file is missing the install
fails and the old version goes on, so deploy a build as a whole.

### Registrations of one script

A worker controls the pages under its scope, and a scope is the beginning of a path. The front page must not be under
any, so there is no registration for `/`. The page registers the worker for its own language (`/rediger-kart`,
`/nn/rediger-kart`, `/en/rediger-kart` or `/es/rediger-kart`) and for `/build/assets/`. The last one is for the GPX
reader and MapLibre's own workers, which are only controlled when their script is inside the scope.

The tool's first address, `/gpx` and the same under each language, keeps its four scopes (`resources/js/sw/names.ts`).
An installed copy stays there and goes on registering it. A registration left there by an ordinary tab is asked to
update from the new page. Each scope keeps its own cached document, so updating one never removes another's offline copy.
The manifest keeps the old address as its `id`, so a browser sees the same app.

Registration waits until the page is idle, because it downloads a few megabytes. It does not happen on the Vite
development server, over plain HTTP on anything but `localhost`, or when the browser is set to save data.

## Tiles: ranges, not files

The map reads small byte ranges of two large archives, and the browser's cache cannot store a partial answer. The worker
stores each range as a whole answer under an address of its own (`/__tiles__/<archive>/<first>-<last>`) and gives it back
as the partial answer it was (`resources/js/sw/tiles.ts`).

- Only archives with a version in the name, under `/tiles/` on the site's own address, are kept. With another
  `TILES_URL` the map has no tiles offline.
- Over 100 MB, the ranges that have been unused the longest go first.
- Never [replace a published archive](map-tiles.md#build-the-real-tiles): devices would keep ranges of the old file.

## Updates: a new version waits

The browser asks for `/gpx-sw.js` at each visit. A changed file is a new version. It installs beside the old one and
waits, because an open trip still needs the old version's files.

The page then says that a new version is ready. With no trip open there is also a button to use it now. The worker
refuses while another tab has the tool open in the same language, and the page says so. Without the button, the new
version takes over when the last tab is closed. It deletes files that no kept page needs, but not map tiles.

The worker for `/build/assets/` takes over at once, because a hashed file never changes under its name.

## Named GPX projects

The tool keeps work in the browser's IndexedDB and never sends it by itself:

| What | Database | Removed by |
| --- | --- | --- |
| One draft: the last trip edited, saved as you work | `turlink-gpx` | "Remove from this device" |
| Projects saved under a name | `turlink-gpx-projects` | Deleting the project |

"Remove from this device" also deletes the map tiles. A draft or project holds the original file and the list of
edits, so undo works after it is opened again. An old tab cannot overwrite or delete a newer save of a project. All tabs
share the one draft, so editing another trip replaces it. Clearing the site's data in the browser deletes everything.

The page deletes a draft by itself only when it was read and found damaged, when an older version of the tool made it, or
when a drawn route is undone until nothing is left. A tool that could not start, a storage that does not answer and a
page older than the draft leave it where it is. Until the storage has said what is kept, the page writes nothing over it.
An edit command that the page does not yet know also leaves the draft intact, even within a gesture.
A draft that is found after a change was made is named first, and the next change replaces it.

A route from My routes stays out of both databases. If the session expires, the page hides the editor and holds
the changes in memory. Sign in to the same account in another tab, then return to the open tab and choose Continue
editing. The page checks the account with the server again before showing the route.

## Serving the worker

The app sends `/gpx-sw.js` and the manifests with `Cache-Control: public, no-cache`. A web server or CDN in front must
not give them a longer life, or people stay on an old version. It must also answer ranges under `/tiles/` uncompressed.

## Test it

```shell
# the worker's rules, with a fake cache and network
npm run test:components -- tests/unit/sw-*.test.ts tests/unit/offline.test.ts
# what the built worker keeps
npm run build && npm run test:bundle
# the built app in a real browser
npm run test:browser -- tests/browser/offline.spec.ts
```

[Testing](testing.md) says what the browser tests need. By hand, use a built app on `localhost`. Open `/rediger-kart`, wait a few
seconds, and look under Application, Service workers in the developer tools: there are two, for `/rediger-kart` and
`/build/assets/`. Set the network to offline and reload.
