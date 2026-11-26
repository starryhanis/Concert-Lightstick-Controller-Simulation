# 2-minute demo script

A script for recording the project demo. The built-in **Run demo** button does most of the work: it runs for 78 seconds and you talk over it. Timings are approximate.

## Before you record (not part of the 2 minutes)

1. Close other apps and turn on Do Not Disturb. Use a window at least 1280 x 800.
2. In a terminal: `npm start`. The browser opens at http://localhost:3000.
3. Acknowledge the safety warning, skip the tour, choose **Show** mode, and leave the show on the red pre-show look. Do not press Play.
4. Make sure the header says **Conductor online · Gateways 60/60 · UDP · 0% loss**.
5. Optional, for a longer version: Wireshark capturing on **Loopback: lo0** with `wireshark -X lua_script:wireshark/lightstick.lua` and the display filter `lightstick || tcp.port == 7700`.

## The script

| Time | On screen | Say (in your own words) |
|---|---|---|
| 0:00 - 0:15 | The red stadium in Show mode. | "This is a lighting controller for a stadium concert: a fan-made simulation of an 87,000-place stadium in Kuala Lumpur. Every lightstick has to change colour on the beat, and a cue that arrives late is useless." |
| 0:15 | Click **▶ Run demo**. It switches to the Network Lab. | "This demo measures three cases with MIC Drop, at about 170 BPM. For flash safety it pulses at half time." |
| 0:21 - 0:45 | **1/3 · UDP, 0% loss.** Point at the header (Gateways 60/60), then at the packet anatomy in the lab. | "One conductor talks to 60 section gateways. Each gateway has one TCP socket, for joining, heartbeats and delivery reports, and one UDP socket for the cues. A cue is one 28-byte datagram. Each gateway lights about 1,450 seats. Everything is on time: 100%." |
| 0:45 - 1:09 | **2/3 · UDP, 30% loss.** Point at the dim patches, then at the Late tile (0%) and the gaps count. | "Now 30% of the datagrams are dropped. It's simulated, because localhost never loses packets. The dim patches are sections that missed a beat. Nothing is resent, because a resent cue would come too late. Every pulse that does arrive is exactly on the beat: late is 0%. The gateways count the missing sequence numbers as gaps." |
| 1:09 - 1:33 | **3/3 · TCP, 30% loss.** Point at sections pulsing out of step, the Late tile and p95, and the retransmits. | "Same loss, but over TCP. Nothing is lost, missed is 0%, but each lost segment waits for a retransmission timeout: 200, then 400 milliseconds. TCP delivers in order, so every later cue waits too. That's head-of-line blocking. About 40% of deliveries are late, and the crowd drifts out of rhythm." |
| 1:33 - 1:50 | The **summary card**. | "Side by side: UDP loses some beats but stays in rhythm; TCP loses nothing but is late. So cues go over UDP, and everything that must arrive (registration, heartbeats, settings, reports) goes over TCP." |
| 1:50 - 2:00 | Close the card. Optionally show `node test.js` output or `AI_LOG.md`. | "The same comparison runs as an automated benchmark, `node test.js`. I built this with an AI coding agent; every step is in AI_LOG.md. Fan-made and educational, not affiliated with HYBE, BIGHIT MUSIC or BTS." |

## Optional extra 30 seconds: Wireshark

- Show the `LIGHTSTICK` rows: "Every row is one 28-byte cue: sequence number, colour, pattern. Cues come every 353 ms, and every second one has the PULSE flag: that's the half-time safety rule, visible on the wire."
- Click one row and expand **Lightstick cue**: the fields match the packet anatomy in the app.
- In the app, open the Network Lab and click a section in **Section health** to watch it. Then show a `tcp.port == 7700` row and use **Follow TCP Stream**: "Control is plain JSON lines over TCP: JOIN, WELCOME, READY, PING and PONG, and FLASH reports."

## If something goes wrong

- **"Conductor offline" banner:** the terminal running `npm start` was closed. Start it again; the page reconnects by itself.
- **Fewer than 60 gateways:** wait a few seconds (they reconnect with backoff), or restart `npm start`.
- **Something looks wrong mid-demo:** press **Stop demo**. The network settings are restored, and you can run it again.
- **Flashing is uncomfortable:** turn on **Reduce flashing**. The demo still works, with gentle pulses.
