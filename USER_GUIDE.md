# User guide: step by step

This guide explains how to use the Lightstick Show Controller, one step at a time, in plain words. For how it works inside, see [README.md](README.md).

## 0. What the system is (one minute)

Three programs work together:

| Program | What it is | Real-world equivalent |
|---|---|---|
| **Conductor** | The brain and the clock. Decides which colour the crowd shows and when. | The lighting operator's control desk |
| **60 gateways** | One per stadium section. Each receives the cues and lights its ~1,450 seats. | The radio transmitters that drive each block of seats |
| **Web page** | What you look at and click. Shows 87,423 lightsticks. | The operator's screen |

The conductor sends each beat to the gateways as a tiny **UDP** message (28 bytes: fast, but may be lost). Everything that must arrive, like "I joined", "I'm alive" and "I got cue 42", goes over **TCP**. The stadium on the page shows what the gateways *really* received. So when a message is lost, you see it.

## 1. Start it

1. Open **Terminal** and go to the project folder:

```bash
cd "/path/to/lightstick simulation"
```

2. Start everything:

```bash
npm start
```

3. Wait for this line (about 1 second):
   `[start] Ready: open http://localhost:3000   (keep this terminal open; Ctrl+C stops everything)`
4. Your browser opens the app by itself. If it doesn't, open **http://localhost:3000** yourself.
5. **Keep the Terminal window open.** Closing it stops the show. To stop on purpose, click the Terminal and press **Ctrl+C**.

The first time, you'll see:

- a **photosensitivity warning**: choose *Continue*, or *Continue with reduced flashing* if flashing bothers you
- a **3-step tour**: press *Next* to read it, or *Skip*. You can replay it later from the **?** button.

## 2. The screen at a glance (Show mode)

| Where | What it is |
|---|---|
| **Top bar** | Connection status (*Conductor online*, *Gateways 60/60*, *UDP · 0% loss*), the **Show / Network Lab** switch, **▶ Run demo**, and **?** for help. |
| **Left: Setlist** | All 23 songs in 3 acts. The coloured strip under each song is its lightstick colours. **⚠ Unverified** means the colours aren't confirmed. |
| **Middle: Stadium** | The crowd seen from above: the centre stage, four catwalks, three tiers and the floor. |
| **Under the stadium** | **Now / Next** (current and upcoming colour) and **Delivery** (how many cues arrived on time). |
| **Middle bottom: Console** | Play controls, the song's tempo, and the **timeline** of colour cues. |
| **Right: Live pads** | Buttons to take over the colours by hand. |
| **Right bottom: Section inspector** | Details about one section. |

## 3. Play a song

1. In the setlist, **double-click "MIC Drop"**. It starts playing.
   *(A single click only selects a song; then press **▶** or **Space** to play.)*
2. Watch the stadium pulse green, and the white **playhead** move along the timeline.
3. The controls:

| Button | Key | What it does |
|---|---|---|
| ▶ / ❚❚ | Space | Play / pause |
| GO | G | Start the song, or jump to the next colour change |
| ⏭ / ⏮ | N / P | Next / previous song |
| ■ | S | Stop (back to the red pre-show look) |

**Why don't some songs pulse?** Only songs with a known tempo (BPM) pulse on the beat. Most have no BPM yet, so they only change colour. That's on purpose: no tempo is made up.
**Why does MIC Drop pulse every other beat?** It's about 170 BPM. For flash safety (never more than 3 flashes per second), fast songs pulse at half-time.

## 4. Take over by hand (live pads)

| Do this | Result |
|---|---|
| Click a colour (or press **1–9**) | The whole crowd switches to that colour. The *LIVE OVERRIDE* badge appears. |
| Click a pattern (Wave, Ripple, Split …) | The crowd uses that pattern. |
| Hold **Hold to flash** (or hold **F**) | Flashes at a safe rate while held. |
| **Blackout** (B) | All lights off; press again for on. |
| **Back to song colours** (R) | Returns to the song's own colours. |

## 5. Look at a section

- **Hover** over the stadium: a box shows that section's details. These are its gateway, round-trip time, how many cues arrived on time, late or missed, and why the last problem happened.
- **Click** a section to keep it in the *Section inspector* on the right.
- **Zoom** with the mouse wheel or pinch, **drag** to move, and **double-click** to reset.

## 6. Edit a song

**On the timeline** (the coloured squares under the play controls):

- Click an **empty spot** to add a colour cue there.
- **Drag** a square to move it.
- Click a square to open the **cue editor** (colour, pattern, pulse on beat, brightness, fade, Delete).
- With a square selected: **←/→** moves it, **Delete** removes it.

**Edit song…** lets you fix:

- the colours, in the order they appear
- where the colours came from (fan-wiki / review / unverified)
- the BPM (leave it **empty** if you don't know it)
- half-time, the song length, notes, and the sections

For the **Surprise song** slots, pick a song from the library list.

**Tap tempo:** while listening to the music, click **Tap tempo** in time with the beat, 4 or more times. The song gets that BPM, and the beats line up with your taps.

### Save your work

- Your edits live in the running program **only**. If you restart, they're gone.
- **● unsaved edits** appears next to *Setlist* when you have changed something.
- Press **Save** (top of the setlist) to download your show as a `.json` file. Press **Load** to bring it back later.

## 6b. Play your own music with the lights

The **Music** card (right column, under the live pads) plays your own audio file in sync with the show. The file stays on your computer: it isn't uploaded and isn't saved in the project.

1. Click **Load music file…** and choose the song file (for example your MIC Drop MP3 from Downloads).
2. The card shows which song it's linked to; it guesses from the file name. The song's length is set to the file's length. Press **Save** if you want to keep that.
3. Select that song in the setlist and press **▶ Play** (or Space). Music and lights start together, and pause, GO and Stop move the music too.
4. **Line up the beats:** while the music plays, click **Tap tempo** 4-8 times exactly on the beat. The pulses then land on the music's beats.
5. **Bluetooth speakers?** They play a bit late, so move **Delay lights** to about 150-250 ms until the pulses match what you hear.
6. After reloading the page, load the file again (the browser forgets it, on purpose).

## 7. AI Show Director (optional)

1. Select a song, then click **AI Director…** (next to *Edit song…*).
2. Read the **Engine** line. It tells you honestly what will run:
   - **Rule-based fallback** (normal): fixed rules written in code, not an AI.
   - **Claude**: only if you started the app with an API key, which costs money per use:

     ```bash
     ANTHROPIC_API_KEY=your-key npm start
     ```

3. Click **Generate cue sheet**. You'll see the design, each checking round (✓ or the problems it found and fixed), and every cue with a reason.
4. Click **Apply to timeline** to use it, or **Close** to throw it away.

## 8. Network Lab: the networking part

Click **Network Lab** in the top bar, or press **L**. The setlist hides, and the right side shows the lab.

| Panel | What it shows |
|---|---|
| **Network conditions** | Switch the cues between **UDP** and **TCP**, and add **packet loss**, **latency** and **jitter**. These are *simulated*, because a single computer never loses packets. |
| **Why did this happen?** | A plain explanation of what you're seeing right now, written from the live numbers. |
| **Delivery** | On time / late / missed, and a bar per cue (green = on time, yellow = late, red = missed). |
| **Traffic** | Packets and bytes per second, retransmissions, and gaps found. |
| **Section health** | One square per section: ✓ fine, ◔ often late, ✕ missing cues, ⊘ offline. Click one to watch it. |
| **Packets** | The real messages for the watched section, plus the **packet anatomy**: one 28-byte cue taken apart field by field. |

**Try this (it's the whole point of the project):**

1. Play MIC Drop and press **G** until it pulses.
2. **UDP, loss 30%:** some sections go dim for a beat (their message was lost), but every pulse that arrives is exactly on the beat. *Late: 0%.*
3. **TCP, loss 30%:** nothing is lost, but lost messages are resent after a wait, and the ones behind them have to queue. Sections pulse **late**, out of rhythm. *Missed: 0%, Late: about 40%.*
4. Press **Reset counters** between experiments.

## 9. Run the demo

Click **▶ Run demo**. It runs by itself for about 80 seconds with captions:

1. UDP, 0% loss
2. UDP, 30% loss
3. TCP, 30% loss

Then a **summary card** compares them with real measured numbers. **Stop demo** ends it at any time, and your network settings are put back. To record it, follow [DEMO_SCRIPT.md](DEMO_SCRIPT.md).

## 10. Terminal commands (for the report)

| Command | What it does | Time |
|---|---|---|
| `npm start` | Starts everything and opens the browser | 1 s |
| `npm test` | Runs the 49 automatic tests | 3 s |
| `node test.js` | UDP vs TCP comparison table with PASS/FAIL checks | about 90 s |
| `node test.js --quick` | Same, faster | about 30 s |
| `npm run classic` | "Classic mode": 200 lightsticks, each with its own connection (why that doesn't scale) | 1 s |

## 11. Wireshark (to see the real packets)

1. Start the app (`npm start`) and play a song.
2. In Terminal, open Wireshark with the included decoder:

```bash
wireshark -X lua_script:wireshark/lightstick.lua
```

3. Capture on **Loopback: lo0**.
4. Type this filter at the top and press Enter:

```
lightstick || tcp.port == 7700
```

5. **LIGHTSTICK** rows are the 28-byte UDP cues. Click one and expand *Lightstick cue* to see the fields.
6. For a TCP row (port 7700), right-click → **Follow → TCP Stream** to read the JSON control messages.

## 12. If something goes wrong

| You see | What it means | What to do |
|---|---|---|
| Red banner **"Conductor offline"** | The program stopped (Terminal closed, or Ctrl+C) | Run `npm start` again. The page reconnects by itself. |
| **"x of 60 sections are offline"** | Some gateways lost their connection | Wait a few seconds; they reconnect by themselves. If not, restart. |
| `npm start` says **"already running … opening it"** | You already started it in another Terminal | Nothing; it just opens the running copy. To restart, press Ctrl+C in the other Terminal first. |
| **"port … is already in use"** | Another program (or another copy) uses that port | Stop it, or run a second copy: `node start.js --http 3001 --tcp-port 7710 --udp-port 7711 --udp-base 42000`, then open http://localhost:3001 |
| Music doesn't start | The browser blocks sound until you click the page once | Click anywhere on the page, then press Play again |
| Music and lights drift or feel off | Speaker delay, or the beat grid isn't lined up | Adjust **Delay lights**; tap along with **Tap tempo** |
| Your edits are gone | The app was restarted without saving | Press **Load** and choose your saved `.json` file. Next time, press **Save**. |
| The stadium is slow or jumpy | Too much running at once | Use Chrome, keep only one tab of the app open, close heavy apps. The small text at the bottom-left of the stadium shows the fps (aim for about 60). |
| Flashing is uncomfortable | — | Tick **Reduce flashing** (right column), or look away. |
| The page looks stuck | — | Reload the page (Cmd+R). The show keeps running in the conductor. |

## 13. Tips for a smooth presentation

- Start `npm start` a few minutes early. Check the top bar says **Conductor online · Gateways 60/60**.
- Use **Chrome**, a window of at least 1280 x 800, and **one** tab of the app (more than about 4 tabs can make it stall).
- Plug in your charger and turn on *Do Not Disturb*.
- During the demo, don't press number keys or **R**: they would take over the colours.
- Afterwards, press **Ctrl+C** in Terminal to stop everything.
