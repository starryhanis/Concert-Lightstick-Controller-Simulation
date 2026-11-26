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
