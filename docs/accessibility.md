# Accessibility

TurLink is for everybody who walks, also those who cannot see the map, use a mouse or read small letters. The website is
to meet the 48 requirements that Norwegian rules take from [WCAG 2.1](https://www.w3.org/TR/WCAG21/), levels A and AA, and
the six that [WCAG 2.2](https://www.w3.org/TR/WCAG22/) adds.
[The Norwegian authority](https://www.uutilsynet.no/wcag-standarden/wcag-standarden/86) explains each of them.

Read [the checklist](#a-new-feature) before you plan something new, [test the screen](#test-a-screen) before you call it
done, and correct [the table](#where-we-stand) in the same change.

## A new feature

Answer these while you plan. Each is cheap then and dear afterwards.

| Ask | Because |
| --- | --- |
| Can it be done with the keyboard alone, in an order that makes sense? | 2.1.1, 2.4.3 |
| Can it be done without dragging and with one finger? Give a drag a pair of buttons, a slider or a press as well | 2.5.1, 2.5.7 |
| Where is the focus when the pressed button goes away, a dialog closes or a row is deleted? It goes to the next sensible thing, never to the top of the page | 2.4.3 |
| Is the focus always seen, and never behind a fixed bar? | 2.4.7, 2.4.11 |
| Is what happened said in words, and not only shown? The place that says it is in the page before the words come | 4.1.3 |
| Is anything told by colour, an icon or a place on the map alone? Say it in words too | 1.1.1, 1.4.1 |
| Does somebody who cannot see the map get the same from a list or a sentence? | 1.1.1 |
| Does every control have a name that holds the words it shows, and is unique in its list? | 2.4.6, 2.5.3, 4.1.2 |
| Are words 4.5:1, and icons, edges of fields, lines and the focus 3:1, in both themes and over the map? | 1.4.3, 1.4.11 |
| Does it fit in 320 px, with text at 200 % and with wide spacing, without words cut or hidden? | 1.4.4, 1.4.10, 1.4.12 |
| Does a fault in a form stand at its field, say how to mend it, and keep what was typed? | 3.3.1, 3.3.3, 3.3.7 |
| Can what is deleted or published be taken back, or is it asked about first? | 3.3.4 |
| Does it move by itself for more than five seconds? Then it can be stopped | 2.2.2 |
| Does it end by itself? Then it lasts more than 20 hours, or can be extended | 2.2.1 |
| Can whoever adds a picture say what it shows? | 1.1.1 |

Use the parts that do this already. [How TurLink looks and moves](../resources/AGENTS.md#for-everybody) lists them.

## Test a screen

A program finds about a third of the faults. The rest takes a person, or an agent that uses the screen. Write "met" only
for what somebody has tried.

1. **Keyboard.** Put the mouse away. Tab through the screen, open and close everything, and finish what people come to do.
   You always see where you are, never get stuck and never start again from the top.
2. **Screen reader.** VoiceOver on a Mac (`Cmd` `F5`) or an iPhone, NVDA on Windows. Listen to the title, the headings and
   each control. Do something, and listen for what came of it. The browser's accessibility tree shows names and roles, but
   not what is spoken.
3. **Large text.** Zoom to 200 %. Then set the browser's own text size to 200 %, which is something else.
4. **Narrow window.** Zoom a window 1280 px wide to 400 %, or open it at 320 × 256 px. Nothing scrolls sideways but the
   map, a wide table and a graph.
5. **Wide spacing.** Lines of 1.5, letters 0.12 em and words 0.16 em apart. `clippedWhenSpaced` does this.
6. **Colours.** Both themes, forced colours and simulated colour blindness. Chrome's rendering tools have the last two.
7. **A phone.** Standing and lying, one finger, no dragging.
8. **No motion.** Ask the system for less motion, and everything switches at once.
9. **Four languages.** Spanish has the longest words.

The browser tests do what can be measured. Call these from the spec that already opens the screen.

| Check | Finds |
| --- | --- |
| `judge` | Runs the first four below on a page or an open dialog, in both themes |
| `tabThrough`, `faults` | Controls without a name, a ring, a size or a way out |
| `lowContrast` | Words below 4.5:1, or 3:1 when they are large |
| `faintControls` | Icons and edges of fields below 3:1 |
| `axeViolations` | Roles, labels, headings and landmarks |
| `sideways`, `clippedWhenSpaced` | What does not fit in 320 px, and what is cut by wide spacing |

They are in `tests/browser/accessibility.ts`. `accessibility-pages.spec.ts` runs the last ones on every page at 400 %. Add a
new page to its lists.

