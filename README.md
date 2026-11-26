# Stadium Lightstick Show Controller

> Fan-made educational simulation. Not affiliated with HYBE, BIGHIT MUSIC or BTS.
> No logos, album art, photos, audio or lyrics are included. All visuals are original.

**Status:** work in progress (Computer Networks, Assignment 4). Milestone M1 done: protocol, stadium model, patterns, safety limiter, setlist data. Networking (M2) is next.

## The problem

At a stadium concert, tens of thousands of lightsticks change colour together, on the beat. The show operator sends a cue and every seat must react **now**. A cue that arrives 300 ms late is worse than useless, because it puts that part of the crowd visibly out of rhythm.

This project simulates the lighting operator's controller for an 87,000-place stadium and uses real sockets to show why:

- **cue frames go over UDP** (fast, no waiting for lost packets, a late cue is just dropped), and
- **registration and control go over TCP** (must arrive, in order: who is connected, which song, safety settings).

## Architecture (planned, M2)

```
Browser ──HTTP + Server-Sent Events :3000──► Conductor
                                              │  TCP :7000  JSON lines: JOIN / WELCOME / READY / PING / SONG / CONFIG / FLASH
                                              │  UDP → 41000+id  28-byte binary cue frames
                                              ▼
                                   ~60 section gateways (1 TCP + 1 UDP socket each)
                                   each fans a cue out to its ~1,450 seats
```

Why gateways instead of one socket per seat: real venues drive seat zones through a few transmitters, and 87,000 sockets would hit operating-system limits. Each gateway stands in for one section's transmitter.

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
npm test
```

`npm start` (conductor + gateways + browser) arrives in M2/M3.

## Honest limitations (so far)

- The seat map is approximate and original. Floor sections are less balanced (about 1.5k-3k places) than bowl sections.
- Colours are fan-compiled and some are unverified. Tempos and durations are editable.
- Everything runs on one machine (localhost). Packet loss and latency will be **simulated** (M2), because localhost does not lose packets.

## License

MIT for the code (see [LICENSE](LICENSE)). Song titles are used only as labels in this fan-made educational simulation.
