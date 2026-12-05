# Rewind

**A time machine for any website.** Press <kbd>Alt</kbd>+<kbd>T</kbd> on any site and it glitch-morphs
into how that site looked in past years, live from the Internet Archive's
[Wayback Machine](https://web.archive.org/). The old version is a real, working page: scroll it,
click its links, then press <kbd>Esc</kbd> to glitch back to the present.

![Rewind demo (placeholder)](docs/demo.gif)

> `docs/demo.gif` is a placeholder. Replace it with a screen recording: open youtube.com,
> press Alt+T, scrub the timeline, press Esc.

## What it does

- **Birth card.** When was this website born? It shows the first time the Wayback Machine saw
  the site and the date the domain was registered, each labelled with where it came from:
  `youtube.com · Born Feb 2005 · 21 years on the web · archived in 22 different years`.
- **Glitch transition.** The current page tears apart (RGB split, sliding slices, scanlines,
  static, a little screen shake) while a retro year counter rolls down from today to the
  target year. The old page then fades in.
- **A fully interactive past.** The snapshot loads in a full-screen frame on top of the page.
  Links stay inside the archive, and the label always shows the real date of the snapshot you
  are looking at, even after you click around: `You're on youtube.com/watch?v=… · 14 Mar 2007`.
- **Timeline.** One tick per year from the site's birth to today. Bright ticks are years with a
  snapshot; dim ticks are years without one. 🎂 marks the year it was born. Click a year, drag
  to scrub, or step with ← / →.
- **Then vs Now.** A split view with a draggable divider: the archived page on the left and a
  screenshot of the live page on the right.
- **Open in new tab** and **Copy link** for the snapshot on screen.
- **Homepage or This exact page.** Travel through the site's homepage (the default), or
  through the history of the exact page you are on.

## Install

Rewind has no build step.

1. Download or clone this repository.
2. Open `chrome://extensions` in Chrome (version 116 or later).
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and choose the folder that holds `manifest.json`.
5. Optional: pin Rewind from the puzzle-piece menu so its button stays in the toolbar.

## Use

| Action | How |
| --- | --- |
| Time-travel the current site | <kbd>Alt</kbd>+<kbd>T</kbd>, or the toolbar button → **Time-travel this site** |
| Come back to the present | <kbd>Esc</kbd>, <kbd>Alt</kbd>+<kbd>T</kbd> again, or **Back to 2026** |
| Previous / next year | <kbd>←</kbd> / <kbd>→</kbd> (also while the old page has focus) |
| Jump to a year | Click it on the timeline, or drag along it (the year loads 400 ms after you stop) |
| First / last year | <kbd>Home</kbd> / <kbd>End</kbd> while the timeline has focus |
| Move the Then vs Now divider | Drag it, or <kbd>←</kbd> / <kbd>→</kbd> while it has focus |

To change the shortcut, open `chrome://extensions/shortcuts`. The popup has a **Change** link
that opens that page. The popup also holds two settings: **Homepage** or **This exact page**,
and where to start (the oldest snapshot, about ten years ago, or a random year).

Chrome doesn't let extensions run on its own pages (`chrome://…`), on the Chrome Web Store or on
other extensions' pages. There the popup says **Can't time-travel this page**. If you press the
shortcut on such a page, the toolbar icon flashes ✕ and the popup opens with that message (the popup
part needs Chrome 127 or later).

## How it works

| Step | API |
| --- | --- |
| First capture | Wayback CDX: `https://web.archive.org/cdx/search/cdx?url={host}&output=json&fl=timestamp&limit=1` |
| Domain registration | RDAP via `https://rdap.org/domain/{registrable domain}` (the event with `eventAction: "registration"`). Many country-code domains (`.in`, …) have no RDAP; the row is then hidden. |
| One snapshot per year | Wayback CDX: `…&output=json&fl=timestamp,original,statuscode&filter=statuscode:200&collapse=timestamp:4` |
| Timeline fallback | Wayback Availability API, one call per year: `https://archive.org/wayback/available?url={host}&timestamp={YYYY}0701` |
| Playback | `https://web.archive.org/web/{timestamp}if_/{url}` in an `<iframe>` (`if_` = the page without the Wayback toolbar) |

**Activation.** `chrome.commands` (Alt+T) or the popup asks the service worker
(`background.js`) to start. It takes a screenshot of the visible page with
`chrome.tabs.captureVisibleTab`, which feeds the glitch and Then vs Now. It then injects
`content.js` with `chrome.scripting`. Both need only `activeTab`, which Chrome grants for that
tab when you press the shortcut or click the toolbar button.

**The overlay.** It lives in a closed Shadow DOM inside a modal `<dialog>`, so the page's CSS
can't reach it and it sits above the page's own content. Scrolling of the real page is locked
while the overlay is open. On exit everything Rewind added (elements, listeners, styles, the
scroll lock) is removed and the scroll position is restored. The glitch (`glitch.js`) is a canvas
effect drawn from the screenshot. Red and cyan copies of the picture are offset and recombined,
horizontal slices slide, and pre-baked noise tiles are blitted on top. The CRT scanlines are a
CSS layer. The effect measures its own frame times and drops resolution if it can't hold 60 fps.

**Snapshots that refuse to be framed.** Some snapshots send `X-Frame-Options` or a
`Content-Security-Policy` with `frame-ancestors`. While the overlay is open, a
`declarativeNetRequest` session rule removes those two headers. The rule covers only `sub_frame`
responses from `web.archive.org`, and only in the tab where Rewind is open. It is removed on exit.

**Keeping old pages in their box.** The archive frame is sandboxed without
`allow-top-navigation`, so frame-busting scripts and `top.location = …` links can't navigate
your real tab away. Old pages' `alert()` pop-ups and "Leave this page?" prompts are suppressed
too. `archive-frame.js` runs inside the archive frames:
- It reports each snapshot's HTTP status, so a year that answers 404/5xx is skipped (you get a
  toast and land on the nearest working year).
- It forwards Esc and ←/→ while the old page has focus.
- It keeps links inside the time machine: `target=_top` links load in the overlay, toolbar-free
  `if_` URLs are kept, and the odd un-rewritten live link goes through the archive.
- It keeps old framesets working inside the sandbox: a menu frame's `target="main"` link is
  carried out by the frame that is allowed to navigate `main`.

**Following clicks inside the past.** `chrome.webNavigation` (`onCommitted`, `onHistoryStateUpdated`,
…) reports each navigation of the archive frame. The overlay reads the real snapshot timestamp from
the URL and updates the label and the timeline.

**Being polite to archive.org.** Every archive request goes through one queue: at most 2 in flight,
at least 300 ms apart, with a back-off when the archive answers 429/503 (`Retry-After` is honoured).
Results are cached per domain in `chrome.storage.local` for 24 hours. If the per-year CDX query
hasn't answered after 8 s, the Availability API starts building the timeline in parallel, and the
first complete answer wins, and the other request is cancelled.

**Moving between years quickly.** Archived pages are slow, so Rewind doesn't wait for more than it
has to:
- A year is shown as soon as its page has painted something. It doesn't wait for every last old
  image or banner ad, which can take many seconds in the archive.
- After you've stayed on a year for about a second, the next year in the direction you're
  travelling loads out of sight, under the page on screen. The next ← or → then only has to play
  the transition. The year the other way is only warmed up at the archive.
- If a snapshot still takes more than 4 s, "Traveling to 2007…" keeps animating. After 20 s it
  says "The archive is slow, still traveling…" and offers a retry button.

### Permissions

| Permission | Why |
| --- | --- |
| `activeTab` | Screenshot and inject the overlay into the tab you activate Rewind on. |
| `scripting` | Inject the overlay. |
| `storage` | Settings, and the 24-hour cache of archive answers. |
| `webNavigation` | Follow clicks inside the archive frame, for the date label. |
| `declarativeNetRequest` | The per-tab rule that lets snapshots be framed. |
| Host: `web.archive.org`, `archive.org` | The Wayback APIs and the snapshots themselves. |

Rewind looks at a page only when you activate it. It reads the address and takes a screenshot of
the visible part, which is used for the glitch and Then vs Now and never leaves your browser. It
talks only to `web.archive.org`, `archive.org` and `rdap.org` (which forwards to the domain's
registry). It has no analytics and no server of its own. The archive frame is loaded without
cookies (`credentialless`).

## Project layout

```
manifest.json      MV3 manifest
background.js      service worker: activation, archive/RDAP requests, cache, DNR rule, navigation relay
shared.js          URL/date helpers shared by the worker, the overlay and the popup
content.js         the overlay (Shadow DOM): birth card, timeline, frames, controls, Then vs Now
glitch.js          canvas glitch effect
overlay.css        overlay styles (adopted into the shadow root)
archive-frame.js   helper that runs inside the archive frames
popup.html/css/js  toolbar popup
icons/             toolbar and store icons
fonts/             VT323 (retro year counter), SIL Open Font License
docs/demo.gif      demo placeholder
test/              offline mock of the Wayback/RDAP APIs and end-to-end tests
```

## Tests

The tests run fully offline. `test/mock-archive.js` is a local HTTPS stand-in for the Wayback
Machine (CDX, Availability, playback) and RDAP. It also serves plain test pages for each "live"
site. Chromium resolves every hostname to it.

```bash
node test/e2e.js                  # every scenario (needs Playwright + Chromium, and port 443)
```

```bash
node test/e2e.js youtube slowcdx  # just some of them
```

```bash
xvfb-run -a -s "-screen 0 1366x900x24" node test/shortcut.js   # the real Alt+T, the real manifest
```

`e2e.js` covers these scenarios:
- youtube.com: the birth card, the glitch, the timeline, following links, keys, Then vs Now and a
  clean exit.
- google.com: CDX is down, so the timeline comes from the Availability API; request throttling and
  back-off on 503.
- flipkart.com: years whose snapshot answers 404 or 503 are skipped with a toast.
- amazon.in and irctc.co.in: `.in` has no RDAP, so the registration row is hidden; years without
  snapshots are dim.
- en.wikipedia.org: a live page with a strict CSP and Trusted Types, snapshots that send
  X-Frame-Options, and This exact page.
- A brand-new site with no archive (the friendly empty card), and a site with a single snapshot.
- A slow archive (the 4 s and 20 s messages, retry), and a slow CDX index (the fallback takes over).
- Speed between years: snapshots whose banner ad takes 15 s still show quickly, and the next year
  is preloaded in the direction of travel.
- This exact page, the popup, and the intro's frame rate.
- An old site that tries to break out of frames, uses a frameset and renames its window.

`shortcut.js` loads the extension exactly as shipped and presses Alt+T through the X server.
Chrome grants `activeTab` only for a real key press, so this is the only test that exercises it.
It needs `python3` with `python-xlib`.

## Known limitations

- Snapshots are only as complete as the archive: missing images, styles or scripts show up as
  gaps, and some years of some sites were never captured.
- Old pages that navigate their frames from JavaScript (`parent.main.location = …`) or open
  `_top` windows from scripts or Flash don't do so inside the sandbox. Their links and forms
  do work.
- Then vs Now compares the archived page with a screenshot of the part of the live page that was
  on screen when you pressed Alt+T.
- The Wayback Machine can be slow or unavailable. Rewind waits, retries on request and never
  floods it.

## Credits

- Snapshots, CDX and Availability APIs: the [Internet Archive](https://archive.org/)'s
  [Wayback Machine](https://web.archive.org/). Please consider
  [donating](https://archive.org/donate) to them.
- Domain registration dates: [rdap.org](https://rdap.org/), a redirector to the registries' RDAP
  services.
- Year counter font: [VT323](https://fonts.google.com/specimen/VT323), © 2011 The VT323 Project
  Authors, licensed under the [SIL Open Font License 1.1](fonts/OFL.txt).
