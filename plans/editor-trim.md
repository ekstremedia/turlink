# A visible Trim tool in the map editor

[Issue #105](https://github.com/ekstremedia/turlink/issues/105) · 2027-01-02 · feat/editor-trim · base 102c272 · implemented

**Goal.** "Kutt" stands in the editor's main toolbar with scissors and its name, and needs no selected point. It opens the
slider saved trips have, shows the cut on the map, and makes it with "Bruk" as one step of undo. Cancel and Escape change
nothing. The saved-walk editor already has its own trim and does not get the button. No new slider, and no change to
"Kutt start" and "Kutt slutt" for a selected point.

**Today.** `EditDock.vue` has the two cuts in the side bar only, off without a selection, and its search lists a tool that is
off without saying why. `Editing.trimStartHere` and `trimEndHere` are one core edit each. A `gesture` is one step of undo, but
`geometry()` in `crates/turlink-wasm/src/answer.rs` lets no trim into it. `walk-preview.ts` hides the ordinary line and
draws `trim-layers.ts` over it, for the saved-walk editor alone. `Track.timeMs` has every point's time.

**Decisions**

- Both ends go in one `gesture` of `deleteRange` calls, one for each part, the last first, so that the new start keeps its
  number. The first plan was to let `trimStart` and `trimEnd` into a gesture. An older core (a cached page, a release taken
  back) refuses that in a kept draft, and the page then deletes the draft as damaged. It knows `deleteRange`.
- The preview code of `walk-preview.ts` is shared by both editors: it takes the track and the range.
- The slider is a card on the map in place of the toolbars: at the bottom, or at the side of a wide map, which is low. Below
  920 px the map takes the whole stage meanwhile, as in "map only", so that the line stays in sight. Under 780 px of map the
  buttons for zoom are away too, as on the map screen.
- While trimming, the map only pans. Another tool, an undo or a new file ends it without a cut.
- On a phone the button stands beside "New place" above the map, with its name. The dock is full.
- Places and photos on the part that is cut are kept, as today.

**Phases**

1. State: `startTrim`, `endTrim` and `trimTo` in `editing.ts`, with unit tests for start, end, both, undo, cancel, several
   parts and too few points. Risk: a queued edit that moves the points under the range.
2. Screen: `TrimTool.vue`, loaded on demand, the button, search words and help text in four languages, the shared preview.
   Component and browser tests. Risk: room on narrow screens and the size limits of the bundle.
3. Changelog, release note, docs. Inspect desktop and phone in both themes, keyboard, several parts, no times.

**Try first:** the dock's room at 320 to 560 px, and the time to open and drag with 100,000 points.
**Only the owner can check:** a real finger on a real phone.
