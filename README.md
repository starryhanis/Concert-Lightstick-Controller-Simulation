# Stadium Lightstick Show Controller

**UDP for the beat, TCP for everything that must arrive.** A lighting-show controller for an 87,000-place stadium concert. The conductor talks to 60 section gateways over real TCP and UDP sockets, and the browser shows 87,423 lightsticks reacting to what the gateways actually received.

> Fan-made educational simulation. Not affiliated with HYBE, BIGHIT MUSIC or BTS.
> No logos, album art, photos, audio or lyrics are included. All visuals are original. The seat map is an **approximate**, original model.

Computer Networks, Assignment 4 ("Build something" with Agentic AI). Node.js 18+, **zero npm dependencies** (only `net`, `dgram`, `http`).

![Show mode: setlist, stadium view with 87,423 lightsticks pulsing green, show console with timeline, live pads](docs/screenshots/show-mode.png)

## How to run it

Everything runs on one computer (macOS, Windows or Linux). Nothing needs to be installed except Node.js, and no internet connection is needed once you have the code.

### 1. Install Node.js 18 or newer

Check in a terminal (on Windows: Command Prompt or PowerShell):

```bash
node -v
```

If it prints `v18` or higher, you're ready. Otherwise, install the **LTS** version from [nodejs.org](https://nodejs.org) and open a new terminal.

### 2. Get the code

```bash
git clone https://github.com/starryhanis/Concert-Lightstick-Controller-Simulation.git
cd Concert-Lightstick-Controller-Simulation
```

Without git: on the GitHub page, click **Code → Download ZIP**, unzip it, and `cd` into the unzipped folder.

There is **no `npm install` step**: the project has zero dependencies and uses only Node's built-in modules.

### 3. Start it

```bash
npm start
```

After about a second, the terminal shows:

```
[start] Ready: open http://localhost:3000   (keep this terminal open; Ctrl+C stops everything)
```

The browser opens by itself. If it doesn't, open **http://localhost:3000** (Chrome is recommended). Keep the terminal open while you use the app.

### 4. Try it (2 minutes)

1. Click **Continue** on the flashing-light warning, then **Skip** (or read) the short tour.
2. Check the top of the page: the conductor is online and it says **Gateways 60/60**.
3. Click **▶ Run demo**. It runs for about 80 seconds and compares the three cases with captions, then shows a summary:
   **UDP, 0% loss** → **UDP, 30% loss** (some sections miss a beat, nothing is late) → **TCP, 30% loss** (nothing is lost, but many commands arrive late).
4. To try it by hand: double-click **MIC Drop** in the setlist, then change **UDP/TCP** and **packet loss** and watch the stadium and the numbers. Press **L** for the packet view and charts.

### 5. Stop it

Press **Ctrl+C** in the terminal. This stops all the processes.

### Tests and benchmark (optional)

```bash
npm test               # 49 unit tests, about 3 s
node test.js --quick   # UDP vs TCP benchmark at 0% and 30% loss, with PASS/FAIL checks, about 30 s
node test.js           # the full benchmark, about 90 s
npm run classic        # classic mode: 200 lightsticks, each with its own gateway
```

### Optional extras

- **AI Show Director with Claude:** start with an Anthropic API key, `ANTHROPIC_API_KEY=your-key npm start` (on Windows PowerShell: `$env:ANTHROPIC_API_KEY="your-key"; npm start`). Without a key, the Director runs its rule-based engine and says so. See [AI Show Director](#ai-show-director-optional).
- **Wireshark:** the included decoder shows the 28-byte light commands. See [Wireshark](#wireshark).
- **Music:** you can load your own audio file in the browser to play in sync. No audio is included.

### If something goes wrong

| Problem | Fix |
|---|---|
| `node: command not found` | Install Node.js (step 1) and open a new terminal. |
| "port … is already in use" | Another program uses port 3000, 7700, 7701 or 41000-41059. Close it, or run on other ports: `node start.js --http 3001 --tcp-port 7710 --udp-port 7711 --udp-base 42000`, then open http://localhost:3001 |
| "The lightstick app is already running" | A copy is already running in another terminal, and the browser opens that one. To restart, press Ctrl+C in the other terminal first. |
| Fewer than 60 gateways connected | Wait a few seconds; they reconnect by themselves. |
| A firewall pop-up appears (Windows/macOS) | Allow it. All traffic stays on this computer (127.0.0.1). |

More detail: the **[step-by-step user guide](USER_GUIDE.md)**. The demo is scripted in [DEMO_SCRIPT.md](DEMO_SCRIPT.md).

### Running the parts separately

The conductor and the gateways are separate programs and can run in separate terminals. The gateways keep retrying until the conductor is up, so start order does not matter:

```bash
node src/conductor.js --sections 60 --transport udp --loss 0
node src/gateway.js --sections 60      # or --only 0-29 here and --only 30-59 in a third terminal
```

## The problem, and why both TCP and UDP

At a stadium concert, tens of thousands of lightsticks change colour together, on the beat. The operator fires a cue and every seat must react **now**. A cue that arrives 300 ms late is worse than useless, because it puts that part of the crowd visibly out of rhythm. But some messages must never be lost: which gateways exist, which song is playing, and the safety settings.

| Message | Transport | Why |
|---|---|---|
| Beat / colour cues | **UDP** | Only useful **now**. If one is lost, the next beat's cue (350-700 ms later) carries the full state again, so retransmitting an old cue would only put the crowd out of rhythm. 28 bytes, no handshake, no head-of-line blocking. |
| JOIN / WELCOME / READY | **TCP** | Registration must arrive exactly once, in order. |
| Heartbeats (PING/PONG) | **TCP** | They prove the control connection is alive (3.5 s timeout) and measure the round-trip time. |
| Song, config, "reduce flashing" | **TCP** | A safety setting must never be lost. |
| FLASH delivery reports | **TCP** | The measurements must be exact. |
| Browser updates | **HTTP + Server-Sent Events** | Browsers cannot open raw TCP/UDP sockets. SSE is one long HTTP response the server keeps writing to. |

## Architecture

```
 Browser (UI)                     Conductor  (src/conductor.js)                Section gateways (src/gateway.js)
 ────────────                     ─────────────────────────────                ─────────────────────────────────
 EventSource /events  ◄── SSE ──  HTTP server :3000 (src/web.js)
 fetch POST /api/...  ── HTTP ──►        │   show player = master clock (src/show.js)
                                         │
                                         │  TCP server :7700  ◄──────────────  TCP client           x60
                                         │    JOIN, READY, PONG, FLASH reports       (one per section)
                                         │    WELCOME, PING, CONFIG, SONG ──────►
                                         │
                                         │  UDP socket :7701  ── 28-byte cue ──►  UDP port 41000 + sectionId   x60
                                         │                                        fan-out to ~1,450 seats each
```

**Why section gateways instead of one socket per seat:** real venues drive seat zones through a few transmitters. 87,000 seats with one TCP and one UDP socket each would be 174,846 sockets, more than this Mac's per-process limit (`kern.maxfilesperproc` = 61,440). Each gateway stands in for one section's transmitter and works out the per-seat timing locally. [Classic mode](#classic-mode-one-socket-per-seat) shows the other design.

### Connection lifecycle

1. The gateway opens a **TCP** connection (3-way handshake) and sends `JOIN {sectionId, tier, seats}`.
2. The conductor checks the section exists and that the seat count matches its own model. Both sides build the same deterministic stadium, so the seat count doubles as a configuration check. It replies `WELCOME {udpPort: 41000 + sectionId}`.
3. The gateway binds its **UDP** socket to that port (or any free port if it is taken) and replies `READY {udpPort}`.
4. Cues now arrive as UDP datagrams (or as TCP JSON lines in TCP mode). After applying each one, the gateway reports `FLASH {seq, lateMs, gap, lit}` over TCP.
5. `PING` every second. If either side hears nothing for 3.5 s it closes the connection, and the gateway reconnects with exponential backoff (250 ms → 4 s, with jitter so 60 gateways do not reconnect at once).

## The protocol

### UDP cue packet, version 1: 28 bytes, big-endian (network byte order)

| Offset | Size | Field | Type | Meaning |
|---:|---:|---|---|---|
| 0 | 2 | magic | uint16 | `0x4C53` = ASCII "LS". Anything else is dropped. |
| 2 | 1 | version | uint8 | Protocol version, currently 1. |
| 3 | 1 | flags | uint8 | bit0 PULSE, bit1 BLACKOUT, bit2 REDUCED, bit3 MANUAL. |
| 4 | 4 | seq | uint32 | Cue sequence number, +1 per cue. A jump means lost packets. |
| 8 | 8 | sentAt | float64 | Conductor send time, ms since Unix epoch (sub-ms precision). |
| 16 | 3 | color | rgb8 | Red, green, blue, 0-255 each. |
| 19 | 1 | pattern | uint8 | 0 ALL, 1 WAVE, 2 RIPPLE, 3 TIER_CHASE, 4 CORNER_CHASE, 5 SPLIT, 6 CHECKER, 7 SECTION_BLOCKS, 8 HEARTBEAT. |
| 20 | 2 | param | uint16 | Pattern parameter, e.g. sweep time in ms. 0 = default. |
| 22 | 1 | intensity | uint8 | Brightness 0-255. |
| 23 | 1 | song | uint8 | Setlist index, 255 = none. |
| 24 | 2 | fadeMs | uint16 | Fade or decay time in ms. |
| 26 | 2 | beat | uint16 | Beat counter (wraps). Drives alternating patterns. |

The same table lives in code as `PACKET_LAYOUT` in [src/protocol.js](src/protocol.js) (a unit test checks it covers all 28 bytes). The decoder never trusts the network: wrong length, magic, version or pattern are rejected without crashing. Gateways drop a datagram older than the last one they applied, because UDP can reorder.

![Packet anatomy in the Network Lab: the 28 bytes of a real cue, decoded field by field](docs/screenshots/packet-anatomy.png)

### TCP control: JSON lines

TCP is a byte stream with **no message boundaries**: one `data` event can hold half a message or three glued together. Every control message is therefore one JSON object followed by `\n`, and [`LineFramer`](src/protocol.js) splits the stream (it also handles a multi-byte UTF-8 character split across two chunks). Types: `JOIN`, `WELCOME`, `READY`, `BIND_FAIL`, `PING`, `PONG`, `CUE` (TCP mode only), `SONG`, `CONFIG`, `FLASH`, `STATS`, `ERROR`. Sockets use `setNoDelay(true)` so small messages are not held back by Nagle's algorithm.

### Simulated loss (localhost never drops packets)

| | What "lost" means here |
|---|---|
| **UDP** | The conductor skips `udp.send()` for that gateway. Nobody retransmits. The gateway notices a jump in the sequence number (a "gap"). |
| **TCP** | The segment "needs a retransmission": the conductor waits a retransmission timeout of 200 ms, doubling per retry (200, 400, 800 … capped at 6.4 s), before the real `socket.write()`. TCP delivers in order, so every later cue to that gateway waits behind it (**head-of-line blocking**). One FIFO queue per connection keeps the order exact. |

Latency and jitter (base delay plus a random extra) can be added to both. On time = applied at most **80 ms** after the conductor fired the cue. Lateness is measured by the gateway from `sentAt`, which works because all processes share one clock on one machine.

## Results

### Benchmark: `node test.js`

60 gateways in a separate process, 87,423 places, 48 cues per scenario at MIC Drop's tempo (170 cues/min, one every 353 ms), fixed seed 42, so it is reproducible. Apple M2 Pro, Node 25.2:

| Cues via | Loss | Deliveries | On time | Late | Missed | Avg late | p95 late | Max late | Gaps seen | Retransmits | Bytes/cue |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| UDP | 0% | 2880 | 100.0% | 0.0% | 0.0% | 3.1 ms | 6.1 ms | 10 ms | 0 | 0 | 28 |
| UDP | 30% | 2880 | 69.6% | 0.0% | 30.4% | 2.4 ms | 4.6 ms | 10 ms | 853 | 0 | 28 |
| TCP | 0% | 2880 | 100.0% | 0.0% | 0.0% | 2.8 ms | 5.1 ms | 7 ms | 0 | 0 | 151 |
| TCP | 30% | 2880 | 56.2% | **43.8%** | 0.0% | 492 ms | 2649 ms | 19001 ms | 0 | 1243 | 152 |

How to read it:

- **UDP at 30% loss:** about 30% of deliveries are missed (those sections stay dim for that beat), but **everything that arrives is on time**. The crowd stays in rhythm.
- **TCP at 30% loss:** nothing is missed, but 44% of deliveries are late, some by seconds. The worst, 19,001 ms, is exactly 7 retransmissions (200+400+800+1600+3200+6400+6400 ms).
- **Gaps seen (853) is lower than not sent (875):** a gateway only notices a missing sequence number when a *later* packet arrives, so losses at the very end are never seen as gaps.
- Head-of-line blocking gets worse when cues are closer together. At 10 cues/s (`--quick`), TCP at 30% had only 28.5% on time.
- `node test.js` ends with 6 automatic PASS/FAIL checks, including "TCP: always in order (no stale cues, no seq gaps)".

### Demo mode (in the browser, one run)

| Phase | On time | Late | Missed | Still arriving | p95 late | Gaps | Retransmits |
|---|---:|---:|---:|---:|---:|---:|---:|
| UDP, 0% loss | 100% | 0% | 0% | 0% | 3 ms | 0 | 0 |
| UDP, 30% loss | 69% | **0%** | 31% | 0% | 3 ms | 1,263 | 0 |
| TCP, 30% loss | 58% | **42%** | **0%** | 1% | 1.4 s | 0 | 1,672 |

![Demo mode, phase 2: UDP with 30% loss. Some sections missed the pulse and stay darker; the lab explains why](docs/screenshots/demo-caption.png)

### Classic mode: one socket per seat

`npm run classic` uses the same code with a small hall of 200 lightsticks, each with **its own** gateway (1 TCP + 1 UDP socket per stick). `node test.js --classic`: 9,600 deliveries per scenario. UDP 30%: 30.2% missed / 0% late; TCP 30%: 0% missed / 40.1% late. All 6 checks pass. It works, but compare the cost:

| | Classic (per-stick sockets) | Stadium (section gateways) |
|---|---:|---:|
| Lightsticks | 200 | 87,423 |
| Gateways / TCP connections | 200 | 60 |
| Sockets (TCP + UDP) | 400 | 120 |
| UDP datagrams per beat | 200 | 60 |
| At 170 BPM (one cue per beat) | ~570 datagrams/s | ~170 datagrams/s |

Scaling classic mode to the whole stadium would need 174,846 sockets and about 250,000 datagrams per second.

## Using the app

### Stadium view

A top-down canvas of the **approximate, original** stadium model: three tiers, a standing floor, a 360-degree centre stage and four catwalks to the corners. **What you see is what the gateways reported**: a section changes only when its gateway says "I applied cue N", so a lost datagram really leaves it dim, and a late TCP cue really pulses out of rhythm. Hover or click a section for its gateway state, RTT, on-time/late/missed counts, gaps, and the reason for its last problem. Zoom with the wheel or pinch, drag to pan, double-click to reset. On the focused map: arrow keys, `+`, `-`, `0`.

87,000 dots at 60 fps without a library:

- Seat-to-pixel positions are computed only when the view changes.
- Each frame writes every seat into one `ImageData` buffer (no per-dot draw calls).
- Sections where every seat does the same thing are computed once.
- The glow is the image halved three times and added back on top.

Measured at 60 fps in headless Chrome (1440 x 900, about 1.3 ms per frame with pattern ALL), and about 7 ms per frame on a 1754 x 1209 Retina canvas with the per-seat WAVE pattern, against a 16.7 ms budget.

### Show console

The conductor runs the show's **master clock** ([src/show.js](src/show.js)); the browser only sends commands. There is no audio: songs play in real time against their timelines.

- **Setlist:** three acts (BTS / KOREA / ARIRANG). Each song shows its colour strip, its BPM (or "no BPM"), and badges for **⚠ Unverified** colours, **Review**-sourced colours and **Surprise** slots. Click to cue a song up, double-click to play it.
- **Transport:** Play/Pause, Stop (back to the red pre-show look), Previous, Next, **GO** (start, or jump to the next cue).
- **Timeline:** sections plus colour cues with a playhead.
  - Click the lane to add a cue, drag to move it.
  - With a cue focused: ←/→ nudges it, Delete removes it.
  - The cue editor sets colour, pattern, pulse on beat, brightness and fade.
- **Tempo:**
  - Shows how the song pulses, e.g. "170 BPM · pulses at half-time (85/min)".
  - Half-time toggle, and **tap tempo**, which also lines the beat grid up with your taps.
  - A song without a BPM only changes colour. No tempo is ever invented.
- **Edit song…:** colours (in order), colour source, BPM (blank = unknown), half-time, length, notes and sections. It can re-spread the colours over the sections. Surprise slots can take a song from the library.
- **Now / Next** bar, **Save / Load** the whole show as JSON. Every edit and every loaded file is validated by the conductor, and an invalid file is refused with the reasons.
- **Live pads:** colours (keys 1-9), patterns, **Hold to flash** (F), **Blackout** (B), **Back to song colours** (R).

Shortcuts: `Space` play/pause, `G` GO, `N`/`P` next/previous song, `S` stop, `1`-`9` colours, `B` blackout, `R` song colours, `F` (hold) flash, `T` UDP/TCP, `L` Network Lab, `?` help.

### Network Lab (`L`)

![Network Lab with TCP and 30% loss: most sections late, p95 over a second, the explanation of head-of-line blocking](docs/screenshots/lab-tcp-30.png)

- **Network conditions:** UDP/TCP, simulated loss (0-50%), latency, jitter.
- **Why did this happen?** A short explanation written from the live numbers for the current mode.
- **Delivery:** on time / late / missed / p95 for the last 60 cues, and a stacked column per cue (✓ ◔ ✕ …) with a hover tooltip and a table view.
- **Traffic per second:** datagrams sent and not sent, cue bytes (28 B binary vs ~150 B JSON), retransmissions, reports, gaps.
- **Section health:** ✓ ◔ ✕ ⊘ per section with the cause, optionally drawn on the map.
- **Packets:** a live log for one section in both directions (UDP cues, TCP cues with retransmissions, control, FLASH reports, heartbeats), plus the **packet anatomy** of the latest UDP cue, decoded in the browser by the same `decodeCue()` the gateways use.

### Demo mode

**▶ Run demo** runs a 78-second script on the conductor with captions: MIC Drop cycling green → red → golden yellow, first over UDP with 0% loss, then UDP with 30% loss, then TCP with 30% loss. It ends with a summary card of the measured numbers. Each phase starts with a loss-free resync cue on the new transport, so losses from one phase never show up as gaps in the next. The network settings are restored afterwards.

![Demo summary card](docs/screenshots/demo-summary.png)

### Music as the master clock (optional, your own file)

The **Music** card (right column) plays **your own audio file** with the show. The file is never part of this project. It is opened in the browser from your own disk, played from memory, and never uploaded to the conductor or saved anywhere, so no audio is ever in the repository (`*.mp3`, `*.wav`, … are also git-ignored).

1. **Load music file…** and pick the file. It is linked to the song whose title appears in the file name (e.g. "…MIC Drop (Steve Aoki Remix)…" → MIC Drop), or you choose the song.
2. The song's length is set to the file's length, so the show and the music end together (an unsaved edit: press Save to keep it).
3. Press **Play** as usual. The music follows the transport (Play, Pause, GO, Stop, clicking the timeline).
4. While both play, the browser reports the music's exact position every 0.5 s. The conductor re-anchors its show clock to it whenever they drift apart by more than 30 ms, so **the beats follow the music**. Measured in the browser: lights and music 2 ms apart, before and after a GO jump.
5. **Delay lights** (-2 to +2 s) shifts the lights against the music, e.g. about 150-250 ms for Bluetooth speakers. **Tap tempo** along with the music lines the beat grid up; near a known BPM it keeps the BPM and only moves the beats.

### AI Show Director (optional)

**AI Director…** (next to Edit song) designs a cue sheet for the current song from its BPM, structure and colours. It then **checks** the sheet and **revises** it. Nothing changes until you press **Apply to timeline**.

- **Which engine runs is always shown.** If `ANTHROPIC_API_KEY` is set in the conductor's environment, it asks **Claude** (`claude-opus-5-5`). Otherwise a clearly labelled **rule-based fallback** runs: deterministic rules written in code, not an AI model. If a Claude call fails (wrong key, rate limit, refusal, timeout), the dialog says so and the rule-based fallback runs instead.

  ```bash
  ANTHROPIC_API_KEY=... npm start     # Claude engine; without the variable: rule-based fallback
  ```

- **The checks** ([src/director.js](src/director.js)):
  - valid patterns and parameters
  - only the song's colours, first appearing in their listed order, all of them used
  - the first cue at 0 s, cues sorted and at least 1 s apart
  - colour changes fade over at least 150 ms (no hard cuts)
  - no pulses or alternating patterns on a song without a BPM
  - a simulation of every pulse, including heartbeat second pulses, proving **never more than 3 flashes in any second**
- **The loop:** problems found in Claude's sheet are sent back to Claude for up to 2 revisions. Whatever is still wrong is fixed by a deterministic repair step, and the dialog lists every round and every repair.
- **Applying** re-runs the checks on the server, so an unsafe sheet is refused even if it is sent straight to the API.
- **Claude request details:** the Messages API via Node's built-in `fetch` (the project has zero npm dependencies, so no SDK package), API version `2026-10-21`, structured JSON output with a schema, effort `medium`. Server-side refusal fallback is on by default (`fallbacks: "default"`). This mode sends the song's title, colours and structure to the Claude API.
- **What was tested:** the Claude path was tested with a mocked API in the unit tests (request headers and body, a revision round, auth-error and refusal fallbacks), but **not against the live API**, because no key was available while building. The rule-based designer produces a valid sheet for all 28 songs (setlist + library) without needing repair.

## Wireshark

Capture on **Loopback: lo0** (macOS) and load the included dissector so the cue packets are decoded:

```bash
wireshark -X lua_script:wireshark/lightstick.lua
```

| Display filter | Shows |
|---|---|
| `lightstick` | decoded cue datagrams (needs the dissector) |
| `udp.srcport == 7701` | cue datagrams from the conductor |
| `udp.dstport >= 41000 && udp.dstport <= 41089` | cue datagrams to the gateways |
| `udp.payload[0:2] == 4c:53` | anything starting with the "LS" magic (no dissector needed) |
| `tcp.port == 7700` | the TCP control connections (use **Follow → TCP Stream** to read the JSON lines) |
| `tcp.port == 7700 && tcp.flags.syn == 1` | 3-way handshakes when gateways connect |
| `tcp.port == 7700 && frame contains "\"t\":\"CUE\""` | cues sent over TCP (TCP mode) |

All filters were checked with Wireshark's `dftest`. Real output from a capture of the running app (`tshark -X lua_script:wireshark/lightstick.lua -Y "lightstick && udp.dstport==41000"`): cues every ~353 ms (170 BPM), and **every second one has the PULSE flag**, which is the half-time safety rule visible on the wire:

```
    1   0.000000    127.0.0.1 → 127.0.0.1    LIGHTSTICK 60 Cue #4  colour #43a047  ALL  beat 189
  181   0.354063    127.0.0.1 → 127.0.0.1    LIGHTSTICK 60 Cue #5  colour #43a047  ALL  PULSE  beat 190
  361   0.706293    127.0.0.1 → 127.0.0.1    LIGHTSTICK 60 Cue #6  colour #43a047  ALL  beat 191
  781   1.059786    127.0.0.1 → 127.0.0.1    LIGHTSTICK 60 Cue #7  colour #43a047  ALL  PULSE  beat 192
```

The same capture shows a gateway being disconnected on purpose (`POST /api/kick`) and coming back: `FIN`, then a new `SYN` / `SYN, ACK` handshake on port 7700, then these JSON lines:

```
{"t":"JOIN","v":1,"sectionId":5,"code":"F6","tier":"floor","seats":2965,"name":"Floor W"}
{"t":"WELCOME","sectionId":5,"code":"F6","udpPort":41005,"heartbeatMs":1000,"config":{"reduceFlashing":false},"transport":"tcp"}
{"t":"READY","sectionId":5,"udpPort":41005}
```

## Stadium model and show data

**Stadium** ([src/stadium.js](src/stadium.js)): procedural and deterministic. 60 sections (configurable 40-90): a standing floor (6 sections, 12,065 places split by the catwalks) and three tiers of 18 sections (lower 28,624, middle 20,348, upper 26,386), **87,423 places** in total. Every seat has a section, tier, angle, row, x/y and distance from the stage, and the 9 light patterns are computed from those values ([src/patterns.js](src/patterns.js)). The gateways and the browser use the same code.

**Setlist** ([data/setlist.json](data/setlist.json)): 23 songs in three acts, with lightstick colours in the order they appear, starting from a red pre-show look.

- **Sources:** colours were **compiled by fans** from other tour dates and may differ by night, version or venue. Each song records its source (`fan-wiki`, `review` or `unverified`), and unverified songs carry a badge.
- **Tempos:** BPM is left empty unless known (only MIC Drop ~170 and FIRE ~100 are set). No tempo is invented. Tap tempo adds one live.
- **Lengths:** placeholders (3:30), except MIC Drop (~3:58).
- **Surprise slots:** [data/library.json](data/library.json) has extra songs for them (Dope ~154 BPM, Spring Day, DNA, Mikrokosmos, I Need U), all with unverified colours. Teal `#00bfa5` was added to the palette for IDOL and a Run BTS variant.

## Safety and accessibility

- **First load:** a photosensitivity warning, then a 3-step tour. *Continue with reduced flashing* and the Esc key choose the safer option.
- **No more than 3 flashes per second** (WCAG 2.3.1), enforced in three places: the conductor, every gateway and the renderer. The network can bunch cues together (a TCP retransmission releases several at once), which is why the gateways and renderer check too. Fast songs pulse at half-time. Pulses rise over 60 ms and fade smoothly, with no hard strobe. Hold-to-flash runs at 2.5 per second and stops by itself after 8 s.
- **Reduce flashing:** pulses become 12% dips at most once per second, below the WCAG flash threshold. The OS setting *prefers-reduced-motion* turns it on in the renderer automatically.
- **Colour is never the only signal:** colour names on every swatch, letters on timeline cues (Gr, Re, GY …), symbols plus text for status.
- **Keyboard and screen readers:** every control works from the keyboard and has a label, with visible focus rings. The map has a section-list alternative, and charts have a table view.
- **Contrast:** checked by script against every panel colour. One failure (3.9:1 hint text) was found and fixed (now 4.7:1 or better).

## Project structure

| Path | What it is |
|---|---|
| `start.js` | `npm start`: conductor + gateways as separate processes, opens the browser |
| `test.js` | UDP/TCP benchmark with PASS/FAIL checks (`--quick`, `--classic`, `--loss`, `--bpm`, `--seed`) |
| `src/protocol.js` | 28-byte cue packet, JSON-lines framing (shared with the browser) |
| `src/conductor.js` | TCP server, UDP sender, heartbeats, cue transport switch, simulated loss |
| `src/gateway.js` | section gateway: TCP client + UDP receiver, gap detection, seat fan-out, reconnects |
| `src/netsim.js` | loss, latency/jitter, TCP retransmission timing and in-order delivery |
| `src/metrics.js` | on time / late / missed per cue and section, causes, rates |
| `src/show.js` | show player (master clock), live pads, validated show editing |
| `src/demo.js` | the 90-second demo script |
| `public/audio-ui.js` | Music card: your own audio file as the master clock (stays in the browser) |
| `src/director.js` | AI Show Director: cue-sheet designer, validator and repair (Claude engine optional) |
| `src/web.js` | HTTP + Server-Sent Events bridge (localhost only, JSON-only POSTs) |
| `src/stadium.js`, `src/patterns.js`, `src/safety.js`, `src/setlist.js` | stadium model, patterns, flash limiter, setlist validation (all shared with the browser) |
| `public/` | the browser UI (`stadium-view.js` renderer, `console.js`, `lab.js`, `demo-ui.js`, `tour.js`) |
| `data/` | setlist and song library |
| `tests/unit.js` | 49 unit tests (`node:assert`, no framework) |
| `wireshark/lightstick.lua` | Wireshark dissector for the cue packet |
| `tools/screenshots.js` | regenerates `docs/screenshots/` with headless Chrome (needs Node 22+) |

## How this was built: Agentic AI

The project was built with an AI coding agent (Claude Code) as a pair-programmer. It planned, wrote code in seven milestones, ran it, read the real output and fixed its own failures. [AI_LOG.md](AI_LOG.md) records every milestone: the prompt, what was done, **what failed and how it was fixed**, and what I learned. Some of the bugs the agent found by running and measuring rather than by reading code:

- Simulated TCP delivered cues out of order: timers rounded to whole milliseconds.
- A 19-second TCP delivery was miscounted as "missed".
- The demo switched loss on in the wrong phase: a timer helper counted from "now" instead of from the demo start. A test now runs the demo 100x faster to prove the timing.
- Seats fell back to an idle colour during long waves. Found by reading back real canvas pixels.
- A form silently refused to save because a field's step size did not match its values.
- macOS's AirPlay Receiver already owns port 7000, which is why the control port is 7700.

## Honest limitations

- **Everything runs on one machine.** Packet loss, latency and TCP retransmission are **simulated** at the application level, because loopback never loses packets. Real TCP retransmits inside the kernel and also has fast retransmit and congestion control, which are not modelled.
- In TCP mode only cue messages go through the simulated retransmission queue. Control messages are sent immediately, so a heartbeat can overtake a delayed cue, which real TCP would not allow.
- Lateness uses one shared clock, which works because all processes share one machine. Across machines this would need clock synchronisation (NTP/PTP).
- A TCP cue that has not arrived yet counts as "still arriving", not missed, while its gateway is connected.
- Cues are one unicast datagram per gateway. A real venue might use multicast or broadcast.
- **The seat map is approximate and original.** Floor sections are less balanced (about 1.5k-3k places) than bowl sections.
- **Colours are fan-compiled and some are unverified.** Tempos and lengths are editable; most are unknown or placeholders.
- The AI Show Director's Claude engine was only tested against a mocked API (no key was available). The rule-based fallback is fully tested.
- Without a music file, songs follow the conductor's clock. With one, the music only plays in the browser that loaded it, and you load it again after reloading the page. Tested with a generated 170 BPM click track, because the browser tool used for testing cannot operate the macOS file picker. Demo numbers vary a little from run to run (random loss), while `node test.js` uses a fixed seed.
- The UI was tested in Chromium (the Claude desktop app's built-in browser and headless Chrome). Safari and Firefox have not been verified.

## License

MIT for the code (see [LICENSE](LICENSE)). Song titles are used only as labels in this fan-made educational simulation.
