# AI development log

This project is built with an AI coding agent (Claude Code, model Claude Opus 5.5) working as a pair-programmer. The agent plans, writes code, runs it, reads the real output and fixes its own failures. I review each milestone, answer check-questions, and decide what ships.

Each entry records: my prompt, what the AI did, what failed, how it was fixed, and one thing I learned.

---

## M0: Plan and scaffold (Thu 26 Nov 2026)

**My prompt (summary):** Full assignment brief. Build a stadium lightstick show controller in Node.js with zero dependencies. ~60 section gateways, each with a TCP socket and a UDP socket. UDP for cue frames, TCP for control. Simulated loss/latency, Network Lab, demo mode, safety limits, 23-song setlist. First show a plan, ask at most 3 questions, then wait for my OK.

**What the AI did:**
- Checked the folder (empty, so no earlier version to extend). Checked tools: Node v25.2 (arm64), git, Wireshark/tshark installed, no `ANTHROPIC_API_KEY` set.
- Read my class examples in `Protocol-Code/` (Python `socket` TCP/UDP) so it can explain the Node socket calls by comparing them to the Python calls I already know.
- Proposed an architecture, a 28-byte packet, 7 milestones mapped to my schedule, and early risks (Safari canvas blur, per-site connection limit with SSE, firewall prompts, Wireshark loopback capture).
- Asked 3 questions. I accepted the defaults: songs with no stated source are `unverified`, Teal `#00bfa5` added to the palette, LICENSE name left as a placeholder.
- Created `package.json` (no dependencies), `.gitignore` (also ignores audio files and `.env`), MIT `LICENSE`, and the folder layout.

**What failed:** nothing yet.

**One thing I learned:** *(draft, rewrite in my own words)* Planning the protocol before writing code (which messages go over TCP and which over UDP, and why) made the rest of the plan easy to split into milestones.

---

## M1: Protocol, stadium model, patterns, safety, setlist (Thu 26 Nov 2026)

**My prompt:** "Yes, start"

**What the AI did:**
- `src/protocol.js`: the 28-byte binary cue packet (encode/decode with `DataView`, big-endian), validation of magic/version/length (never trust a UDP port), JSON-lines framing for TCP (`LineFramer`), message types (JOIN, WELCOME, READY, PING/PONG, CUE, SONG, CONFIG, FLASH...).
- `src/stadium.js`: procedural, deterministic stadium. 60 sections (configurable 40-90), three tiers plus a standing floor, centre stage with four catwalks to the corners, 87,423 places. Seats are stored in typed arrays and grouped so each section is one contiguous index range, which makes the gateway fan-out simple and fast.
- `src/patterns.js`: the 9 patterns as "onset delay per seat", plus smooth pulse envelopes (60 ms rise, no hard strobe).
- `src/safety.js`: flash limiter (max 3 flashes in any 1 s, at least 334 ms apart) and a safe beat division (MIC Drop 170 BPM, so half-time 85).
- `data/setlist.json` (23 songs, 3 acts, sources recorded, unknown BPM left empty) and `data/library.json` (surprise-slot songs), plus a validator in `src/setlist.js`. The validator even rejects a `lyrics` field.
- `tests/unit.js`: 26 tests, no test framework (only `node:assert`).

**What failed:**
1. While writing the tests, the AI produced two broken assertions: an unreadable `LineFramer` check, and a wrong expectation that 190 BPM with half-time off would pulse on every beat. 190 BPM is 316 ms per beat, which is less than the 334 ms minimum, so the limiter must divide it.
2. All 26 tests passed on the first run. The AI treated that as a warning sign that the tests might be too weak to catch anything.

**How it was fixed:**
1. The AI caught both broken assertions while reviewing its own test file, before running it, and rewrote them. The 190 BPM case became a real test of the hard limit.
2. It rendered the seat model to PNG images (sections, catwalk lanes, checker blocks, wave timing) and inspected them. The geometry was correct. It also found that floor sections are less balanced (about 1.5k-3k places) than bowl sections (each tier's sections are within 1%), and documented that as a known limitation.

**One thing I learned:** *(draft, rewrite in my own words)* TCP is a byte stream. One `data` event can contain half a message or three messages glued together, so the application has to mark where each message ends. Here that is a newline. UDP keeps message boundaries: one `send` arrives as exactly one datagram, or not at all.

---

## M2: Conductor, 60 section gateways, simulated loss, benchmark (Thu 26 Nov 2026)

**My prompt:** "Yes, start M2"

**What the AI did:**
- `src/gateway.js`: one gateway = one TCP client socket + one UDP socket. JOIN, then WELCOME, then bind UDP, then READY. It detects gaps from sequence numbers, drops stale (older) cues, applies a per-section flash limiter, fans each cue out to its ~1,450 seats, and reports every applied cue back over TCP. It reconnects with exponential backoff and uses a 3.5 s heartbeat watchdog. One process can run all 60 gateways (`--only` splits them).
- `src/conductor.js`: TCP server (control), one UDP socket (cues), PING every second, seat-count check on JOIN (refuses a gateway with a different stadium config), UDP/TCP cue transport switch, `kick` to test reconnects.
- `src/netsim.js`: simulated loss and latency. UDP = datagram not sent. TCP = 200 ms RTO doubling per retry, plus in-order delivery (head-of-line blocking). Seeded, so runs are reproducible.
- `src/metrics.js`: on time (<= 80 ms) / late / missed per cue and per section, the cause of each problem (simulated UDP drop, TCP retransmit, waiting behind a retransmit, latency, offline, reorder), and packets/s and bytes/s.
- `src/web.js`: HTTP + Server-Sent Events for the browser, JSON commands, static files. Binds 127.0.0.1 only, path-traversal guard, POSTs must be JSON (blocks cross-site form posts), Host-header check.
- `start.js` (`npm start`): runs the conductor and the gateways as separate processes and opens the browser. `test.js`: the UDP/TCP x 0%/30% comparison table with automatic PASS/FAIL checks.
- Checked in the built-in browser: the temporary status page receives live SSE data, sections turn red when cues are lost, there are no console errors, and after the server is stopped and restarted the page shows "offline" and then reconnects by itself without a reload.

**What failed:**
1. **TCP delivered cues out of order.** In the first live run, gateways counted 6 "stale" cues and 26 gaps in TCP mode, which is impossible for real TCP. The AI's simulation used one `setTimeout` per delayed cue. Node rounds timer expiry to whole milliseconds, so two cues due in the same millisecond could be written in the wrong order.
2. **TCP at 30% loss showed "0.0% missed", but the exact count was not zero**, so a `test.js` check failed. The metrics forgot each cue 16 s after it was sent. With the fixed random seed, one delivery needed 7 retransmissions (about 19 s), so its report arrived after the bookkeeping was gone and it stayed "missed".
3. `parseRange("5")` returned an empty list (`--only 5` would start no gateways), because `Number.isNaN(undefined)` is `false`.
4. The AI wrote a meaningless test assertion (`... || x`, which always passes) for the TCP backoff.
5. **Port clash:** macOS's AirPlay Receiver (ControlCenter) already listens on TCP port 7000, the planned control port. It still worked because binding 127.0.0.1 is more specific than AirPlay's wildcard. But with the conductor down, gateways would have connected to AirPlay instead.

**How it was fixed:**
1. One FIFO send queue per gateway connection, with a single "pump" that writes cues strictly in order. `test.js` now checks "TCP: always in order (no stale cues, no gaps)".
2. The AI first re-ran only that scenario and printed every missed delivery (none that time, so it depended on the random draws). It then predicted the cause and checked it: after the fix, the maximum lateness changed from 12,603 ms to exactly 19,001 ms (200+400+800+1,600+3,200+6,400+6,400). The metrics now keep a cue until every gateway has answered (2-minute cap). A unit test covers a cue arriving 19 s late.
3. Explicit `undefined` check, found by a new unit test.
4. Caught in self-review and replaced with the real formula (RTO sum with the 6.4 s cap). The test now also checks the 7-retry case = 19,000 ms.
5. Moved the defaults to TCP 7700 / UDP 7701 (checked free with `lsof`). All Wireshark filters in the README were checked with Wireshark's `dftest`.
- Edge case handled before it could fail: each benchmark scenario starts with a lossless "warm-up" cue, so a gap left over from the previous scenario is not counted in the next one.

**Result (`node test.js`, 170 cues/min, 60 gateways):** UDP at 30% loss: 69.6% on time, 30.4% missed, 0% late. TCP at 30% loss: 0% missed, 43.8% late (p95 2.6 s). Full table in the README.

**One thing I learned:** *(draft, rewrite in my own words)* TCP never loses data, but it turns a loss into a delay. Because it delivers in order, every later cue to that section waits too (head-of-line blocking). For a light show a late cue is as bad as a lost one, so cues go over UDP and only the things that must arrive go over TCP.

---

## M3: Stadium view in the browser (Thu 26 Nov 2026)

**My prompt:** "Yes, start M3"

**What the AI did:**
- `public/stadium-view.js`: canvas renderer for 87,423 lightsticks. Seat-to-pixel positions are computed once per zoom/pan. Each frame writes every seat into one `ImageData` buffer. The glow is the image halved three times and added back on top. Zoom (wheel, pinch, buttons, keys), pan, hover tooltip and click-to-select use a spatial grid for hit testing.
- The view draws what the **gateways reported** (FLASH reports over TCP, relayed by SSE), not what the conductor sent. It runs the same pattern and safety code as the gateways (third flash-limiter layer).
- `public/index.html`, `styles.css`, `app.js`:
  - Dark original theme, header status pills, "Now" bar, section inspector, temporary quick controls (colours with names, patterns, beat, flash, blackout, UDP/TCP, loss/latency/jitter).
  - First-load photosensitivity warning. Offline banner with automatic reconnect. Responsive down to tablet.
  - Keys 1-9 / B / T.
- Conductor: a "current look" (starts with the red pre-show state) and a **soft-state refresh**: the look is re-sent every 2 s when nothing else is sent, so a section that missed a UDP colour change catches up without retransmission.
- Stadium model: an outline polygon per section (for the hover highlight), plus a unit test that each section's seats are inside it.

**Checked in the built-in browser (Chromium):**
- Green WAVE at 170 BPM renders. 30% UDP loss gives a patchwork of dim sections. TCP mode at 30% loss showed 59.7% on time / 40% late.
- Tooltip shows RTT, counts and the cause. The `T` shortcut works.
- Tablet layout at 820 px works.
- After a server restart the page reconnects without reloading.
- No new console errors on normal loads.
- Frame cost about 7 ms (6.3 ms seats + 0.7 ms compose) on a 1754 x 1209 Retina canvas. Real fps could not be measured because the browser pane was hidden (throttled to about 1 fps).

**What failed:**
1. **Seats fell back to the idle colour during a WAVE.** The AI copied a small region of the real canvas pixels at 2x and saw blue-grey "idle" seats in the upper-left of the bowl while everything should be green. The renderer remembered only 4 cues per section. At 170 BPM a cue lands every 353 ms, but the wave takes 1,400 ms to sweep round, so for seats late in the sweep none of the 4 remembered cues had "reached" them yet.
2. **Colour swatch buttons had no accessible name** in the accessibility tree (`button [ref_33]`), and pattern buttons were announced by their long tooltip text. A screen reader would have said "button, button, button".
3. While the conductor was down, the browser's built-in `EventSource` retried every 1.5 s forever and logged an error each time (hundreds of console errors from an old tab).
4. The AI's own timing call failed once (`offs` undefined) because the hidden pane had not drawn a frame yet. This was a test-harness mistake, not an app bug.

**How it was fixed:**
1. Ring of 8 cues per section, plus a fallback: if no remembered cue has reached a seat yet, show the oldest one settled instead of idle. Verified by colouring 12,513 sampled seats directly: 0 idle seats. Frame cost went from 4.1 to 6.3 ms, still well under 16.7 ms.
2. Explicit `aria-label`s: "Green (key 5)", "Wave pattern", "Reduce flashing". Colour is never the only signal (names are always shown).
3. The page now closes the `EventSource` on error and reconnects itself with exponential backoff (1 s, 2 s, 4 s, up to 10 s). It made 4 attempts in 8 s of downtime, then reconnected by itself when the server came back.
4. Measure only after the view is built (`rebuild()` first).

**One thing I learned:** *(draft, rewrite in my own words)* Server-Sent Events are just one long HTTP response over one TCP connection. The server keeps writing `event:` / `data:` lines with a blank line between messages, which is framing again, like our JSON lines. Browsers cannot open raw TCP or UDP sockets, so this HTTP bridge is how the UI sees what the gateways report.

---

## M4: Show console, timeline editor, live pads (Thu 26 Nov 2026)

**My prompt:** "Yes, start M4"

**What the AI did:**
- `src/show.js` (`ShowPlayer`): the conductor's master clock for the setlist.
  - Real-time song position. The timeline cues change the look. With a BPM there is one cue per beat, and it pulses only on safe beats.
  - GO, next/prev, seek, live override and release, blackout, hold-to-flash at a safe rate (auto-stops after 8 s if the release is lost).
  - Tap tempo with beat-phase alignment.
  - Every edit is applied to a copy, the whole show is validated, and only then accepted.
  - `songEvents()` is a pure function, so the beat/cue schedule is unit-tested.
- Conductor loads `data/setlist.json` + `data/library.json` on start (or `--show file.json`) and refuses an invalid show with readable errors.
- Browser (`public/console.js` + `app.js`):
  - Three-column layout: setlist with act headers, colour strips, BPM and Unverified/Review/Surprise badges; stadium + Now/Next + transport + timeline; live pads.
  - Timeline editor: click to add, drag to move, keyboard nudge/delete, cue editor.
  - Song editor dialog (colours, source, BPM, half-time, length, notes, structure, re-spread, library for surprise slots), tap tempo, save/load JSON, help overlay, shortcuts.
- 4 new unit tests (36 in total): beat/cue schedule, real-clock playback with half-time pulses, override/release, validated edits, library and tap tempo.

**Checked in the built-in browser:**
- Double-click MIC Drop plays it (170 BPM, half-time). GO jumps intro → verse. The Blue pad overrides the song (the blue wave sweeps over green, LIVE OVERRIDE badge) and R releases it.
- Lane click adds a cue at 2:28. Dragging moves it to 2:51 (re-sorted, still selected). ← nudges it to 2:50, Delete removes it.
- Song editor saves a new length (4:05). The surprise slot takes "Dope" from the library (stays Unverified). 5 taps at 500 ms gave 119.5 BPM.
- Save downloads the JSON. Loading an invalid file is refused (400); loading the saved file works.
- Space plays/pauses. Holding F gave 3 flash cues 401 ms and 403 ms apart and stopped on release.
- Tablet layout has no sideways scrolling. No script errors.

**What failed:**
1. A new unit test failed: it expected beat pulses during MIC Drop's intro. The intro is a hold section by design, so the test was wrong, not the player.
2. **Layout:** the Delivery text in the Now/Next bar shrank into a narrow column 9 lines tall (`flex: 1` has a 0 basis). That squeezed the stadium and pushed the timeline over the footer.
3. **Page 260 px taller than the screen.** The AI first guessed the setlist rows (wrong). It then listed every element below the fold that no scroll box clips, and found a visually-hidden `position: absolute` label escaping its scroll container because no ancestor was positioned.
4. **"Surprise song from library" showed for normal songs.** The element had the `hidden` attribute, but a `display: grid` CSS rule overrode it.
5. **Song editor "Save" silently did nothing.** The section start inputs had `step="0.5"`, but the generated starts are at 0.1 s resolution (16.7, 47.6 ...). The browser's built-in validation blocked the submit, and its message bubble was scrolled out of view.
6. The `?` shortcut could not be tested with the AI's browser tool: it sends key events with an empty `key` value.

**How it was fixed:**
1. The test now jumps to the first section that pulses. The player was right.
2. Now/Next items get a real flex basis and single-line ellipsis text. On short screens the page scrolls instead of overlapping.
3. Cards, the side panel and toggle labels are now positioning parents. The page height is exactly 800 px at 1280 x 800.
4. A global `[hidden] { display: none !important; }`, so `hidden` always wins.
5. `step="0.1"`, plus the dialog now shows the browser's validation message itself ("Length (m:ss): Please match the format requested."). Re-tested: invalid length shows the message; a valid save works.
6. Verified with a dispatched real `KeyboardEvent('keydown', { key: '?' })`: help opens. Added a Shift+/ fallback. This was a tool limitation, not an app bug.

**One thing I learned:** *(draft, rewrite in my own words)* The browser never talks to the gateways directly. Every button is an HTTP POST to the conductor, and the conductor, one process with one clock, decides what goes out over UDP or TCP. One master clock on the server is what keeps 60 gateways (and every open browser) in sync.

---

## M5: Network Lab (Thu 26 Nov 2026)

**My prompt:** "Yes, start M5"

**What the AI did:**
- Loaded a data-visualisation guideline first and followed it:
  - the reserved status colours (good / warning / critical), always with an icon and label
  - 2 px gaps between stacked segments
  - recessive gridlines, a hover tooltip, and a table view as the non-visual alternative
- Show mode / Network Lab mode switch (header toggle, key `L`, remembered per browser). Lab mode hides the setlist and widens the right column.
- `public/lab.js`:
  - **Why did this happen?** text written from the live numbers.
  - Delivery tiles and a stacked column chart (per cue; marks transport switches).
  - Traffic tiles.
  - Section health map (also drawn as outlines and symbols on the stadium map).
  - Packet log in both directions with filters and pause.
  - **Packet anatomy**: the latest UDP packet decoded field by field in the browser with the shared `decodeCue()`.
- Conductor logs gateway → conductor messages (FLASH, PONG, STATS) for the watched section too. Metrics keep a rolling window of the last 1,000 lateness values for live percentiles.
- 1 new unit test (37 total).

**Checked in the built-in browser:**
- UDP 0%: "100% on time (p95 8 ms)".
- UDP 30%: 70% / 0% / 30%, "412 gaps", `cue #71 NOT SENT`.
- TCP 30%: "missed: 0% … 40% late, p95 1.4 s … 3 deliveries still on their way after more than 4 s". The log shows `CUE #99 · 1 retransmission` followed by `FLASH #99 applied 202 ms after it was sent`, which is exactly one RTO.
- The anatomy bytes match the decoded values: `seq 00 00 00 73` = 115, `43 a0 47` = Green #43a047, `d9` = 85%, `0b` = song #12.
- Mode toggle and persistence work. The page stays exactly 800 px tall at 1280 x 800 in both modes. No sideways scrolling on a tablet. No console errors.

**What failed:**
1. **The lab contradicted itself in TCP mode:** "TCP never loses a cue (missed: 0.3%)", and a section was marked red "missing cues". The metrics counted any delivery not reported within 4 s as missed, but a TCP cue stuck behind several retransmissions is still on its way. It is late, not lost.
2. The first version of the stacked chart put the 2 px gap at the bottom of each segment, which would have opened a gap at the baseline. The AI caught this while re-reading its own code, before it rendered.
3. The packet anatomy showed `sentAt` in UTC (09:04), which is confusing for an operator in another time zone.

**How it was fixed:**
1. The metrics now only count a TCP delivery as missed if its gateway disconnects; otherwise it shows as "… not yet arrived" in the chart and is counted when it lands. New unit test: an undelivered TCP cue is not missed after 10 s, becomes late when it arrives, and is missed only after its gateway goes offline. Re-checked live: 0% missed, and the explanation now mentions the waiting cues.
2. The gap now sits on top of each segment that has another segment above it.
3. Local time with milliseconds, labelled "(local)".

**One thing I learned:** *(draft, rewrite in my own words)* "Reliable" does not mean "on time". TCP's reliability comes from waiting (retransmission timers) and from strict ordering, and both turn a single lost packet into lateness for every message behind it. Seeing the same cue as 28 bytes of binary over UDP and about 150 bytes of JSON over TCP also shows the cost of a readable format.

---

## M6: Demo mode, onboarding, accessibility, classic mode (Thu 26 Nov 2026)

**My prompt:** "Yes, start M6"

**What the AI did:**
- `src/demo.js`: a 78 s script on the conductor (plus reading time for the summary, about 90 s):
  - intro, then UDP 0% → UDP 30% → TCP 30%, each cycling MIC Drop's green / red / golden yellow
  - captions over the stadium, automatic switch to the Network Lab
  - a summary card with the measured numbers per phase
  - stop at any time; the network settings are restored
- First-run tour: 3 steps (the crowd, the show, the network). It starts after the safety warning and can be replayed from the help dialog.
- Accessibility:
  - A contrast script checked every text colour against every panel colour.
  - Timeline cues now carry colour letters (Gr, Re, GY).
  - The setlist colour strips have tooltips with the names.
  - Compact header.
- Classic mode (`npm run classic`, `node test.js --classic`): 200 lightsticks, each with its own gateway (400 sockets), to show why per-seat sockets do not scale.
- 4 new unit tests (40 total), including the demo script run 100x faster.

**Checked in the built-in browser:**
- First run: safety warning, then the tour (3 steps, keyboard only, remembered).
- Two full demo runs: captions, phase timing, summary card, settings restored.
- Classic mode: 200/200 gateways, 600 datagrams/s. `node test.js --classic`: all 6 checks pass.

**What failed:**
1. **Contrast:** the hint text colour (#6f7891) measured 4.22:1 on cards and 3.94:1 on inner panels, below the 4.5:1 WCAG AA minimum for small text.
2. **Demo progress time was wrong** ("30 / 78 s" at about 46 s). The colour-change events copied the previous event (`{ ...this.last }`), and that spread overwrote the freshly computed `elapsed`.
3. **Demo summary, first run:** UDP 30% showed 71% on time + 24% missed + **5% unaccounted** (cues from the last seconds had not reached the 4 s "missed" deadline yet), and TCP 30% showed **26 "gaps"**, impossible for TCP (UDP losses from the previous phase, noticed by the first TCP cue after the counters were reset).
4. **The worst one, introduced by the fix for 3:** the second demo run reported UDP 30% as **100% on time with 0 gaps**, so the loss was never applied in that phase. The AI's `at(sec)` helper scheduled "sec seconds from now", not "from the start of the demo". A step scheduled from inside a phase callback therefore ran at twice its time: phase 2's loss was switched on at 60.25 s, in the middle of the TCP phase. The cue counts (51 / 123 / 51 instead of about 68 each) were the clue.
5. The header was too crowded at 1280 px ("Shortcuts" wrapped onto a second row), and the "LIVE OVERRIDE, press R" badge appeared during the demo, inviting the operator to fight the script.

**How it was fixed:**
1. Hint colour #828ba3: 4.74-5.88:1 on every panel.
2. Computed fields are now spread last, so a copied state can never overwrite them.
3. A `settledStats()` measurement leaves out the cues from the last 0.4 s and counts an old undelivered UDP cue as missed (UDP never retries) but an undelivered TCP cue as still arriving. Each phase also starts with one loss-free resync cue (the same trick as test.js's warm-up). Unit test added.
4. `at()` now counts from the demo start. A new unit test runs the whole demo at 100x speed against a fake conductor and checks that each phase's loss switches on inside that phase. **The AI put the old code back once to prove the test fails with it** ("UDP 30% switched on at undefined ms"), then restored the fix. Third browser run: UDP 30% = 69% / 0% late / 31% missed, TCP 30% = 0% missed / 42% late, steps at exactly 6, 14, 22 … 70 s.
5. Shorter network pill, `?` icon for help (with a full screen-reader label), and the override badge is hidden while the demo runs.

**One thing I learned:** *(draft, rewrite in my own words)* Measuring a network experiment means deciding exactly what you count and when. A cue that "has not arrived yet" is missed for UDP but only late for TCP, and phases need clean boundaries (a resync cue, leaving out the last fraction of a second) or one phase's losses leak into the next one's numbers. A test that runs the script fast is how you prove the timing is right.

---

## M7: Wireshark, screenshots, demo script, final README (Thu 26 Nov 2026)

**My prompts:** "Yes, start M7", and later "Yes, continue M7" (the session hit a usage limit half-way and was resumed).

**What the AI did:**
- `wireshark/lightstick.lua`: a Wireshark dissector for the 28-byte cue packet (all 12 fields, flags as bits, a summary in the Info column). It is registered on UDP 41000-41399 and also recognises the "LS" magic on any port.
- A **real capture** on `lo0` of the running app (UDP 0% → UDP 30% → TCP 30% → one gateway disconnected on purpose). tshark with the dissector decoded **1,433 cue packets**. It shows:
  - cues every ~353 ms with `PULSE` on every second one (the half-time safety rule, visible on the wire)
  - the reconnect: `FIN`, a new `SYN` / `SYN, ACK`, then `JOIN` → `WELCOME {udpPort: 41005}` → `READY`
- `tools/screenshots.js`: starts the app on spare ports, drives headless Chrome through the DevTools Protocol (Node's built-in WebSocket, no dependencies), and saves 6 README screenshots. It also gave a real frame-rate reading: 60 fps at ~1.3 ms per frame.
- `DEMO_SCRIPT.md`: a timed 2-minute script that talks over the built-in demo, plus an optional Wireshark segment and a "what if something goes wrong" list.
- `README.md` rewritten in a reader's order: quick start, why TCP and UDP, architecture, protocol, results (benchmark, demo, classic), app guide, Wireshark with real output, data sources, safety, structure, agentic process, limitations.
- **Fresh-clone check:** `git clone` into an empty folder (40 files, no `node_modules`) → `npm test` 40/40 → `npm start` 60/60 gateways in 656 ms → `node test.js --quick` 6/6 PASS. A scan found no personal paths or details in the tracked files.

**What failed:**
1. The first tshark excerpt printed one line instead of four: `-c 4` limits the packets *read*, not the packets *shown*.
2. A second excerpt suddenly matched **0** cue packets, after 1,433 a minute earlier. The AI's shell is zsh, which does not split an unquoted `$L` into words, so tshark received `-X lua_script:…` as one broken argument and never loaded the dissector. Comparing the two counts pointed straight at the command line rather than the plugin.
3. **The screenshots showed a real visual bug:** at the peak of a pulse the crowd washed out to near-white, so "green" barely read as green. The glow was drawn three times with additive blending (0.9 + 0.9 + 0.7), which pushed every colour channel towards 255.

**How it was fixed:**
1. Use `head` after the filter instead of `-c`.
2. Pass the tshark arguments directly instead of through a variable.
3. Glow reduced to 0.6 + 0.4 and the white "hot core" halved. The screenshots were regenerated and checked again: green reads as green, and in the UDP-loss demo screenshot the sections that missed a pulse are clearly darker red blocks.

**One thing I learned:** *(draft, rewrite in my own words)* Wireshark shows the design decisions on the wire: the spacing between cue datagrams is the tempo, the PULSE bit on every second one is the safety rule, and a TCP reconnect is a visible FIN, SYN, SYN-ACK followed by the JOIN/WELCOME/READY exchange. Seeing my own protocol decoded by a real tool made the byte layout concrete.

---

## Final state (end of Thu 26 Nov 2026)

- **Done:** every mandatory part of the brief. Real TCP + UDP sockets in the backend (60 section gateways, 1 TCP + 1 UDP socket each). Simulated loss, latency and jitter, with UDP/TCP switching. Stadium view, show console, live pads, Network Lab, demo mode, safety limits, onboarding, accessibility, classic mode, benchmark, Wireshark dissector, README, demo script and this log.
- **Tests:** 40 unit tests, the `node test.js` benchmark with 6 PASS/FAIL checks (stadium and classic mode), plus browser checks in every UI milestone.
- **Not done (optional, from the cut list):** fan view. (The AI Show Director and music as the master clock were added afterwards; see the entries below.)
- **Still for me to do:** put my name in `LICENSE`, take Wireshark GUI screenshots, rewrite the "One thing I learned" drafts in my own words, record the demo (DEMO_SCRIPT.md), push to GitHub.

---

## Extra: AI Show Director (optional feature, Thu 26 Nov 2026)

**My prompt:** "Yes, build it"

**What the AI did:**
- Read the Claude API guidance first.
  - The brief demands zero npm dependencies, so the Claude engine calls the Messages API with Node's built-in `fetch` instead of the SDK package: API version `2026-10-21`, model `claude-opus-5-5`, structured JSON output with a schema (colour and pattern lists as enums), effort `medium`.
  - Server-side refusal fallback is on by default.
  - It checks `stop_reason` (refusal / max_tokens) before reading the answer.
  - It sends the full assistant turn back unchanged when asking for a revision.
- `src/director.js`:
  - **engine choice**, Claude only if `ANTHROPIC_API_KEY` is set
  - a **rule-based designer** (a look per section type, chorus accents, a heartbeat only where two pulses fit)
  - a **validator**: patterns and parameters; the song's colours in order; timing and spacing; no hard cuts; no pulses without a BPM; a simulation of every flash against the 3-per-second limit
  - up to **2 Claude revision rounds** fed by the validator's findings
  - a deterministic **repair** step for anything still wrong
- `POST /api/director` to suggest; `apply` re-validates on the server before changing the show. A dialog shows the engine in plain words, every round, every repair, a colour strip, and each cue with its reason.
- 7 new unit tests (47 total), including the Claude path with a **mocked** API: exact headers and body, a revision round, and falling back on a 401 or a refusal.

**Checked:**
- The rule-based designer gives a valid sheet for all 28 songs (setlist + library) on the first try.
- In the browser: the dialog says "Rule-based fallback (no ANTHROPIC_API_KEY set) … not an AI model". MIC Drop got 13 cues with reasons, all checks passed, and applying put them on the timeline.
- An unsafe sheet POSTed straight to the API was refused with "Up to 4 flashes in one second; the limit is 3".
- **Not checked:** a live Claude call, since no API key is available on this machine.

**What failed:**
1. The repair step left a sheet invalid ("Not every song colour is used") when all of a bad sheet's cues were in the first 30 seconds: re-spreading colours by section can only produce the colours of the sections that have cues.
2. The first cue-sheet validator could have been too lenient without anyone noticing, because the rule-based designs all passed.

**How it was fixed:**
1. Repair now gives every section that has no cue one cue at its start (at least 1 s after the previous cue), so every colour appears, in order.
2. Unit tests feed the validator deliberately bad sheets: foreign colour, wrong colour order, hard cut, cues 0.4 s apart, bad parameter, unknown pattern, pulses and alternating patterns without a BPM, and a heartbeat that makes 4 flashes per second. They check that each problem is reported and that repair fixes it.

**One thing I learned:** *(draft, rewrite in my own words)* An AI that designs something safety-relevant needs a checker it cannot talk its way past: here every design, from Claude or from the rules, goes through the same validator, and the server checks again before applying. The AI is useful for the creative part; the rules guard the limits.

---

## Extras: smoother start-up, user guide, your own music as the master clock (Thu 26 Nov 2026)

**My prompts:** "if im being honest idk what you did but can you explain to me one by one on how to use the system? also is there anything that needs to be changed to ensure smooth system?", then "can you put this song in the system?" with the path to my own MIC Drop MP3.

**What the AI did:**
- **Tested what a first-time user would hit.** Starting the app twice crashed with an `EADDRINUSE` stack trace, *and* it first printed "open http://localhost:3000" because it found the old copy's web server.
- **Fixed start-up:**
  - a second `npm start` now opens the running copy
  - a busy port prints what to do
  - the browser opens only after all 60 gateways have joined (no false "no gateways" warning)
  - a Node version check
  - `start.js` can pass the TCP/UDP ports, so two copies can run side by side
- **"● Unsaved edits" note** in the setlist: the conductor tracks edits since the last load or Save.
- **USER_GUIDE.md:** a step-by-step guide with a troubleshooting table.
- **My MP3:** the AI did **not** copy it into the project. My brief says no audio in the project, and the file must stay on my computer. Instead it built the optional "music as master clock" feature: a Music card loads the file in the browser only (in memory, never uploaded), links it to the song by file name, and sets the song length to the file's (5:08 for my MP3, read with `afinfo`). The music follows Play/Pause/GO/Stop, and while both play the browser reports the music position every 0.5 s and the conductor re-anchors its clock if they drift more than 30 ms. There is a "Delay lights" slider for speaker lag, and tap tempo near a known BPM now only lines the beats up instead of changing the BPM.

**Checked:**
- Start / second start / busy port, all on the command line.
- In the browser, on a separate test copy (my own running copy was left alone), with a generated 40 s, 170 BPM click track loaded through the same code as the file picker:
  - it was linked to MIC Drop by name and the length was set to 0:40
  - lights and music were 2 ms apart after 4 s and 7 s, and still 2 ms apart after a GO jump
  - with a 200 ms delay the lights ran 203 ms behind
  - Space paused and resumed both
- 2 new unit tests (49 total).
- **Not checked:** my actual MP3 in the browser. The test browser cannot use the macOS file picker, so I need to load it myself.

**What failed:**
1. The double-start crash and misleading "open" message (above).
2. After dragging a slider, **Space no longer played or paused**: every `<input>` counted as "typing", so the shortcuts were off.
3. The new unsaved badge squeezed Save/Load out of the setlist header.
4. The Music card first sat above the live pads, pushing them out of view during a show.

**How it was fixed:**
1. Described above.
2. Only text-entry fields switch shortcuts off; on buttons, checkboxes and radios Space keeps its normal meaning.
3. The note moved to its own line under the header.
4. The Music card now sits under the pads.

**One thing I learned:** *(draft, rewrite in my own words)* Two clocks always drift, so one must be the master. Here the music is the master and the show clock is corrected every half second, the same idea as NTP correcting a computer's clock against a time server. Testing as a first-time user found problems that the code tests could not.
