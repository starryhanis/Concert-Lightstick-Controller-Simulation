/**
 * Show player: the conductor's master clock for the setlist.
 *
 * It walks through a song in real time (there is no audio here), and turns the
 * song timeline into cues for the conductor to send:
 *   - a timeline cue (e.g. "chorus: Red, ALL, pulse")   -> changes the current look
 *   - a beat (if the song has a BPM)                    -> one cue per beat; it pulses only on
 *                                                          beats the safety rules allow
 * Live pads override the look until "back to song colours". Every edit to the
 * show is validated before it is accepted.
 */
import { EventEmitter } from 'node:events';
import {
  songTimeline, cueIndexAt, sectionIndexAt, resolveColor, validateShow, colorForSection, SECTION_LOOK, SECTION_TYPES,
} from './setlist.js';
import { beatDivision, pulseRate } from './safety.js';
import { PATTERN_INFO, patternName, patternId } from './patterns.js';
import { nowMs, NO_SONG } from './protocol.js';

const clone = (x) => JSON.parse(JSON.stringify(x));
const round1 = (v) => Math.round(v * 10) / 10;
const FLASH_AUTO_STOP_MS = 8000; // hold-to-flash stops by itself if the "release" never arrives

/** Turn a timeline cue into a conductor look. */
export function lookFromCue(cue, palette, songIndex = NO_SONG) {
  const pattern = patternName(patternId(cue.pattern ?? 'ALL'));
  const color = resolveColor(palette, cue.color) ?? { hex: '#ffffff', name: 'White' };
  return {
    color: color.hex, colorName: color.name, pattern,
    param: cue.param ?? PATTERN_INFO[pattern].defaultParam ?? 0,
    intensity: cue.intensity ?? 1, fadeMs: cue.fadeMs ?? 400, pulse: cue.pulse !== false,
    song: songIndex, blackout: false,
  };
}

/**
 * Beat and cue events of a song with from <= t < to (seconds). Pure function, unit-tested.
 * Beats sit on a grid: beatOffset + k * (60 / bpm). Only every `div`-th beat pulses.
 */
export function songEvents(song, from, to, { reduceFlashing = false } = {}) {
  const ev = [];
  songTimeline(song).cues.forEach((q, i) => { if (q.at >= from && q.at < to) ev.push({ t: q.at, type: 'cue', i }); });
  if (song.bpm) {
    const bs = 60 / song.bpm;
    const off = (((song.beatOffset || 0) % bs) + bs) % bs;
    const div = beatDivision(song.bpm, { halfTime: song.halfTime, reduceFlashing });
    for (let k = Math.ceil((from - off) / bs - 1e-9); off + k * bs < to; k++) {
      const t = off + k * bs;
      if (t < 0 || t >= song.durationSec || t < from) continue;
      ev.push({ t, type: 'beat', k, pulse: div > 0 && k % div === 0 });
    }
  }
  // at the same instant the cue goes first, so the beat already carries the new look
  ev.sort((a, b) => a.t - b.t || (a.type === 'cue' ? -1 : 1));
  return ev;
}

export class ShowPlayer extends EventEmitter {
  /**
   * @param {import('./conductor.js').Conductor} conductor
   * @param {object} show     a validated "lightstick-show/1" object (data/setlist.json)
   * @param {object} library  { songs: [...] } extra songs for the surprise slots
   */
  constructor(conductor, show, library = { songs: [] }) {
    super();
    this.c = conductor;
    this.library = library;
    this.version = 0;
    this.status = 'preshow'; // preshow | playing | paused | stopped | ended
    this.index = 0;
    this.pos = 0;
    this.startedAt = 0;
    this.lastT = 0;
    this.cueIdx = -1;
    this.override = null;
    this.flashTimer = null;
    this.setShow(show, { silent: true });
    this.c.setLook(this.houseLook(), { fire: false });
    // keep the browser's playhead in sync while playing
    this.syncTimer = setInterval(() => { if (this.status === 'playing') this.emitPlayer(); }, 250);
    this.syncTimer.unref?.();
  }

  // ------------------------------------------------------------------ helpers
  clock() { return performance.now() / 1000; }
  song(i = this.index) { return this.show.songs[i]; }
  get palette() { return this.show.palette; }
  get reduceFlashing() { return !!this.c.config.reduceFlashing; }

  position() {
    if (this.status !== 'playing') return this.pos;
    return Math.min(this.song().durationSec, this.clock() - this.startedAt);
  }

  houseLook() {
    const p = this.show.show?.preShow || { color: 'red', pattern: 'ALL', intensity: 0.55, fadeMs: 1500 };
    return lookFromCue({ ...p, pulse: false }, this.palette, NO_SONG);
  }

  timelineLook(i = this.index, t = this.position()) {
    const tl = songTimeline(this.song(i));
    const ci = cueIndexAt(tl, t);
    return ci < 0 ? this.houseLook() : lookFromCue(tl.cues[ci], this.palette, i);
  }

  effectiveLook() {
    const base = this.status === 'playing' || this.status === 'paused' ? this.timelineLook() : this.houseLook();
    if (!this.override) return base;
    const o = this.override;
    const look = { ...base, ...o };
    if (o.color) look.colorName = resolveColor(this.palette, o.color)?.name ?? o.color;
    if (o.pattern) look.param = o.param ?? PATTERN_INFO[o.pattern]?.defaultParam ?? 0;
    return look;
  }

  /** Hand the current look to the conductor (it also re-sends it as soft state when idle). */
  applyLook({ fire = true } = {}) {
    this.c.setLook(this.effectiveLook(), { fire: fire && !this.c.metronome });
  }

  beatNear(t, windowSec) {
    const song = this.song();
    if (!song.bpm) return false;
    const bs = 60 / song.bpm;
    const off = (((song.beatOffset || 0) % bs) + bs) % bs;
    const k = Math.round((t - off) / bs);
    return Math.abs(off + k * bs - t) < windowSec && this.status === 'playing';
  }

  // ------------------------------------------------------------------ transport
  play() {
    if (this.status === 'playing') return;
    if (this.status === 'ended') { this.index = 0; this.pos = 0; }
    this.c.stopMetronome();
    this.startedAt = this.clock() - this.pos;
    this.lastT = this.pos;
    this.status = 'playing';
    this.cueIdx = cueIndexAt(songTimeline(this.song()), this.pos);
    this.applyLook({ fire: !this.beatNear(this.pos, 0.06) });
    this.loop();
    this.emitPlayer();
  }

  pause() {
    if (this.status !== 'playing') return;
    this.pos = this.position();
    this.status = 'paused';
    clearTimeout(this.timer);
    this.emitPlayer(); // the crowd keeps the current look (the conductor repeats it as soft state)
  }

  toggle() { if (this.status === 'playing') this.pause(); else this.play(); }

  stop() {
    clearTimeout(this.timer);
    this.status = 'stopped';
    this.pos = 0;
    this.cueIdx = -1;
    this.applyLook(); // back to the house look (red pre-show)
    this.emitPlayer();
  }

  /** Select a song. If the show is playing, the new song starts at once. */
  load(i, { play } = {}) {
    if (!Number.isInteger(i) || i < 0 || i >= this.show.songs.length) throw new RangeError(`no song ${i}`);
    const wasPlaying = this.status === 'playing';
    clearTimeout(this.timer);
    this.index = i;
    this.pos = 0;
    this.cueIdx = -1;
    this.status = 'stopped';
    if (play ?? wasPlaying) this.play();
    else this.emitPlayer();
    this.c.setSong({ index: i, title: this.song().title, colors: this.song().colors });
  }

  next() { if (this.index < this.show.songs.length - 1) this.load(this.index + 1); }
  prev() { if (this.position() > 3 || this.index === 0) this.seek(0); else this.load(this.index - 1); }

  /** GO: start the song, or (while playing) jump straight to the next timeline cue. */
  go() {
    if (this.status !== 'playing') return this.play();
    const tl = songTimeline(this.song());
    const t = this.position();
    const nextCue = tl.cues.find((q) => q.at > t + 0.05);
    if (nextCue) this.seek(nextCue.at);
    else this.next();
  }

  seek(t) {
    const song = this.song();
    t = Math.min(Math.max(0, Number(t) || 0), song.durationSec - 0.1);
    if (this.status === 'playing') { this.startedAt = this.clock() - t; this.lastT = t; } else this.pos = t;
    this.cueIdx = cueIndexAt(songTimeline(song), t);
    if (this.status === 'playing' || this.status === 'paused') this.applyLook();
    if (this.status === 'playing') this.loop();
    this.emitPlayer();
  }

  /**
   * Music as the master clock: the browser that plays the song's audio file reports the
   * music's position every half second while both are playing, and the show clock is
   * re-anchored to it if they drift apart by more than 30 ms. (Play, pause and seek still
   * come from the transport; the browser makes the music follow those.)
   * @returns {{drift: number}} how far the show was from the music, in ms
   */
  sync(t) {
    if (this.status !== 'playing') return { drift: 0 };
    const song = this.song();
    t = Math.min(Math.max(0, Number(t) || 0), song.durationSec - 0.05);
    const drift = t - this.position();
    if (Math.abs(drift) > 0.03) {
      this.startedAt = this.clock() - t;
      if (drift < 0) this.lastT = t; // went back a little: don't fire those beats twice
      this.loop();
    }
    return { drift: Math.round(drift * 1000) };
  }

  /** The scheduler: process every event up to "now", then sleep until the next one. */
  loop() {
    clearTimeout(this.timer);
    if (this.status !== 'playing') return;
    const song = this.song();
    const t = this.position();
    for (const e of songEvents(song, this.lastT, t + 1e-6, { reduceFlashing: this.reduceFlashing })) {
      if (e.type === 'cue') {
        this.cueIdx = e.i;
        // if a beat lands within 60 ms, let that beat carry the new look instead of an extra cue
        this.applyLook({ fire: !this.beatNear(e.t, 0.06) });
        this.emitPlayer();
      } else {
        this.fireBeat(e);
      }
    }
    this.lastT = t + 1e-6;
    if (t >= song.durationSec - 1e-3) { this.endSong(); return; }
    const upcoming = songEvents(song, this.lastT, Math.min(song.durationSec, t + 2), { reduceFlashing: this.reduceFlashing })[0];
    const nextT = Math.min(upcoming ? upcoming.t : t + 0.25, song.durationSec);
    this.timer = setTimeout(() => this.loop(), Math.max(1, (nextT - this.position()) * 1000));
  }

  fireBeat(e) {
    this.c.beat = e.k & 0xffff;
    const look = this.effectiveLook();
    this.c.look = { ...this.c.look, ...look };
    this.c.fire(look, { pulse: e.pulse && look.pulse, blackout: look.blackout });
  }

  endSong() {
    clearTimeout(this.timer);
    this.pos = 0;
    this.cueIdx = -1;
    if (this.index < this.show.songs.length - 1) {
      this.index++;
      this.status = 'stopped'; // armed on the next song; the crowd holds the outro look
      this.c.setSong({ index: this.index, title: this.song().title, colors: this.song().colors });
    } else {
      this.status = 'ended';
    }
    this.emitPlayer();
  }

  // ------------------------------------------------------------------ live pads
  setOverride(patch) {
    const o = { ...(this.override || {}) };
    for (const k of ['color', 'pattern', 'param', 'blackout', 'intensity', 'pulse']) if (k in patch) o[k] = patch[k];
    if (o.color) {
      const c = resolveColor(this.palette, o.color);
      if (!c) throw new RangeError(`unknown colour ${o.color}`);
      o.color = c.hex;
    }
    if (o.pattern) o.pattern = patternName(patternId(o.pattern));
    this.override = Object.keys(o).length ? o : null;
    this.applyLook({ fire: true });
    this.emitPlayer();
  }

  clearOverride() {
    this.override = null;
    this.applyLook({ fire: true });
    this.emitPlayer();
  }

  toggleBlackout() {
    this.setOverride({ blackout: !this.override?.blackout });
  }

  /** Hold-to-flash: pulses at a safe rate while held (2.5/s, or 1/s with reduced flashing). */
  flash(on) {
    clearInterval(this.flashTimer);
    clearTimeout(this.flashAutoStop);
    this.flashTimer = null;
    if (on) {
      const tick = () => {
        const look = this.effectiveLook();
        if (look.blackout) return;
        this.c.fire({ ...look, pattern: 'ALL', intensity: 1, fadeMs: 300 }, { pulse: true, manual: true });
      };
      tick();
      this.flashTimer = setInterval(tick, this.reduceFlashing ? 1000 : 400);
      this.flashAutoStop = setTimeout(() => this.flash(false), FLASH_AUTO_STOP_MS);
    }
    this.emitPlayer();
  }

  // ------------------------------------------------------------------ editing
  setShow(show, { silent = false } = {}) {
    const v = validateShow(show);
    if (!v.ok) throw Object.assign(new Error(`invalid show: ${v.errors.slice(0, 3).join('; ')}`), { errors: v.errors });
    this.show = clone(show);
    this.version++;
    this.dirty = false; // edits since the show was loaded or last saved
    if (this.index >= this.show.songs.length) this.index = 0;
    if (!silent) this.emitShow();
  }

  /** Apply a change to a copy, validate the whole show, and only then accept it. */
  edit(index, fn) {
    if (!this.show.songs[index]) throw new RangeError(`no song ${index}`);
    const draft = clone(this.show);
    const result = fn(draft.songs[index], draft);
    const v = validateShow(draft);
    if (!v.ok) throw Object.assign(new Error(v.errors[0]), { errors: v.errors });
    this.show = draft;
    this.version++;
    this.dirty = true;
    if (index === this.index) {
      const tl = songTimeline(this.song());
      this.cueIdx = cueIndexAt(tl, this.position());
      if (this.status === 'playing' || this.status === 'paused') this.applyLook({ fire: this.status === 'paused' || !this.song().bpm });
      if (this.status === 'playing') this.loop();
    }
    this.emitShow();
    this.emitPlayer();
    return result;
  }

  /** Make the generated default timeline editable (copy it into the song). */
  static materialize(song) {
    if (!song.timeline || !Array.isArray(song.timeline.cues) || !song.timeline.cues.length) {
      song.timeline = clone(songTimeline(song));
    }
    song.timeline.generated = false;
    return song.timeline;
  }

  updateSong(index, patch) {
    const allowed = ['title', 'bpm', 'halfTime', 'durationSec', 'colors', 'colorSource', 'notes', 'beatOffset'];
    return this.edit(index, (song) => {
      for (const k of Object.keys(patch)) {
        if (!allowed.includes(k)) throw new RangeError(`cannot edit ${k}`);
        song[k] = patch[k];
      }
      if ('bpm' in patch) {
        song.bpm = patch.bpm === '' || patch.bpm == null ? null : round1(Number(patch.bpm));
        song.bpmSource = song.bpm == null ? undefined : 'edited';
      }
      if ('durationSec' in patch) {
        song.durationSource = 'edited';
        if (song.timeline?.cues) song.timeline.cues = song.timeline.cues.filter((q) => q.at <= song.durationSec);
      }
    });
  }

  addCue(index, cue) {
    return this.edit(index, (song) => {
      const tl = ShowPlayer.materialize(song);
      const q = { at: round1(cue.at), color: cue.color, pattern: cue.pattern ?? 'ALL', pulse: cue.pulse !== false, intensity: cue.intensity ?? 1, fadeMs: cue.fadeMs ?? 450 };
      tl.cues.push(q);
      tl.cues.sort((a, b) => a.at - b.at);
      return { cue: tl.cues.indexOf(q) };
    });
  }

  updateCue(index, ci, patch) {
    return this.edit(index, (song) => {
      const tl = ShowPlayer.materialize(song);
      const q = tl.cues[ci];
      if (!q) throw new RangeError(`no cue ${ci}`);
      for (const k of ['at', 'color', 'pattern', 'pulse', 'intensity', 'fadeMs', 'param']) if (k in patch) q[k] = patch[k];
      if ('at' in patch) q.at = round1(Math.min(song.durationSec, Math.max(0, Number(patch.at))));
      tl.cues.sort((a, b) => a.at - b.at);
      return { cue: tl.cues.indexOf(q) };
    });
  }

  deleteCue(index, ci) {
    return this.edit(index, (song) => {
      const tl = ShowPlayer.materialize(song);
      if (!tl.cues[ci]) throw new RangeError(`no cue ${ci}`);
      if (tl.cues.length === 1) throw new RangeError('a song needs at least one cue');
      tl.cues.splice(ci, 1);
      return { cue: -1 };
    });
  }

  /** Rebuild the cues from the song's colour list, spread evenly over its sections. */
  respread(index) {
    return this.edit(index, (song) => {
      const tl = ShowPlayer.materialize(song);
      tl.cues = tl.sections.map((s, k) => ({ at: s.start, color: colorForSection(k, tl.sections.length, song.colors), ...SECTION_LOOK[s.type] }));
    });
  }

  setSections(index, sections) {
    return this.edit(index, (song) => {
      if (!Array.isArray(sections) || !sections.length) throw new RangeError('need at least one section');
      const tl = ShowPlayer.materialize(song);
      const s = sections
        .map((x) => ({ type: x.type, start: round1(Math.max(0, Math.min(song.durationSec - 1, Number(x.start) || 0))) }))
        .sort((a, b) => a.start - b.start);
      for (const x of s) if (!SECTION_TYPES.includes(x.type)) throw new RangeError(`unknown section type ${x.type}`);
      s[0].start = 0;
      s.forEach((x, k) => { x.dur = round1((k + 1 < s.length ? s[k + 1].start : song.durationSec) - x.start); });
      if (s.some((x) => x.dur <= 0)) throw new RangeError('two sections start at the same time');
      tl.sections = s;
    });
  }

  /** Replace a song's whole timeline (e.g. a cue sheet from the AI Show Director). */
  setTimeline(index, timeline, by = 'operator') {
    return this.edit(index, (song) => {
      const tl = { sections: timeline.sections, cues: timeline.cues.map((q) => ({ ...q })), generated: false, by };
      tl.cues.sort((a, b) => a.at - b.at);
      song.timeline = tl;
    });
  }

  /** Put a library song into a surprise slot. Colours stay unverified. */
  fromLibrary(index, libraryId) {
    const lib = this.library.songs.find((s) => s.id === libraryId);
    if (!lib) throw new RangeError(`no library song ${libraryId}`);
    return this.edit(index, (song) => {
      if (!song.surprise) throw new RangeError('only surprise slots can take a library song');
      Object.assign(song, {
        title: lib.title, bpm: lib.bpm, durationSec: lib.durationSec, durationSource: lib.durationSource,
        colors: [...lib.colors], colorSource: lib.colorSource, notes: lib.notes || '', libraryId: lib.id, timeline: null,
      });
    });
  }

  /**
   * Tap tempo. bpm from the browser's taps; msAgo = how long ago the last tap was,
   * so the beat grid can be shifted to land on the taps.
   */
  tap(bpm, msAgo = 0) {
    bpm = round1(Number(bpm));
    if (!(bpm >= 40 && bpm <= 260)) throw new RangeError('tap tempo must be 40-260 BPM');
    return this.edit(this.index, (song) => {
      // Within 3% of a known tempo, the taps are only used to line the beats up (phase),
      // because a human tap is less exact than the song's real BPM.
      const keep = song.bpm && Math.abs(bpm - song.bpm) / song.bpm <= 0.03;
      if (!keep) { song.bpm = bpm; song.bpmSource = 'tap'; }
      const tapPos = this.position() - Math.max(0, Number(msAgo) || 0) / 1000;
      const bs = 60 / song.bpm;
      song.beatOffset = Math.round((((tapPos % bs) + bs) % bs) * 1000) / 1000;
      return { bpm: song.bpm, kept: !!keep };
    });
  }

  // ------------------------------------------------------------------ state for the browser
  playerState() {
    const song = this.song();
    const tl = songTimeline(song);
    const t = this.position();
    const div = beatDivision(song.bpm, { halfTime: song.halfTime, reduceFlashing: this.reduceFlashing });
    const nextCue = tl.cues.find((q) => q.at > t + 1e-3);
    const nextSong = this.show.songs[this.index + 1];
    let next = null;
    if (nextCue) {
      const l = lookFromCue(nextCue, this.palette);
      next = { at: nextCue.at, in: nextCue.at - t, color: l.color, colorName: l.colorName, pattern: l.pattern, section: tl.sections[sectionIndexAt(tl, nextCue.at)]?.type };
    } else if (nextSong) {
      const l = lookFromCue(songTimeline(nextSong).cues[0], this.palette);
      next = { song: this.index + 1, title: nextSong.title, color: l.color, colorName: l.colorName, pattern: l.pattern };
    }
    return {
      version: this.version, status: this.status, index: this.index, pos: t, at: nowMs(),
      duration: song.durationSec, cueIdx: this.cueIdx, sectionIdx: sectionIndexAt(tl, t),
      section: tl.sections[sectionIndexAt(tl, t)]?.type ?? null,
      bpm: song.bpm ?? null, halfTime: !!(song.halfTime ?? (song.bpm > 140)), div, pulsesPerSec: song.bpm ? pulseRate(song.bpm, div) : 0,
      override: this.override, flashing: !!this.flashTimer, look: this.effectiveLook(), next,
    };
  }

  emitPlayer() { this.emit('player', this.playerState()); }
  emitShow() { this.emit('show', { ...this.show, version: this.version, dirty: this.dirty }); }

  /** The show was downloaded with "Save": nothing unsaved any more. */
  markSaved() {
    if (!this.dirty) return;
    this.dirty = false;
    this.emitShow();
  }

  /** POST /api/show { action, ... } */
  command(action, a = {}) {
    switch (action) {
      case 'play': return this.play();
      case 'pause': return this.pause();
      case 'toggle': return this.toggle();
      case 'stop': return this.stop();
      case 'next': return this.next();
      case 'prev': return this.prev();
      case 'go': return this.go();
      case 'load': return this.load(Number(a.index), { play: a.play });
      case 'seek': return this.seek(a.t);
      case 'override': return this.setOverride(a.patch || {});
      case 'release': return this.clearOverride();
      case 'blackout': return this.toggleBlackout();
      case 'flash': return this.flash(!!a.on);
      case 'tap': return this.tap(a.bpm, a.msAgo);
      case 'sync': return this.sync(a.t);
      case 'song': return this.updateSong(Number(a.index), a.patch || {});
      case 'cue-add': return this.addCue(Number(a.index), a.cue || {});
      case 'cue-update': return this.updateCue(Number(a.index), Number(a.cue), a.patch || {});
      case 'cue-delete': return this.deleteCue(Number(a.index), Number(a.cue));
      case 'respread': return this.respread(Number(a.index));
      case 'sections': return this.setSections(Number(a.index), a.sections);
      case 'library': return this.fromLibrary(Number(a.index), a.libraryId);
      case 'timeline': return this.setTimeline(Number(a.index), a.timeline, a.by);
      case 'load-show': {
        this.stop();
        this.setShow(a.show);
        this.index = 0;
        this.override = null;
        this.status = 'preshow';
        this.applyLook();
        this.emitPlayer();
        return { songs: this.show.songs.length };
      }
      default: throw new RangeError(`unknown show action ${action}`);
    }
  }

  dispose() {
    clearTimeout(this.timer);
    clearInterval(this.syncTimer);
    clearInterval(this.flashTimer);
    clearTimeout(this.flashAutoStop);
  }
}
