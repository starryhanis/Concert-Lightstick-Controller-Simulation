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
