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

A program finds about a third of the faults. The rest takes a person, or an agent that uses the screen. Write "checked"
only for what somebody has tried, and "partial" with what is missing.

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

## Where we stand

The table covers 48 requirements and six additions marked 2.2. **Checked** records what passed in the
[Chromium checks](#what-was-tried). These checks cover selected tasks. A conformance assessment still needs manual
testing with assistive technology. The apps have not been reviewed yet.

| | Requirement | Level | Web | Android | iPhone |
| --- | --- | --- | --- | --- | --- |
| 1.1.1 | Non-text content | A | Partial. Photos without captions have only a number or location. Aerial and satellite images lack descriptions | Not tested | Not tested |
| 1.2.1 | Audio-only and video-only | A | Not relevant: no sound or video | Not tested | Not tested |
| 1.2.2 | Captions | A | Not relevant: no video | Not tested | Not tested |
| 1.2.5 | Audio description | AA | Not relevant: no video | Not tested | Not tested |
| 1.3.1 | Info and relationships | A | Checked. Headings, lists, groups of boxes and one `<main>` | Not tested | Not tested |
| 1.3.2 | Meaningful sequence | A | Checked. The order in the page is the order on the screen | Not tested | Not tested |
| 1.3.3 | Sensory characteristics | A | Checked. No instruction points at a shape, a colour or a place alone | Not tested | Not tested |
| 1.3.4 | Orientation | AA | Checked. Nothing locks the screen | Not tested | Not tested |
| 1.3.5 | Identify input purpose | AA | Checked. Name, username, email, password and code can be filled in by the browser | Not tested | Not tested |
| 1.4.1 | Use of colour | A | Checked. Levels have a number or a word, and the steps of the heatmap and the radar differ in lightness too | Not tested | Not tested |
| 1.4.2 | Audio control | A | Not relevant: no sound | Not tested | Not tested |
| 1.4.3 | Contrast of text | AA | Checked. 4.5:1, measured over photos as well | Not tested | Not tested |
| 1.4.4 | Resize text | AA | Checked. Zoom to 200 %. Letters in the map’s bars grow as far as their box | Not tested | Not tested |
| 1.4.5 | Images of text | AA | Checked. Only the logo | Not tested | Not tested |
| 1.4.10 | Reflow | AA | Checked. 320 × 256 px without sideways scrolling, but for the map, the graphs and wide tables | Not tested | Not tested |
| 1.4.11 | Contrast of icons and edges | AA | Checked. 3:1 for icons, fields, the focus and what is chosen. Place names and the ground of the map are the map’s own | Not tested | Not tested |
| 1.4.12 | Text spacing | AA | Checked. No words cut | Not tested | Not tested |
| 1.4.13 | Content on hover or focus | AA | Checked. Escape closes a tooltip, and the pointer can rest on it | Not tested | Not tested |
| 2.1.1 | Keyboard | A | Checked drawing with snapping, moving a point, placing a zone and choosing a goal along a route | Not tested | Not tested |
| 2.1.2 | No keyboard trap | A | Checked. Escape leaves every dialog | Not tested | Not tested |
| 2.1.4 | Character key shortcuts | A | Checked. Single letters act only while the map, a button on it or the selected point has the focus | Not tested | Not tested |
| 2.2.1 | Timing adjustable | A | Checked. A browser stays signed in for 400 days after its last use. Administration asks again after two hours and keeps what was typed | Not tested | Not tested |
| 2.2.2 | Pause, stop, hide | A | Checked. The words on the front page rest after four seconds of change, and drawings come to rest | Not tested | Not tested |
| 2.3.1 | Three flashes | A | Checked. Nothing flashes | Not tested | Not tested |
| 2.4.1 | Bypass blocks | A | Checked. The first stop on every page skips to the content | Not tested | Not tested |
| 2.4.2 | Page titled | A | Checked. Every page has its own title | Not tested | Not tested |
| 2.4.3 | Focus order | A | Checked. The focus moves to the next sensible thing when a control goes away | Not tested | Not tested |
| 2.4.4 | Link purpose | A | Checked | Not tested | Not tested |
| 2.4.5 | Multiple ways | AA | Checked. Every page is linked from the foot of the reading pages or from a menu | Not tested | Not tested |
| 2.4.6 | Headings and labels | AA | Checked | Not tested | Not tested |
| 2.4.7 | Focus visible | AA | Checked. A ring of 3 px, in two tones over the map | Not tested | Not tested |
| 2.4.11 | Focus not obscured | AA 2.2 | Checked. Fixed bars make room for the control that has the focus | Not tested | Not tested |
| 2.5.1 | Pointer gestures | A | Checked buttons to move, turn, tilt and zoom the map, switched on in its settings. The small map for publishing a route has zoom, and a press centres it | Not tested | Not tested |
| 2.5.2 | Pointer cancellation | A | Checked. Nothing happens before the finger lets go | Not tested | Not tested |
| 2.5.3 | Label in name | A | Checked | Not tested | Not tested |
| 2.5.4 | Motion actuation | A | Not relevant: shaking or tilting does nothing | Not tested | Not tested |
| 2.5.7 | Dragging movements | AA 2.2 | Checked single presses for map controls and the goal slider. The shared live walk also has map controls | Not tested | Not tested |
| 2.5.8 | Target size | AA 2.2 | Checked. We use 44 px. The requirement is 24 | Not tested | Not tested |
| 3.1.1 | Language of page | A | Checked | Not tested | Not tested |
| 3.1.2 | Language of parts | AA | Checked. Norwegian warnings and what walkers write are marked where the language is known | Not tested | Not tested |
| 3.2.1 | On focus | A | Checked | Not tested | Not tested |
| 3.2.2 | On input | A | Checked | Not tested | Not tested |
| 3.2.3 | Consistent navigation | AA | Checked. One order in every header and foot | Not tested | Not tested |
| 3.2.4 | Consistent identification | AA | Checked | Not tested | Not tested |
| 3.2.6 | Consistent help | A 2.2 | Checked. Accessibility, which says how to report a fault, is in the foot of the reading pages, the profile and Log in, in About on the map and in Help in the GPX tool, always in the same order | Not tested | Not tested |
| 3.3.1 | Error identification | A | Checked. A fault stands at its field and is read out | Not tested | Not tested |
| 3.3.2 | Labels or instructions | A | Checked | Not tested | Not tested |
| 3.3.3 | Error suggestion | AA | Checked | Not tested | Not tested |
| 3.3.4 | Error prevention | AA | Checked. What deletes or publishes asks first, or can be taken back | Not tested | Not tested |
| 3.3.7 | Redundant entry | A 2.2 | Checked | Not tested | Not tested |
| 3.3.8 | Accessible authentication | AA 2.2 | Checked. Passkeys, password managers and pasting work | Not tested | Not tested |
| 4.1.1 | Parsing | A | Checked. Always met by HTML, says W3C, which has taken it out of 2.2 | Not tested | Not tested |
| 4.1.2 | Name, role, value | A | Checked | Not tested | Not tested |
| 4.1.3 | Status messages | AA | Partial. Orca spoke tilt and route goal updates. Other live regions were inspected in Chromium | Not tested | Not tested |

## What was tried

The website, in January 2027, by agents in Chromium: the keyboard alone, the tree that screen readers get, a log of what
live regions said, text at 200 %, 320 × 256 px, wide spacing, both themes, forced colours, simulated colour blindness,
emulated phones and no motion. Weather, radar and warnings were made up.

| Screens | |
| --- | --- |
| For everybody | Front page, About, Behind TurLink, What's new, privacy, terms, accessibility, route pages, an author's page, the public API introduction and reference, the error page |
| The map | Layers, settings, hidden zones, notes, credits, 3D, full screen |
| Routes | Search, filters, a route's card, reports, photos, following |
| Weather | The forecast, rain, the radar and the three kinds of warnings |
| Recording | Start, pause, finish, trim, sharing live, a live page without an account |
| The GPX tool | Drawing, editing, places, graphs, files, export, the route library and publishing |
| Walks | A walk's page, corrections, the share sheet, a shared walk |
| Accounts | Signing in and up, a new password, the profile, passkeys, friends, statistics |
| Administration | The door, the dashboard, users, the review queue, the log, and the emails |

A focused Orca pass in Firefox on Linux used the English components with example data. Orca spoke the tilt controls
and angle changes, the route goal and its distance, and the password label and instructions without speaking the
password on focus. Other announcements and complete journeys still need a listening pass.

**Still to test**

- VoiceOver, NVDA and TalkBack by ear.
- Full journeys in Safari and Firefox, and on a real phone with its own largest text and a keyboard connected.
- Windows with a contrast theme. Forced colours were only emulated.
- The satellite layer with real pictures. It was off.
