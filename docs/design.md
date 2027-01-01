# How TurLink is designed

Read this before you make, change or review anything a person sees. How the map screen behaves is in
[`map-screen.md`](map-screen.md), where the R numbers below lead, and how the stylesheets are built is in
[`resources/AGENTS.md`](../resources/AGENTS.md).

**The measure is the weather panel.** Open it on the map before you design something new. It is small until it is asked
for, grows out of its own button, has one line on the left and one on the right, says each thing once, and nothing in it
touches anything else.

## The rules

A review names the rule by its number.

1. **The map first.** At rest a map screen shows the map, one way in to each thing, and what is running now. The rest is
   a press away, and goes back where it came from.
2. **One line.** Everything in a pane starts on one line at the left and ends on one line at the right. A target of 44
   px may reach outside that line, but its icon stays on it. Only the ✕ sits in its pane's corner, with the same room
   above and beside it. Things side by side share a middle or a baseline. A floating panel has the same inset on every
   edge it sits against, measured on a phone from the usable map, after the safe area and the dock. The scale and the
   credits move together above the panel if they need room.
3. **Nothing over anything.** Words, icons and buttons have a place each, in every size of the table below. When a new
   part needs a place, another one steps aside or goes away.
4. **Words fit.** Letters grow as large as the person has asked for, and their box grows with them. In a box that cannot
   grow (the bar, a tool, a day's column) they grow as far as the box goes. A name may end in dots. A number, a button
   and a heading are always whole.
5. **Room inside.** At least 8 px between words and the border round them, 12 px between a card's edge and what is in
   it, and the same room between parts of the same kind. Opposite paddings match exactly, also when a control has focus.
6. **The same thing looks the same.** A view has one filled button, for what most people came to do. The other answers
   beside it are framed, with the same height and corners. A button without a frame leads somewhere else, or is a
   dialog's way back. The answers of a dialog or a sheet are in sight without scrolling, on a phone on its side too. A
   warning is read first, so there the answer waits below it. Only a long question in letters twice as large may scroll
   to its answers. Colours, corners and durations come from `resources/css/tokens.css`, and the colours drawn on the
   map from `map-tokens.css`. Keep the language flag and theme switch together in the header. Use `ReadingTools.vue`
   or the plain view’s `partials/reading_tools.html`. When following a route hides the header on a phone, keep both
   choices in the map menu.
7. **Few words.** Each thing is said once, in one short sentence. An icon that people know needs no words beside it,
   only a tooltip and a name for screen readers. A person is shown once, by the display name they share, or else by
   their username.
8. **Numbers stand still.** Digits have one width, and there is room for the longest value from the start.
9. **Everything eases.** What comes and goes does it both ways, as R43 says, which also names what must switch at once.
   It keeps its content until it is gone, a list closes up after the row that left, and what makes room glides. What a
   page opens with is there in its first picture, and nothing moves while it loads. What arrives later, such as a pin,
   a photo or a row that a reviewer just approved, eases in where it belongs, and never pops up.
10. **Lines grow with the map.** A route is thin from afar and wide where a person walks, so that the map under it can
    be read at every zoom.
11. **Fast.** A press is answered on the screen within 100 ms, also when the answer has to be fetched
    ([`performance.md`](performance.md)).
12. **Map widgets on the left move together.** The weather and radar cards are the reference. From 744 px wide they
    stack at the top left, weather first, with one left edge and one width. As a card grows from its button or folds
    back into it, the cards below follow its lower edge, 12 px away through the whole 320 ms, and a second press
    reverses from where they are. If the cards reach the credits, the whole column scrolls as one, and its cut edge
    fades while more remains. On a phone they open over the full width, and the controls that give them room fade out
    and come back.
13. **What a person opens is on top.** A tooltip or popup of something on the map lies over everything that always stands
    there, such as the weather, the radar and the map's buttons. It goes in the browser's top layer, because no `z-index`
    inside the map reaches over them.
14. **The focus ring is for what can be pressed.** A title, a message or a section that a script gives the focus to, so
    that a screen reader reads it out, has `tabindex="-1"` and shows no ring (`base.css`). It is no stop of the Tab key.
15. **Everybody can use it.** What can be done with a pointer can be done with the keys and with single presses. What is
    shown by a colour, an icon or a place on the map is also said in words. [Accessibility](accessibility.md) has the
    checklist, and a screen is not finished before it has been through it.

## Dialogs

A dialog with fields keeps what was entered when it closes, and empties once it has been sent. Cancel clears it. Passwords and confirmations of a deletion always start empty.

Use `useDialogDraft` in the form or its parent. Keep a separate draft for each item, in memory only.

## Login and signup

Put the link to the other form directly below the heading. Keep the language when switching forms. Hide the
signup link when registration is closed.

Signup slides in from the right and login from the left. Keep the header and the photograph in place while
the forms move. On a short phone, give both pages the same compact header and let the longer form scroll.
With reduced motion, switch immediately. The links also work in browsers without view transitions.

## The sizes

| | Width × height in px |
| --- | --- |
| Smallest | 320 × 568, 360 × 740 |
| Common phone | 390 × 844, 453 × 747 |
| Large text | 390 × 844 with letters at 200 % |
| On its side | 740 × 360 |
| Wide | 820 × 1180, 1280 × 800, 1920 × 1080 |

Each in light and dark, and with the longest language, most often Spanish.

## The way of working

One person makes the change and another judges it.

1. **Look first.** Take pictures of every state you are going to change, and open each of them.
2. **Make it** with the parts and tokens that are there.
3. **Measure** with the tests below. Compare matching insets in pixels, also just above each width limit.
4. **Look again** at every state you touched, in every size, light and dark.
5. **Let somebody else judge it** from the pictures, the diff and this page, without your reasons. They answer with the
   rule, the state, the size and what they saw.
6. **Leave taste to the maintainer.** What no rule decides goes there with a picture and one question.

| A test for | Where |
| --- | --- |
| Cut words, things over each other, a page wider than its window, in five of the sizes | `npx playwright test tests/browser/tidy.spec.ts` |
| The pictures, in light and dark | the same, with `TURLINK_SHOTS=<folder>` |
| The map's parts in 18 sizes and four languages | `tests/browser/map-layout.spec.ts` |
| Colours, contrast, durations | `tests/design_sources.test.mjs`, `tests/browser/accessibility.spec.ts` |
| Movement halfway and on reversal | `tests/browser/motion.spec.ts`, `tests/browser/radar.spec.ts` |
| Header position on the way to signup and back at 375 × 667, in all four languages | `tests/browser/account.spec.ts` |
| How fast the GPX tool shows a trip. No test measures rule 11 | `tests/browser/speed.spec.ts` |

They find what can be measured. That a screen is calm is seen in the pictures alone.
