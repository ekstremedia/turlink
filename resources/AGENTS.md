# How TurLink looks and moves

For stylesheets, components and server-rendered views. The rules for every change are in [the main file](../AGENTS.md).
[Design](../docs/design.md) says what a good screen is here. Read it first.

While you work, `make dev` shows changes in Vue, TypeScript and CSS without a build. After a change that can be seen, stop
it, build with `make site` and run `npx playwright test tests/browser/tidy.spec.ts`. The server-rendered pages have their
styles and texts inside the program, so `make dev` does not update them. `make site` does.

## Styles

- Each file in `css/` says at its top what it is for. `app.css` is the shared one for the Vue pages. `quiet.css` is for
  the calm pages: the front page, About, the notices, signing in and the profile.
- `src/support/design.rs` puts the styles of the server-rendered views into the page.
- Colours, corners and times come from `tokens.css`. Text has a contrast of at least 4.5:1 and a target is at least
  44 px. `tests/design_sources.test.mjs` and the accessibility specs check this in both themes.
- A small script in the head sets the theme before the first paint, from the person's choice or the device.
- Change language with `changeLanguage` in Vue and `partials/languages.html` in a view. Both keep the page open.
- For language dropdowns use `LanguageDisclosure.vue` or `partials/reading_tools.html`. Only the selected flag is
  visible when closed. Give it an accessible name. Open to flags and full language names, with a check beside the
  current language. Bokmål and Nynorsk share the Norwegian flag.

## Dialogs

A dialog with fields keeps what was entered when it closes, and empties once it has been sent. Cancel clears it. Passwords and confirmations of a deletion always start empty.

Use `useDialogDraft` in the form or its parent. Keep a separate draft for each item, in memory only.

## For everybody

[Accessibility](../docs/accessibility.md) has the questions to ask of a new feature and says how to test a screen. Reach for
what exists:

| Need | Use |
| --- | --- |
| Say what happened, or what went wrong | `SaidLine`, or `AppToast` for a toast. Never `v-if` on the element with the `role`: a screen reader passes over a region that is born with its words |
| Say it without showing it | `<p class="sr-only" role="status">` that is always there |
| A control that goes away or turns itself off when pressed | `holdFocus` and `giveFocus` (`js/focus.ts`), or `back` in `useLeaving` |
| A field, its hint and its fault | `FieldRow` or `TextField`, with `autocomplete` for what is about the person |
| Delete for good, or publish | A question in an `AppDialog` first, or a way to undo |
| Move, turn and zoom a map with single presses | `components/map/MapPad.vue` |
| A new page shell | `.skip` as the first stop, and one `<main>` without the header in it |

- An icon, a colour or a place on the map that tells something is also said in words, in `sr-only` if it need not be seen.
- A name holds the words that are shown, first and in the same order. In a list it also says which row it is for.
- In forced colours a background vanishes. What is chosen, on or a handle has a border or an outline there too (`base.css`).

## Motion

- There is one curve and three lengths, in `css/tokens.css` and `js/motion.ts`. A test refuses any other in `css/`.
- What comes and goes eases both ways, with `opacity`, `translate` and `scale`. Only a card that grows out of its button
  also changes size. With reduced motion everything switches at once.
- Reach for what exists:

  | Need | Use |
  | --- | --- |
  | A dialog or popover | `AppDialog`, `base.css` |
  | A part that comes and goes | the class `comes` and a direction (`motion.css`), with `inert` as the way out |
  | Something that arrives on a page that is open, such as a pin | the class `arrives` (`motion.css`), and `depart` as the way out |
  | A tooltip or popup of something on the map | `lift` (`map/top-layer.ts`), over the weather and all else |
  | A part drawn with `v-if` | `useLeaving` |
  | Rows that make room for each other | `useLeavingRows` |
  | A part that ends up in another place | `glide` |
  | A card that grows out of its button | `components/map/weather-grow.ts` |

- Do not use `<Transition>`. It costs every page about 8 kB.
- Fetch the code of a part as the pointer or the focus comes to its button, as the weather panel does
  (`components/map/WeatherChip.vue`), so that it moves at the press.
