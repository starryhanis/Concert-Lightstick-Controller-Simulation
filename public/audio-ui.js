// Music as the master clock (optional). You pick your own audio file; it plays only in this
// browser (an object URL in memory): it is never uploaded to the conductor or saved in the project.
//
// How the two clocks stay together:
//  - Play / pause / GO / seek still go to the conductor. The music FOLLOWS the show state.
//  - While both play, the browser reports the music's exact position every 0.5 s, and the
//    conductor re-anchors its show clock to it (ShowPlayer.sync). So the beats follow the music.
//  - "Delay lights" shifts the lights against the music (e.g. Bluetooth speakers are ~0.2 s late).
const fmt = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const norm = (s) => String(s).toLowerCase().replace(/\(.*?\)/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();

export function initAudio({ $, esc, state, call, post, showBanner }) {
  const audio = new Audio();
  audio.preload = 'auto';
  let url = null;
  let fileName = '';
  let linked = -1;          // song index the music belongs to
  let delayS = 0;           // lights = music position - delay
  let blockedWarned = false;

  const showPos = () => {
    const p = state.player;
    if (!p) return 0;
    return p.status === 'playing' ? Math.min(p.duration, p.pos + (performance.now() - p.recvPerf) / 1000) : p.pos;
  };
  const clampAudio = (t) => Math.min(Math.max(0, t), Math.max(0, (audio.duration || 0) - 0.05));

  function render() {
    const has = !!url;
    $('#music-unload').hidden = !has;
    $('#music-link-row').hidden = !has;
    $('#music-delay-row').hidden = !has;
    $('#music-vol-row').hidden = !has;
    $('#music-tip').hidden = !has;
    if (!has) { $('#music-status').textContent = 'No music loaded.'; return; }
    const song = state.show?.songs[linked];
    const len = Number.isFinite(audio.duration) ? fmt(audio.duration) : '…';
    $('#music-status').innerHTML = `<strong>${esc(fileName)}</strong> (${len}) plays with <strong>${esc(song ? song.title : '—')}</strong>. Only in this browser; never uploaded.`;
    const sel = $('#music-link');
    if (state.show && sel.options.length !== state.show.songs.length) {
      sel.innerHTML = state.show.songs.map((s, i) => `<option value="${i}">${i + 1}. ${esc(s.title)}</option>`).join('');
    }
    sel.value = String(linked);
  }

  /** Make the song's length match the file, so the show and the music end together. */
  async function matchLength() {
    const song = state.show?.songs[linked];
    if (!song || !Number.isFinite(audio.duration)) return;
    const len = Math.round(audio.duration);
    if (Math.abs(song.durationSec - len) <= 1) return;
    const r = await call('show', { action: 'song', index: linked, patch: { durationSec: len } });
    if (r.ok) showBanner(`Song length of “${esc(song.title)}” set to ${fmt(len)} to match the music file (press Save to keep it).`, 'warn', 6000);
  }

  function guessSong(name) {
    const n = norm(name);
    const songs = state.show?.songs || [];
    // longest title found inside the file name wins (e.g. "MIC Drop" in "BTS - MIC Drop (Steve Aoki Remix)...")
    let best = -1;
    let bestLen = 0;
    songs.forEach((s, i) => {
      const t = norm(s.title);
      if (t.length > bestLen && n.includes(t)) { best = i; bestLen = t.length; }
    });
    return best >= 0 ? best : (state.player?.index ?? 0);
  }

  /** Load a file (or Blob) picked by the user. */
  function load(file, name = file.name || 'music') {
    if (url) URL.revokeObjectURL(url);
    url = URL.createObjectURL(file); // stays in this browser tab's memory
    fileName = name;
    audio.src = url;
    audio.volume = Number($('#music-vol').value) / 100;
    linked = guessSong(name);
    blockedWarned = false;
    audio.addEventListener('loadedmetadata', () => { render(); matchLength(); }, { once: true });
    audio.addEventListener('error', () => showBanner(`This browser cannot play “${esc(name)}”. Try an MP3 or M4A file.`, 'warn', 8000), { once: true });
    render();
  }

  function unload() {
    audio.pause();
    if (url) URL.revokeObjectURL(url);
    url = null;
    audio.removeAttribute('src');
    linked = -1;
    render();
  }

  /** Keep the music in step with the show state (called on every player update and 4x per second). */
  function follow() {
    const p = state.player;
    if (!url || !p || !Number.isFinite(audio.duration)) return;
    if (p.index !== linked) { if (!audio.paused) audio.pause(); return; }
    const want = showPos() + delayS; // music time that matches the show position
    if (p.status === 'playing') {
      if (audio.paused) {
        audio.currentTime = clampAudio(want);
        audio.play().catch(() => {
          if (!blockedWarned) showBanner('The browser blocked the music from starting. Click anywhere on the page once, then press Play again.', 'warn', 8000);
          blockedWarned = true;
        });
        return;
      }
      // a big jump means the show moved (GO, seek, timeline click): the music follows it
      if (Math.abs(audio.currentTime - want) > 0.5) audio.currentTime = clampAudio(want);
    } else {
      if (!audio.paused) audio.pause();
      if (Math.abs(audio.currentTime - want) > 0.25) audio.currentTime = clampAudio(want); // stay cued up
    }
  }
  setInterval(follow, 250);

  // while both play, the music is the master clock: report its position to the conductor
  setInterval(() => {
    const p = state.player;
    if (url && p && p.index === linked && p.status === 'playing' && !audio.paused) {
      call('show', { action: 'sync', t: audio.currentTime - delayS });
    }
  }, 500);

  $('#music-file').onchange = (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (f) load(f);
  };
  $('#music-unload').onclick = unload;
  $('#music-link').onchange = (e) => { linked = Number(e.target.value); render(); matchLength(); };
  $('#music-delay').oninput = (e) => {
    delayS = Number(e.target.value) / 1000;
    $('#music-delay-out').textContent = `${e.target.value} ms`;
  };
  $('#music-vol').oninput = (e) => {
    audio.volume = Number(e.target.value) / 100;
    $('#music-vol-out').textContent = `${e.target.value}%`;
  };

  return {
    onPlayer() { follow(); },
    onShow() { if (url) render(); },
    load, // used by tests with a generated track
    get state() { return { loaded: !!url, linked, paused: audio.paused, time: audio.currentTime, duration: audio.duration, delayS }; },
  };
}
