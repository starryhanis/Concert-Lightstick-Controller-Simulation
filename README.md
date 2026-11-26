# Stadium Lightstick Show Controller

> Fan-made educational simulation. Not affiliated with HYBE, BIGHIT MUSIC or BTS.
> No logos, album art, photos, audio or lyrics are included. All visuals are original.

**Status:** feature-complete for the assignment (Computer Networks, Assignment 4). M6 done: 90-second demo mode with captions and a measured summary, first-run tour, accessibility pass, classic mode. M7 (final README, Wireshark screenshots, demo script) is next.

## The problem

At a stadium concert, tens of thousands of lightsticks change colour together, on the beat. The show operator sends a cue and every seat must react **now**. A cue that arrives 300 ms late is worse than useless, because it puts that part of the crowd visibly out of rhythm.

This project simulates the lighting operator's controller for an 87,000-place stadium and uses real sockets to show why:

- **cue frames go over UDP** (fast, no waiting for lost packets, a late cue is just dropped), and
- **registration and control go over TCP** (must arrive, in order: who is connected, which song, safety settings).

## Architecture

```
 Browser (UI)                     Conductor  (src/conductor.js)                Section gateways (src/gateway.js)
 ────────────                     ─────────────────────────────                ─────────────────────────────────
 EventSource /events  ◄── SSE ──  HTTP server :3000 (src/web.js)
 fetch POST /api/...  ── HTTP ──►        │
                                         │  TCP server :7700  ◄──────────────  TCP client     x60
                                         │    JOIN, READY, PONG, FLASH reports      (one per section)
                                         │    WELCOME, PING, CONFIG, SONG ──────►
                                         │
                                         │  UDP socket :7701  ── 28-byte cue ──►  UDP port 41000 + sectionId   x60
                                         │                                        fan-out to ~1,450 seats each
```

Why gateways instead of one socket per seat: real venues drive seat zones through a few transmitters, and 87,000 sockets would hit operating-system limits. Each gateway stands in for one section's transmitter.

### Connection lifecycle

1. The gateway opens a **TCP** connection and sends `JOIN {sectionId, tier, seats}`.
2. The conductor checks the section exists and that the seat count matches its own model. Both sides build the same deterministic stadium, so the seat count doubles as a config check. It replies `WELCOME {udpPort: 41000 + sectionId}`.
3. The gateway binds its **UDP** socket to that port (or any free port if it is taken) and sends `READY {udpPort}`.
4. From then on, cues arrive as UDP datagrams (or as TCP JSON lines in TCP mode). After applying each cue, the gateway sends a `FLASH` report back over TCP: `{seq, lateMs, gap, lit}`.
5. The conductor sends `PING` every second. If either side hears nothing for 3.5 s it closes the connection, and the gateway reconnects with exponential backoff (250 ms, 500 ms ... up to 4 s).

### Which protocol carries what, and why

| Message | Transport | Why |
|---|---|---|
| Cue frames (colour, pattern, beat) | **UDP** | A cue is only useful **now**. If one is lost, the next beat's cue (~350-700 ms later) carries the full state again, so retransmitting an old cue would only put the crowd out of rhythm. 28 bytes, no handshake, no head-of-line blocking. |
| JOIN / WELCOME / READY | **TCP** | Registration must arrive exactly once, in order. |
| Heartbeats (PING/PONG) | **TCP** | They prove the control connection itself is alive. RTT is measured from them. |
| Song changes, config, safety settings | **TCP** | "Reduce flashing" must never be lost. |
| FLASH delivery reports | **TCP** | The metrics must be exact. |
| Browser updates | **HTTP + SSE** | Browsers cannot open raw TCP/UDP sockets. SSE is one long HTTP response the server keeps writing to, and the browser reconnects to it automatically. |

### Simulated loss (localhost never drops packets)

| | What "lost" means here |
|---|---|
| **UDP** | The conductor skips `udp.send()` for that gateway. Nobody retransmits. The gateway notices a jump in the sequence number (a "gap"). |
| **TCP** | The segment "needs a retransmission". The conductor waits a retransmission timeout (RTO) of 200 ms, doubling on every retry (200, 400, 800 ... capped at 6.4 s), before the real `socket.write()`. TCP delivers in order, so every later cue to that gateway waits behind it (**head-of-line blocking**). |

Latency and jitter (base delay plus a random extra) can be added to both. Only cue messages are subject to simulated loss. Control messages are sent immediately.

## Stadium view (browser)

Open `http://localhost:3000` after `npm start`. The map is an **approximate, original** top-down drawing: three tiers, the standing floor, the centre stage and four catwalks.

- **What you see is what the gateways reported, not what the conductor intended.** A section changes only when its gateway reports "I applied cue N" over TCP. A lost UDP datagram therefore really leaves that section dim for that beat, and a late TCP cue really pulses out of rhythm.
- **Hover or click a section** to see its gateway state, round-trip time, on-time/late/missed counts, gaps seen, and a plain-language reason for its last problem. A section inspector list does the same for keyboard users.
- **Live pads** (right column) override the song colours: colour swatches with names (keys 1-9), patterns, Hold to flash (F), Blackout (B), Back to song colours (R).
- **Zoom and pan:** mouse wheel or pinch, drag, double-click to reset. On the focused map: arrow keys, `+`, `-`, `0`.
- **Soft state:** when nothing else is being sent, the conductor repeats the current look every 2 s. A section that missed a colour change, or a gateway that just reconnected, catches up without any retransmission.

How it draws 87,000 dots at 60 fps without a library:

1. Seat-to-pixel positions are computed only when you zoom, pan or resize.
2. Each frame writes every visible seat straight into one `ImageData` pixel buffer. There are no per-dot draw calls, and the same pixels are overwritten every frame, so nothing needs clearing.
3. Sections where every seat does the same thing (pattern ALL) are computed once per section instead of once per seat.
4. The glow is the dot image halved three times and added back on top, scaled up. It is cheap and works in every browser (no canvas blur filter).

Measured in the Claude desktop app's built-in Chromium browser on an M2 Pro (Retina, 1754 x 1209 canvas, 87,423 dots, WAVE pattern at 170 BPM): **about 6.3 ms to colour the seats + 0.7 ms to compose = about 7 ms per frame**, against a 16.7 ms budget for 60 fps. A zoom/pan step costs about 13 ms more for that frame.

## Show console

The conductor runs the show's **master clock** (`src/show.js`, the `ShowPlayer`). The browser only sends commands and draws what it is told, so every gateway follows one clock. There is no audio: a song plays in real time against its timeline.

- **Setlist** (left): three acts (BTS / KOREA / ARIRANG) with each song's colour strip, BPM ("no BPM" when unknown), and badges for **Unverified** colours, **Review**-sourced colours and **Surprise** slots. Click to cue a song up, double-click to play it.
- **Transport:** Play/Pause, Stop (back to the red pre-show look), Previous, Next, and **GO** (start the song, or jump straight to the next cue).
- **Timeline:** the song's sections (intro, verse, pre-chorus, chorus, bridge, outro) with colour cues on a lane and a moving playhead.
  - Click the lane to add a cue. It copies the look under it, then you edit it.
  - Drag a cue to move it. With a cue focused, ←/→ nudges it 1 s (Shift: 0.1 s) and Delete removes it.
  - Click the section bar to jump there.
  - The cue editor sets colour, pattern, pulse on beat, brightness and fade.
- **Tempo:** shows the BPM and how often it pulses (MIC Drop: "170 BPM · pulses at half-time (85/min)"). There is a half-time toggle and **tap tempo**: tap 4+ times and the beat grid also shifts to land on your taps. Songs without a BPM get colour changes only; no tempo is ever invented.
- **Edit song…** fixes the colours (ordered list), colour source, BPM (blank = unknown), half-time, length, notes and section structure. It can re-spread the colours evenly over the sections. Surprise slots can take a song from the library (Dope, Spring Day, DNA, Mikrokosmos, I Need U; colours unverified).
- **Now / Next** bar: the current colour, pattern and section, and the next cue with a countdown (or the next song).
- **Save / Load:** download the whole show (colours, tempos, timelines) as JSON, or load one back. Every edit and every loaded file is validated by the conductor first; an invalid file is refused with the reasons. `node src/conductor.js --show my-show.json` starts with your own file.

Keyboard shortcuts (press `?` in the app): `Space` play/pause, `G` GO, `N`/`P` next/previous song, `S` stop, `1`-`9` colours, `B` blackout, `R` back to song colours, `F` (hold) flash, `T` UDP/TCP. Shortcuts are off while typing in a field.

Beat cues: with a known BPM, the conductor sends **one cue per beat**. Only safe beats pulse (half-time above 140 BPM, never more than 3 flashes/s); the other beats carry the same colour as a hold, so they also repair any section that missed a cue (soft state).

## Network Lab

Switch with the header toggle (**Show / Network Lab**, key `L`). Show mode hides all of this so the operator only sees the show. Lab mode hides the setlist and opens the lab panel:

- **Network conditions:** cue transport UDP/TCP, simulated loss (0-50%), latency and jitter, and a counter reset.
- **Why did this happen?** A short explanation written from the live numbers, for the current mode. Examples:
  - UDP 30%: "30% of deliveries … were missed … nothing is resent … the gateways noticed 412 gaps".
  - TCP 30%: "TCP never loses a cue (missed: 0%) … 39% were late, p95 1.6 s … head-of-line blocking".
  - It also covers latency vs jitter, offline gateways and reduced flashing.
- **Delivery:** on time / late / missed / p95 lateness over the last 60 cues, and a stacked column per cue: ✓ on time, ◔ late, ✕ missed, … not yet arrived. It has a dashed marker where you switched transport, a hover tooltip, and a "Show as table" view.
- **Traffic per second:** UDP datagrams (and how many were not sent), cue bytes (28-byte datagrams vs ~150-byte JSON lines), simulated TCP retransmissions, gateway reports, gaps seen, control bytes.
- **Section health:** one cell per section from its last 20 cues: ✓ on time, ◔ often late, ✕ missing cues, ⊘ offline, with % on time and the cause of its last problem. "Outline problem sections" draws the same symbols on the stadium map. Click a cell to inspect that section and watch its packets.
- **Packets:** a live log for one watched section, in both directions.
  - Conductor → gateway: UDP cues, TCP cues (with retransmissions and head-of-line waits), WELCOME/CONFIG/SONG/PING.
  - Gateway → conductor: FLASH reports, PONG, STATS.
  - Each row expands to the raw hex or JSON. Filters, pause.
  - **Packet anatomy:** the latest UDP cue decoded field by field in the browser with the same `decodeCue()` the gateways use, so the hex you see is the real packet. A dropped one shows "NOT SENT (simulated loss)".

Status colours follow a fixed status palette (on time `#0ca30c`, late `#fab219`, missed `#d03b3b`). They always come with a symbol and a text label, so colour is never the only signal.

## Demo mode (90 seconds)

Press **▶ Run demo** in the header. The conductor runs a scripted scenario (`src/demo.js`, so the timing does not depend on the browser), shows captions over the stadium, switches to the Network Lab, and measures every phase. MIC Drop plays at about 170 BPM with half-time pulses, and each phase cycles green → red → golden yellow:

1. **UDP, 0% loss:** every section pulses together.
2. **UDP, 30% loss (simulated):** dim patches (a section that misses a cue can even keep the previous colour for a beat), but every pulse that arrives is on time.
3. **TCP, 30% loss (simulated):** nothing is lost, but sections pulse late and out of rhythm.

Then a summary card. Real result from the built-in browser on an M2 Pro (one run; it varies a little):

| Phase | On time | Late | Missed | Still arriving | p95 late | Gaps | Retransmits |
|---|---:|---:|---:|---:|---:|---:|---:|
| UDP, 0% loss | 100% | 0% | 0% | 0% | 3 ms | 0 | 0 |
| UDP, 30% loss | 69% | **0%** | 31% | 0% | 3 ms | 1,263 | 0 |
| TCP, 30% loss | 58% | **42%** | **0%** | 1% | 1.4 s | 0 | 1,672 |

Each phase starts with one loss-free "resync" cue on the new transport, so a UDP loss from the previous phase is not counted as a gap in the next one. Cues from the last 0.4 s of a phase are left out of its numbers. Stop the demo at any time; the network settings are restored afterwards.

## Classic mode: why not one socket per seat?

```bash
npm run classic           # 200 lightsticks, each with its OWN gateway (1 TCP + 1 UDP socket)
node test.js --classic    # the same UDP/TCP comparison with 200 gateways
```

Classic mode uses the same code with a small hall of 200 lightsticks where every stick is its own "section". It works (`node test.js --classic`: 9,600 deliveries per scenario, UDP 30%: 30.2% missed / 0% late, TCP 30%: 0% missed / 40.1% late, all checks PASS), but look at the cost:

| | Classic (per-stick sockets) | Stadium (section gateways) |
|---|---:|---:|
| Lightsticks | 200 | 87,423 |
| Gateways / TCP connections | 200 | 60 |
| Sockets (TCP + UDP) | 400 | 120 |
| UDP datagrams per beat | 200 | 60 |
| At 170 BPM (one cue per beat) | ~570 datagrams/s | ~170 datagrams/s |

Scaling classic mode to the whole stadium would need 87,423 gateways: **174,846 sockets** (more than this Mac's per-process limit, `kern.maxfilesperproc` = 61,440) and about **250,000 datagrams per second**. Section gateways that fan out locally keep it at 60 connections and about 170 datagrams per second.

## Safety, onboarding and accessibility

- **First load:** a photosensitivity warning, then a 3-step tour (the crowd, the show, the network). Both are remembered in the browser. Run the tour again from the help dialog (`?`). The *Continue with reduced flashing* button, and the Esc key, choose the safer option.
- **No more than 3 flashes per second** (WCAG 2.3.1), enforced in the conductor, in every gateway and in the renderer. Fast songs pulse at half-time. Hold-to-flash runs at 2.5 per second and stops by itself after 8 s.
- **Reduce flashing:** pulses become 12% dips at most once per second. The OS setting *prefers-reduced-motion* switches it on in the renderer automatically, and turns off UI animations.
- **Colour is never the only signal:** swatches and setlist colour strips have names, timeline cues carry letters (Gr, Re, GY …), and status uses symbols (✓ ◔ ✕ ⊘) plus text.
- **Keyboard:** everything works with the keyboard (see `?`), with visible focus rings. The map has a section list alternative. Charts have a table view.
- **Contrast:** text colours were checked with a script against every panel colour. One failed (hint text at 3.9:1) and was fixed (now 4.7:1 or better).

## UDP cue packet, version 1 (28 bytes, big-endian / network byte order)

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

The same table lives in code as `PACKET_LAYOUT` in [src/protocol.js](src/protocol.js), and a unit test checks that it covers all 28 bytes.

TCP control messages are **JSON lines**: one JSON object per line, ending in `\n`. TCP is a byte stream with no message boundaries, so the newline is our boundary ([`LineFramer`](src/protocol.js)).

## Stadium model (approximate)

An **approximate, original** seat model, inspired by Bukit Jalil National Stadium in Kuala Lumpur. It is not an official seat map. The model has a 360-degree centre stage on the pitch, four catwalks to the corners, and three tiers. Output of `npm test`:

| Tier | Sections | Places |
|---|---:|---:|
| Floor (standing) | 6 | 12,065 |
| Lower | 18 | 28,624 |
| Middle | 18 | 20,348 |
| Upper | 18 | 26,386 |
| **Total** | **60** | **87,423** |

Section count is configurable from 40 to 90. Every seat has a section, tier, angle, row, x/y position and distance from the stage, and the light patterns are computed from those values ([src/patterns.js](src/patterns.js)). The gateways and the browser use the same code.

## Show data

[data/setlist.json](data/setlist.json) holds a 23-song, three-act setlist (BTS / KOREA / ARIRANG) with lightstick colours in the order they appear.

- Colours were **compiled by fans** from other tour dates and may differ by night, version or venue. Each song records its source: `fan-wiki`, `review` or `unverified`. Unverified songs get a badge in the UI.
- **BPM is left empty when unknown.** No tempo is invented. Songs without a BPM get colour changes only, and you can tap a tempo.
- Song durations are **placeholders** (3:30) except MIC Drop (~3:58).
- [data/library.json](data/library.json) has extra songs for the two surprise slots, with colours unverified.

## Safety: flashing lights

Flashing light can trigger photosensitive seizures. This project follows WCAG 2.3.1 (no more than **3 flashes in any 1 second**):

- Fast songs default to **half-time pulses**: MIC Drop at ~170 BPM pulses at 85.
- A hard limiter ([src/safety.js](src/safety.js)) runs in the conductor, in each gateway and in the renderer, because the network can bunch cues together (for example, a TCP retransmission releasing several queued cues at once).
- Pulses rise over 60 ms and fade smoothly. There is no hard on/off strobe.
- "Reduce flashing" turns pulses into 12% dips, which is below the WCAG flash threshold.

## Running

Requires Node.js 18 or newer. There are no npm dependencies.

```bash
npm start          # conductor + 60 gateways (separate processes) + opens http://localhost:3000
npm test           # unit tests
node test.js       # UDP vs TCP benchmark (about 90 s)
```

Run the pieces separately, for example in two terminals:

```bash
node src/conductor.js --sections 60 --transport udp --loss 0
node src/gateway.js --sections 60            # or --only 0-29 in one terminal and --only 30-59 in another
```

Useful options: `--sections 40..90`, `--floor 0|4|6|8`, `--latency 20 --jitter 10`, `--metronome 85` (conductor), `--gateway-procs 4` (start.js). The gateways retry until the conductor is up, so start order does not matter.

## Results: UDP vs TCP (`node test.js`)

60 gateways in a separate process, 87,423 places, 48 cues per scenario at MIC Drop's tempo (170 cues/min, one every 353 ms), seed 42. "On time" means applied at most 80 ms after the conductor fired the cue. Loss is simulated. Measured on an Apple M2 Pro with Node 25.2:

| Cues via | Loss | Deliveries | On time | Late | Missed | Avg late | p95 late | Max late | Gaps seen | Retransmits | Bytes/cue |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| UDP | 0% | 2880 | 100.0% | 0.0% | 0.0% | 4.0 ms | 8.0 ms | 14 ms | 0 | 0 | 28 |
| UDP | 30% | 2880 | 69.6% | 0.0% | 30.4% | 2.8 ms | 5.3 ms | 10 ms | 853 | 0 | 28 |
| TCP | 0% | 2880 | 100.0% | 0.0% | 0.0% | 3.0 ms | 5.5 ms | 9 ms | 0 | 0 | 151 |
| TCP | 30% | 2880 | 56.2% | **43.8%** | 0.0% | 492 ms | 2649 ms | 19001 ms | 0 | 1243 | 151 |

How to read it:

- **UDP at 30% loss**: about 30% of deliveries are missed (those sections stay dim for that beat), but every cue that does arrive is on time. The crowd stays in rhythm.
- **TCP at 30% loss**: nothing is missed, but 44% of deliveries are late, some by seconds. The worst one, 19,001 ms, is exactly 7 retransmissions (200+400+800+1600+3200+6400+6400 ms). Those sections flash out of rhythm.
- **Gaps seen (853) is lower than not-sent (875)** because a gateway can only notice a missing sequence number when a *later* packet arrives. Losses at the very end of a run are never seen as gaps.
- Head-of-line blocking gets worse as cues get closer together. At 10 cues/s (`node test.js --quick`), TCP at 30% loss had only 28.5% on time (71.5% late).
- The few ms of lateness at 0% loss come from one gateway process handling 60 sockets one after another.

## Wireshark

Capture on the loopback interface (`lo0` on macOS). Display filters:

| Filter | Shows |
|---|---|
| `udp.srcport == 7701` | cue datagrams from the conductor |
| `udp.dstport >= 41000 && udp.dstport <= 41089` | cue datagrams to the gateways |
| `udp.payload[0:2] == 4c:53` | anything starting with the "LS" magic |
| `tcp.port == 7700` | the TCP control connections (JOIN, WELCOME, PING, FLASH ...) |
| `tcp.port == 7700 && tcp.flags.syn == 1` | the 3-way handshakes when gateways connect |
| `tcp.port == 7700 && frame contains "\"t\":\"CUE\""` | cues sent over TCP (TCP mode) |

## Honest limitations (so far)

- The seat map is approximate and original. Floor sections are less balanced (about 1.5k-3k places) than bowl sections.
- Colours are fan-compiled and some are unverified. Tempos and durations are editable.
- Everything runs on one machine (localhost). Packet loss, latency and TCP retransmission are **simulated** at the application level, because loopback never loses packets. Real TCP retransmits inside the kernel and also has fast retransmit and congestion control, which are not modelled.
- A TCP cue that has not arrived yet is counted as "not yet arrived", never as missed, while its gateway is connected, because TCP keeps retransmitting until it gets through. It only becomes missed if the connection drops.
- In TCP mode, only cue messages go through the simulated retransmission queue. Control messages are sent immediately, so a heartbeat can overtake a delayed cue, which real TCP would not allow.
- Lateness is measured with one shared clock, which only works because all processes run on the same machine. Across machines you would need clock synchronisation (NTP/PTP).
- Demo numbers vary a little from run to run (random loss). `node test.js` uses a fixed seed and is reproducible.
- The browser UI was tested only in the Claude desktop app's built-in (Chromium-based) browser. Safari and Firefox are not verified yet. It uses ES modules, `EventSource`, `<dialog>`, `ResizeObserver` and canvas 2D, which all current browsers support.
- Cues are sent as one unicast datagram per gateway. A real venue might use multicast or broadcast, which would send one packet for all sections.

## License

MIT for the code (see [LICENSE](LICENSE)). Song titles are used only as labels in this fan-made educational simulation.
