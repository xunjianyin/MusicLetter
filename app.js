/*
  Music Letter — interactive typography, with a song attached.

  Model: the letter is a list of characters (state.events). Each character
  maps to a note (or a rest) from the current scale, and the melody is a
  pure function of the text, scale and tempo: one eighth note per character,
  a one-step rest per space, a two-step rest per line break. Playback is
  scheduled on the Tone.js Transport (audio clock); visuals follow it.
*/
(() => {
'use strict';

if (window.gsap && window.MotionPathPlugin) {
  gsap.registerPlugin(MotionPathPlugin);
}

// Optional libraries are loaded on first use, so that the page does not wait
// for them (physics toggle, MP3 export).
const LIBS = {
  matter: 'https://cdn.jsdelivr.net/npm/matter-js@0.19.0/build/matter.min.js',
  lame: 'https://cdn.jsdelivr.net/npm/lamejs@1.2.1/lame.min.js',
  id3: 'https://cdn.jsdelivr.net/npm/browser-id3-writer@4.1.0/dist/browser-id3-writer.min.js',
};
const scriptPromises = new Map();
function loadScript(url) {
  if (!scriptPromises.has(url)) {
    scriptPromises.set(url, new Promise((resolve, reject) => {
      const el = document.createElement('script');
      el.src = url; el.async = true;
      el.onload = resolve;
      el.onerror = () => { scriptPromises.delete(url); reject(new Error('Could not load ' + url)); };
      document.head.appendChild(el);
    }));
  }
  return scriptPromises.get(url);
}

const prefersReducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

// ============================================================================
// STATE
// ============================================================================
const state = {
  theme: 'sonnet',
  pattern: 'plain',
  paperSize: 'letter',
  align: 'left',
  font: 'Pacifico',
  palette: 'majorC',
  instrument: 'sine_soft',
  playheadStyle: 'kitten',

  synth: null,
  pad: null,
  padStarted: false,
  effects: { reverb: null, delay: null },
  keyToNote: {},
  events: [], // { char, note, x, y }

  tempo: 1.0,        // speed factor; bpm = BASE_BPM * tempo
  rhythm: 'typed',   // 'typed' (recorded gaps) or 'even'
  lastTypedAt: null, // clock time of the last keystroke that inserted a character
  reverbPct: 22,
  volumeDb: -12,
  ambient: false,

  audioReady: false,
  master: null,      // limiter in front of the destination
  padTimer: null,

  undoStack: [],
  composing: false,
  presetJob: null,   // { remaining: string[], timer } while a preset types itself

  lastKeyTs: 0,
  inactivityMs: 2200,
  scheduledTimeout: null,
  welcomeShown: true,

  physics: {
    engine: null, world: null, runner: null,
    groundBodies: [], wallBodies: [],
    letterBodies: [],
    enabled: false,
    settleCounter: 0,
    snapped: false,
  },

  playback: {
    tl: null,
    part: null,
    isPlaying: false,
  },

  playheadPreset: null,
  showTrail: false,

  // Caret index: insertion point in state.events. Always >= 0 and <= events.length.
  caretIndex: 0,
};

const CONFIG = {
  PERFORMANCE: { MAX_TRAIL_DOTS: 60 },
  STORAGE: { KEY: 'music-letter-v3' },
  AUDIO: { DELAY_WET: 0.16, MAX_POLYPHONY: 24 },
  BASE_BPM: 96,
  STEP_TICKS: 96,         // one eighth note at Tone's default 192 PPQ
  NEWLINE_STEPS: 2,
  SPACE_STEPS: 1,
  NOTE_SEC: 0.22,
  ANIMATE_MAX_CHARS: 12,  // inserts longer than this (paste) skip the falling animation
  UNDO_LIMIT: 200,
};

const playbackTuning = {
  arcLiftMin: 22,
  arcLiftMax: 72,
  arcLiftFactor: 0.26,
  letterElasticity: 0.5,
  playheadElasticity: 0.8,
  playheadYOffsetPx: -6,
};

// Test and debugging hook: every note that is triggered (live or in playback)
// is recorded here with its audio-clock time.
const noteLog = [];
function logNote(entry) {
  noteLog.push(entry);
  if (noteLog.length > 1000) noteLog.splice(0, noteLog.length - 1000);
}

// Theme metadata
const themes = {
  sonnet:   { font: 'Pacifico',         palette: 'majorC',     instrument: 'sine_soft' },
  nocturne: { font: 'Great Vibes',      palette: 'minorA',     instrument: 'music_box' },
  bloom:    { font: 'Dancing Script',   palette: 'pentatonicC',instrument: 'felt_piano' },
  vellum:   { font: 'Cormorant Garamond', palette: 'dorianD',  instrument: 'pluck' },
  aurora:   { font: 'Fraunces',         palette: 'lydianF',    instrument: 'epiano' },
};

// Musical palettes
const palettes = {
  majorC:      ['C4','D4','E4','F4','G4','A4','B4','C5'],
  minorA:      ['A3','B3','C4','D4','E4','F4','G4','A4'],
  pentatonicC: ['C4','D4','E4','G4','A4','C5','D5','E5'],
  dorianD:     ['D4','E4','F4','G4','A4','B4','C5','D5'],
  lydianF:     ['F4','G4','A4','B4','C5','D5','E5','F5'],
  mixolydianG: ['G3','A3','B3','C4','D4','E4','F4','G4'],
  phrygianE:   ['E3','F3','G3','A3','B3','C4','D4','E4'],
  blues:       ['C4','Eb4','F4','Gb4','G4','Bb4','C5'],
  japanese:    ['C4','Db4','F4','G4','Ab4','C5','Db5'],
};

const NOTE_CHARSET = 'abcdefghijklmnopqrstuvwxyz0123456789.,;:!?\'"()[]{}-_/\\|@#$%^&*+=<>~`';

function buildKeyToNote(paletteName) {
  const pool = palettes[paletteName] || palettes.majorC;
  const mapping = {};
  for (let i = 0; i < NOTE_CHARSET.length; i++) mapping[NOTE_CHARSET[i]] = pool[i % pool.length];
  return mapping;
}

// The single definition of the text-to-music mapping.
//  - whitespace (space, tab, newline): a rest (null)
//  - a-z, 0-9 and ASCII punctuation: a fixed note of the scale; uppercase = lowercase
//  - accented Latin letters: the note of their base letter (é -> e)
//  - anything else (CJK, emoji, other scripts): a scale note chosen by code point
function noteForChar(ch, keyToNote = state.keyToNote, paletteName = state.palette) {
  if (!ch || /^\s+$/.test(ch)) return null;
  const lower = ch.toLowerCase();
  if (keyToNote[lower]) return keyToNote[lower];
  const base = lower.normalize('NFD').replace(/[̀-ͯ]/g, '');
  if (base.length === 1 && keyToNote[base]) return keyToNote[base];
  const pool = palettes[paletteName] || palettes.majorC;
  return pool[ch.codePointAt(0) % pool.length];
}

const graphemeSegmenter = (typeof Intl !== 'undefined' && Intl.Segmenter) ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;

// Split text into user-perceived characters, normalising line breaks and
// dropping control characters other than the newline.
function splitGraphemes(text) {
  const clean = String(text).replace(/\r\n?/g, '\n').replace(/\t/g, ' ').replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '');
  if (graphemeSegmenter) return Array.from(graphemeSegmenter.segment(clean), s => s.segment);
  return Array.from(clean);
}

function remapNotes() {
  for (const e of state.events) e.note = noteForChar(e.char);
}

// Rhythm. Each character may carry `gap`: the time between the previous
// keystroke and this one, quantised to sixteenth notes (1..GAP_MAX) when the
// visitor typed it. Pasted text, IME commits and the examples carry no gap.
// In "as typed" mode a character starts `gap` sixteenths after the previous
// one; without a gap (or in "even" mode) it starts one even step after the
// previous character: an eighth note, or a quarter note after a line break.
const SIXTEENTH_TICKS = 48;   // at Tone's default 192 PPQ
const GAP_MAX = 32;           // two bars of 4/4: a long pause is capped here

function evenAdvanceTicks(e) {
  if (e.char === '\n') return CONFIG.STEP_TICKS * CONFIG.NEWLINE_STEPS;
  if (!e.note) return CONFIG.STEP_TICKS * CONFIG.SPACE_STEPS;
  return CONFIG.STEP_TICKS;
}

function quantizeGap(ms, bpm = currentBpm()) {
  const sixteenthMs = 60000 / bpm / 4;
  return Math.max(1, Math.min(GAP_MAX, Math.round(ms / sixteenthMs)));
}

// Deterministic schedule for the current letter: a function of the text, the
// recorded gaps, the scale and the rhythm mode. Times are in Transport ticks
// so that a tempo change during playback rescales the remaining notes.
function buildSchedule(events = state.events, rhythm = state.rhythm) {
  const notes = [];
  const eventTicks = [];
  let ticks = 0;
  events.forEach((e, i) => {
    if (i > 0) {
      const g = rhythm === 'typed' && e.gap ? e.gap * SIXTEENTH_TICKS : evenAdvanceTicks(events[i - 1]);
      ticks += g;
    }
    eventTicks.push(ticks);
    if (e.note) notes.push({ ticks, note: e.note, index: i, char: e.char, velocity: e.char !== e.char.toLowerCase() ? 0.95 : 0.75 });
  });
  const totalTicks = events.length ? ticks + evenAdvanceTicks(events[events.length - 1]) : 0;
  return { notes, eventTicks, totalTicks };
}

// Gaps are stored one character per letter character: '0' = no gap, else the
// base64url digit for 1..32. Strings of the wrong length are ignored.
const GAP_DIGITS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
function encodeGaps(events = state.events) {
  return events.some(e => e.gap) ? events.map(e => GAP_DIGITS[e.gap || 0]).join('') : '';
}
function decodeGaps(str, count) {
  if (typeof str !== 'string' || !str || Array.from(str).length !== count) return null;
  return Array.from(str, c => { const v = GAP_DIGITS.indexOf(c); return v >= 1 && v <= GAP_MAX ? v : 0; });
}

// Time source for gap measurement; replaceable by tests through the hook.
let clockNow = () => performance.now();

function currentBpm() { return CONFIG.BASE_BPM * state.tempo; }
function ticksToSeconds(ticks, bpm = currentBpm()) { return (ticks / 192) * (60 / bpm); }

// Presets
const presets = {
  moonlight: {
    label: 'Moonlight',
    theme: 'nocturne',
    pattern: 'staff',
    font: 'Great Vibes',
    palette: 'minorA',
    instrument: 'music_box',
    align: 'center',
    playheadStyle: 'moon',
    text: 'moonlight\non the quiet street\nyou are sleeping\nand i am writing',
  },
  haiku: {
    label: 'A spring haiku',
    theme: 'bloom',
    pattern: 'watercolor',
    font: 'Dancing Script',
    palette: 'pentatonicC',
    instrument: 'felt_piano',
    align: 'center',
    playheadStyle: 'heart',
    text: 'petals on the wind\na small bird pauses to sing\nspring finds us again',
  },
  postcard: {
    label: 'Postcard',
    theme: 'vellum',
    pattern: 'parchment',
    font: 'Cormorant Garamond',
    palette: 'dorianD',
    instrument: 'pluck',
    align: 'left',
    playheadStyle: 'star',
    text: 'dear friend,\nthe sea is kind today\nthe sky is apricot\ni miss you often',
  },
  confession: {
    label: 'A quiet confession',
    theme: 'aurora',
    pattern: 'dotted',
    font: 'Fraunces',
    palette: 'lydianF',
    instrument: 'epiano',
    align: 'left',
    playheadStyle: 'comet',
    text: 'if i were braver\nif the night were shorter\nif my hands were steady\ni would tell you',
  },
};

// ============================================================================
// Theme / pattern / paper
// ============================================================================
function setTheme(theme) {
  state.theme = theme;
  document.documentElement.setAttribute('data-theme', theme);
  updateSwatchSelection(theme);
  persistToStorage();
}

function setPattern(pattern) {
  state.pattern = pattern;
  document.documentElement.setAttribute('data-pattern', pattern);
  document.querySelectorAll('[data-pattern]').forEach(el => {
    if (el.matches('.chip')) el.setAttribute('aria-checked', el.dataset.pattern === pattern ? 'true' : 'false');
  });
  persistToStorage();
}

function setPaperSize(size) {
  state.paperSize = size;
  document.documentElement.setAttribute('data-paper-size', size);
  const sel = document.getElementById('paperSizeSelect');
  if (sel) sel.value = size;
  persistToStorage();
  requestAnimationFrame(() => {
    resetMeasurers();
    reflowExistingLetters();
    updateCaretFromIndex();
  });
}

function updateSwatchSelection(theme) {
  document.querySelectorAll('.swatch[data-theme]').forEach(el => {
    el.setAttribute('aria-checked', el.dataset.theme === theme ? 'true' : 'false');
  });
}

// ============================================================================
// Font management
// ============================================================================
const fontLetterSpacingMap = new Map([
  ['Fraunces', 0.005],
  ['Playfair Display', 0.015],
  ['EB Garamond', 0.012],
  ['Merriweather', 0.015],
  ['Lora', 0.012],
  ['Cormorant Garamond', 0.015],
  ['DM Serif Display', 0.015],
  ['Libre Baskerville', 0.012],
  ['Abril Fatface', 0.015],
  ['Cinzel Decorative', 0.02],
  ['Pacifico', 0.012],
  ['Dancing Script', 0.012],
  ['Great Vibes', 0.01],
  ['Sacramento', 0.01],
  ['Caveat', 0.012],
  ['Homemade Apple', 0.005],
  ['Playball', 0.012],
  ['Lobster', 0.012],
  ['Berkshire Swash', 0.014],
  ['Kalam', 0.005],
  ['Amatic SC', 0.015],
  ['Shadows Into Light', 0.012],
  ['Indie Flower', 0.012],
  ['Inter', 0.005],
]);

function setFont(fontFamily) {
  state.font = fontFamily;
  const spacingEm = fontLetterSpacingMap.get(fontFamily) ?? 0.012;
  document.documentElement.style.setProperty('--font-serif', `'${fontFamily}', serif`);
  document.documentElement.style.setProperty('--letter-spacing', `${spacingEm}em`);
  const fontBtnLabel = document.getElementById('fontPickerLabel');
  if (fontBtnLabel) {
    fontBtnLabel.textContent = fontFamily;
    fontBtnLabel.style.fontFamily = `'${fontFamily}', serif`;
  }
  // Reset measurers to use the new font metrics
  resetMeasurers();
  // First reflow with current (possibly fallback) metrics
  reflowExistingLetters();
  // Once the requested font finishes loading, reflow again to correct any drift
  ensureFontReady(fontFamily).then(() => {
    if (state.font !== fontFamily) return;
    resetMeasurers();
    reflowExistingLetters();
    updateCaretFromIndex();
    if (state.physics && state.physics.world) buildGroundBodies();
  });
  if (state.physics && state.physics.world) buildGroundBodies();
  updateCaretFromIndex();
  persistToStorage();
  if (state.playback.isPlaying) stopPlayback();
}

// Width caches: measuring a glyph forces a layout, so each distinct glyph or
// word is measured once per font/size. Cleared whenever metrics can change.
const charWidthCache = new Map();
const wordWidthCache = new Map();

function resetMeasurers() {
  try { if (measureChar.measurer) { measureChar.measurer.remove(); measureChar.measurer = null; } } catch (_) {}
  try { if (stringMeasurer._m) { stringMeasurer._m.remove(); stringMeasurer._m = null; } } catch (_) {}
  charWidthCache.clear();
  wordWidthCache.clear();
  layoutCache = null;
}

const _fontReadyCache = new Map();
function ensureFontReady(fontFamily) {
  if (_fontReadyCache.has(fontFamily)) return _fontReadyCache.get(fontFamily);
  const p = (async () => {
    if (!document.fonts || !document.fonts.load) return;
    try {
      // Load common weights/sizes used in the text-area
      await Promise.all([
        document.fonts.load(`28px "${fontFamily}"`),
        document.fonts.load(`24px "${fontFamily}"`),
        document.fonts.load(`italic 24px "${fontFamily}"`),
      ]);
      await document.fonts.ready;
    } catch (_) {}
  })();
  _fontReadyCache.set(fontFamily, p);
  return p;
}

function setAlign(align) {
  state.align = align;
  document.documentElement.style.setProperty('--align', align);
  const sel = document.getElementById('alignSelect');
  if (sel) sel.value = align;
  reflowExistingLetters();
  updateCaretFromIndex();
  persistToStorage();
  if (state.playback.isPlaying) stopPlayback();
}

// ============================================================================
// Audio
// ============================================================================
// The AudioContext is created and resumed only from a user gesture (Tone
// creates its context lazily on first use, so nothing below runs at load).
// It is also re-resumed on every gesture, because browsers suspend it
// (iOS interruptions, long background periods).
async function ensureAudio() {
  if (!window.Tone) return false;
  if (Tone.context.state !== 'running') {
    try { await Tone.start(); } catch (_) {}
  }
  if (!state.audioReady) {
    state.master = new Tone.Limiter(-1).toDestination();
    Tone.Destination.volume.value = state.volumeDb;
    configureSynthForInstrument(state.instrument);
    buildAmbientPad();
    state.audioReady = true;
    if (state.ambient) startAmbientPad();
  }
  return Tone.context.state === 'running';
}

// Tone.PluckSynth is not a Monophonic voice, so Tone.PolySynth rejects it.
// A small round-robin pool gives it polyphony with the same interface.
class PluckPool {
  constructor(size = 8, options = {}) {
    this.output = new Tone.Gain(1);
    this.voices = Array.from({ length: size }, () => new Tone.PluckSynth(options).connect(this.output));
    this.next = 0;
  }
  connect(node) { this.output.connect(node); return this; }
  triggerAttackRelease(note, _duration, time) {
    const voice = this.voices[this.next];
    this.next = (this.next + 1) % this.voices.length;
    voice.triggerAttack(note, time);
    return this;
  }
  releaseAll() { return this; }
  dispose() { this.voices.forEach(v => v.dispose()); this.output.dispose(); }
}

// Build an instrument for the given preset in the current Tone context (also
// used inside Tone.Offline for audio export, so live and exported sound match).
function makeInstrument(preset) {
  const poly = (Voice, options) => new Tone.PolySynth({ voice: Voice, maxPolyphony: CONFIG.AUDIO.MAX_POLYPHONY, options });
  switch (preset) {
    case 'triangle_ambient':
      return poly(Tone.Synth, { oscillator: { type: 'triangle' }, envelope: { attack: 0.02, decay: 0.32, sustain: 0.16, release: 1.4 } });
    case 'chime_fm':
      return poly(Tone.FMSynth, { modulationIndex: 9, harmonicity: 2.2, envelope: { attack: 0.005, decay: 0.28, sustain: 0.02, release: 1.4 } });
    case 'pluck':
      return new PluckPool(8, { attackNoise: 1, dampening: 3800, resonance: 0.88 });
    case 'saw_pad':
      return poly(Tone.Synth, { oscillator: { type: 'sawtooth' }, envelope: { attack: 0.04, decay: 0.4, sustain: 0.22, release: 1.6 }, volume: -8 });
    case 'epiano':
      return poly(Tone.AMSynth, { harmonicity: 1, oscillator: { type: 'sine' }, envelope: { attack: 0.005, decay: 0.2, sustain: 0.18, release: 1.2 } });
    case 'bell':
      return poly(Tone.MetalSynth, { frequency: 200, envelope: { attack: 0.001, decay: 1.3, release: 1.6 }, harmonicity: 5.1, modulationIndex: 24, resonance: 380, octaves: 1.4 });
    case 'music_box':
      return poly(Tone.FMSynth, { modulationIndex: 4.5, harmonicity: 3.1, envelope: { attack: 0.003, decay: 0.7, sustain: 0, release: 1.2 }, modulation: { type: 'sine' }, modulationEnvelope: { attack: 0.005, decay: 0.45, sustain: 0, release: 0.5 } });
    case 'felt_piano':
      return poly(Tone.Synth, { oscillator: { type: 'triangle' }, envelope: { attack: 0.012, decay: 0.6, sustain: 0.1, release: 1.1 } });
    case 'sine_soft':
    default:
      return poly(Tone.Synth, { oscillator: { type: 'sine' }, envelope: { attack: 0.005, decay: 0.22, sustain: 0.1, release: 0.8 } });
  }
}

// Effects chain: instrument -> delay -> reverb -> limiter -> destination.
function makeChain(preset, reverbWet, destination) {
  const reverb = new Tone.Reverb({ decay: 2.4, wet: reverbWet }).connect(destination);
  const delay = new Tone.FeedbackDelay({ delayTime: 0.2, feedback: 0.22, wet: CONFIG.AUDIO.DELAY_WET }).connect(reverb);
  const synth = makeInstrument(preset).connect(delay);
  return { synth, reverb, delay };
}

function configureSynthForInstrument(preset) {
  state.instrument = preset;
  if (!state.audioReady && !state.master) return;
  const old = { synth: state.synth, ...state.effects };
  const { synth, reverb, delay } = makeChain(preset, state.reverbPct / 100, state.master);
  state.synth = synth;
  state.effects = { reverb, delay };
  // Let ringing notes of the old instrument fade before disposing it.
  setTimeout(() => {
    try { old.synth?.dispose?.(); } catch (_) {}
    try { old.reverb?.dispose?.(); } catch (_) {}
    try { old.delay?.dispose?.(); } catch (_) {}
  }, 2500);
}

function buildAmbientPad() {
  const padReverb = new Tone.Reverb({ decay: 6, wet: 0.5 }).connect(state.master);
  state.pad = new Tone.PolySynth({
    voice: Tone.AMSynth,
    maxPolyphony: 8,
    options: { harmonicity: 2, oscillator: { type: 'sine' }, envelope: { attack: 2.2, decay: 0.8, sustain: 0.9, release: 4 } },
    volume: -24,
  }).connect(padReverb);
}

// The pad runs on its own timer, not on the Transport, so that starting and
// stopping playback does not cut it off.
function startAmbientPad() {
  if (!state.audioReady || !state.pad || state.padTimer) return;
  const strike = () => {
    if (document.hidden) return;
    const pool = palettes[state.palette] || palettes.majorC;
    try { state.pad.triggerAttackRelease([pool[0], pool[Math.min(2, pool.length - 1)]], 8, Tone.now() + 0.05); } catch (_) {}
  };
  strike();
  state.padTimer = setInterval(strike, 12000);
}

function stopAmbientPad() {
  if (state.padTimer) { clearInterval(state.padTimer); state.padTimer = null; }
  try { state.pad?.releaseAll?.(); } catch (_) {}
}

function setReverbAmount(pct) {
  state.reverbPct = pct;
  try { if (state.effects.reverb) state.effects.reverb.wet.value = pct / 100; } catch (_) {}
}

function setMasterVolumeDb(db) {
  state.volumeDb = db;
  if (state.audioReady) { try { Tone.Destination.volume.value = db; } catch (_) {} }
  const label = document.getElementById('volumeValue');
  if (label) label.textContent = `${db} dB`;
}

function playNote(note, velocity = 0.8, char = '') {
  try {
    if (!note || !state.synth) return;
    const time = Tone.now();
    state.synth.triggerAttackRelease(note, 0.26, time, velocity);
    logNote({ source: 'key', note, char, time });
  } catch (_) {}
}

// ============================================================================
// Letter rendering
// ============================================================================
// Visible letter spans, in text order. Letters that are fading out after a
// delete carry .is-leaving and must not be counted.
function letterEls(container = document.getElementById('textArea')) {
  return container ? Array.from(container.querySelectorAll('.typed-letter:not(.is-leaving)')) : [];
}

function makeLetterSpan(char) {
  const span = document.createElement('span');
  span.className = 'typed-letter';
  span.textContent = char;
  return span;
}

// Place a newly inserted span: either let it fall onto the paper or put it
// straight in place (no animation for bulk inserts and reduced motion).
function dropLetterSpan(span, x, y, animate, containerWidth) {
  if (state.physics.enabled) {
    span.style.left = `${x}px`;
    span.style.top = `-64px`;
    addLetterBody(span, x, -64, y);
    return;
  }
  if (!animate || prefersReducedMotion()) {
    span.style.left = `${x}px`;
    span.style.top = `${y}px`;
    return;
  }
  const rand = (min, max) => Math.random() * (max - min) + min;
  const startY = -rand(60, 140);
  const startX = Math.max(0, Math.min(containerWidth - 16, x + rand(-120, 120)));
  gsap.fromTo(span,
    { left: startX, top: startY, rotation: rand(-8, 8) },
    { left: x, top: y, rotation: 0, duration: 0.72, ease: 'power3.out' }
  );
}

// ============================================================================
// Caret + layout
// ============================================================================
function updateCursorPosition(container) {
  if (!container) return;
  const x = nextCaretPosition.x || 0;
  const y = nextCaretPosition.y || 0;
  let caret = container.querySelector('.text-caret');
  if (!caret) {
    caret = document.createElement('span');
    caret.className = 'text-caret';
    caret.setAttribute('aria-hidden', 'true');
    container.appendChild(caret);
  }
  caret.style.left = `${x}px`;
  caret.style.top = `${y}px`;
  // Keep the hidden input at the caret so IME candidate windows open there.
  const input = document.getElementById('letterInput');
  if (input) {
    input.style.left = `${container.offsetLeft + x}px`;
    input.style.top = `${container.offsetTop + y}px`;
  }
}

// Current caret position in text-area coordinates.
const nextCaretPosition = { x: 0, y: 0 };

function measureChar(container, ch, style) {
  const key = ch === '\n' ? '' : (ch || 'M');
  let base = charWidthCache.get(key);
  if (base === undefined) {
    if (!measureChar.measurer || !measureChar.measurer.isConnected) {
      const m = document.createElement('span');
      m.style.cssText = 'visibility:hidden;position:absolute;left:-9999px;top:-9999px;white-space:pre;';
      container.appendChild(m);
      measureChar.measurer = m;
    }
    const m = measureChar.measurer;
    m.textContent = key;
    base = m.getBoundingClientRect().width;
    charWidthCache.set(key, base);
  }
  const letterSpacingPx = parseFloat(style.letterSpacing);
  const letterSpacing = Number.isFinite(letterSpacingPx) ? letterSpacingPx : 0;
  return base + (ch === ' ' ? 0 : letterSpacing);
}

// Hidden span for measuring whole words (accounts for kerning).
function stringMeasurer(container) {
  if (!stringMeasurer._m || !stringMeasurer._m.isConnected) {
    const m = document.createElement('span');
    m.style.cssText = 'visibility:hidden;position:absolute;left:-9999px;top:-9999px;white-space:pre;';
    container.appendChild(m);
    stringMeasurer._m = m;
  }
  return stringMeasurer._m;
}

// Layout is recomputed only when the text, alignment, width or font size
// changed since the last call (several callers ask per keystroke).
let textVersion = 0;
let layoutCache = null;
function layoutEventsAligned(container, events, align = state.align) {
  if (events !== state.events) return computeLayout(container, events, align);
  const width = container.getBoundingClientRect().width;
  const fontSize = getComputedStyle(container).fontSize;
  const key = `${textVersion}|${events.length}|${align}|${width}|${fontSize}|${state.font}`;
  if (layoutCache && layoutCache.key === key && charWidthCache.size) return layoutCache.result;
  const result = computeLayout(container, events, align);
  layoutCache = { key, result };
  return result;
}

function computeLayout(container, events, align = state.align) {
  const style = getComputedStyle(container);
  const fontSize = parseFloat(style.fontSize) || 24;
  const lineHeight = fontSize * 1.5;
  const rect = container.getBoundingClientRect();
  const maxWidth = rect.width;
  const positions = [];

  const measureString = (s) => {
    let w = wordWidthCache.get(s);
    if (w === undefined) {
      const m = stringMeasurer(container);
      m.textContent = s;
      w = m.getBoundingClientRect().width;
      if (wordWidthCache.size > 5000) wordWidthCache.clear();
      wordWidthCache.set(s, w);
    }
    return w;
  };

  // Build tokens with whole-word width measurement (so wrapping reflects
  // actual rendered width including kerning). Also measure cumulative widths
  // for each character within the word so we can position glyphs accurately.
  const tokens = [];
  let curWord = null;
  for (const ev of events) {
    if (ev.char === '\n') {
      if (curWord) { finalizeWord(curWord); tokens.push(curWord); curWord = null; }
      tokens.push({ type: 'break' });
      continue;
    }
    if (ev.char === ' ') {
      if (curWord) { finalizeWord(curWord); tokens.push(curWord); curWord = null; }
      const w = measureChar(container, ' ', style);
      tokens.push({ type: 'space', glyphs: [{ char: ' ', width: w }], width: w });
      continue;
    }
    if (!curWord) curWord = { type: 'word', glyphs: [], width: 0, raw: '', sumIndividual: 0 };
    const wIndividual = measureChar(container, ev.char, style);
    curWord.glyphs.push({ char: ev.char, width: wIndividual });
    curWord.sumIndividual += wIndividual;
    curWord.raw += ev.char;
  }
  if (curWord) { finalizeWord(curWord); tokens.push(curWord); }

  function finalizeWord(w) {
    const s = w.raw;
    if (s.length === 1) {
      // Single-char word: use individual measurement as authoritative
      w.width = w.glyphs[0].width;
      return;
    }
    // Measure whole string to get true (kerned) width
    const total = measureString(s);
    w.width = total;
    // Scale each glyph's individual width by the ratio so positions sum to total
    if (w.sumIndividual > 0 && total > 0) {
      const scale = total / w.sumIndividual;
      for (const g of w.glyphs) g.width *= scale;
    }
  }

  const lines = [];
  let line = { glyphs: [], total: 0 };
  const flushLine = () => { lines.push(line); line = { glyphs: [], total: 0 }; };
  const pushGlyphs = (glyphs) => {
    for (const g of glyphs) { line.glyphs.push(g); line.total += g.width; }
  };

  for (const tk of tokens) {
    if (tk.type === 'break') { flushLine(); continue; }
    if (tk.type === 'space') {
      // Drop a trailing space at line wrap to avoid leading whitespace next line
      if (line.glyphs.length === 0) {
        // Drop a leading space at start of empty line — it would just look odd
        continue;
      }
      if (line.total + tk.width > maxWidth) {
        flushLine();
        continue;
      }
      pushGlyphs(tk.glyphs);
      continue;
    }
    // word
    if (line.total + tk.width <= maxWidth) {
      pushGlyphs(tk.glyphs);
      continue;
    }
    // word doesn't fit on current line
    if (tk.width <= maxWidth) {
      // Move whole word to next line
      flushLine();
      pushGlyphs(tk.glyphs);
    } else {
      // Word longer than a line — break per glyph as fallback
      for (const g of tk.glyphs) {
        if (line.total + g.width > maxWidth && line.glyphs.length > 0) flushLine();
        line.glyphs.push(g);
        line.total += g.width;
      }
    }
  }
  flushLine();

  // Map every glyph back to an event index for caret positioning.
  // We re-walk events in order and align them with line.glyphs, accounting for
  // dropped spaces (at start/end of wrap).
  // Build a glyph-index -> event-index lookup later if needed (not required for
  // positions array since indices already match non-newline events that are
  // present in the layout — including any dropped spaces would shift indices,
  // so we must keep the same count semantics as before).

  // Walk lines and emit positions in the same order as non-newline events.
  // To ensure indices match, we map line glyphs to original event indices in
  // a single pass.
  let y = 0;
  const lineMetrics = [];
  for (let li = 0; li < lines.length; li++) {
    const { glyphs, total } = lines[li];
    if (glyphs.length === 0) { lineMetrics.push({ y, startX: 0, extraGap: 0 }); y += lineHeight; continue; }
    let startX = 0, extraGap = 0;
    const isLast = li === lines.length - 1;
    if (align === 'center') startX = Math.max(0, (maxWidth - total) / 2);
    else if (align === 'right') startX = Math.max(0, maxWidth - total);
    else if (align === 'justify' && !isLast && glyphs.length > 1) extraGap = Math.max(0, (maxWidth - total) / (glyphs.length - 1));
    lineMetrics.push({ y, startX, extraGap });
    y += lineHeight;
  }

  // Build an iterator over the laid-out glyphs that includes their position.
  // We then walk events and match in order: each non-newline event matches the
  // next available glyph. If an event was a dropped leading/trailing space,
  // give it a "ghost" position equal to the current caret of that line so
  // hidden spaces still have a layout location for cursor purposes.
  const layoutGlyphs = [];
  for (let li = 0; li < lines.length; li++) {
    const { glyphs } = lines[li];
    const m = lineMetrics[li];
    let cx = m.startX;
    for (let gi = 0; gi < glyphs.length; gi++) {
      layoutGlyphs.push({ char: glyphs[gi].char, width: glyphs[gi].width, x: cx, y: m.y, line: li });
      cx += glyphs[gi].width + (gi < glyphs.length - 1 ? m.extraGap : 0);
    }
    // record line end
    layoutGlyphs.push({ endOfLine: true, x: cx, y: m.y, line: li });
  }

  // Walk events and assign each non-newline event a position by consuming
  // matching glyphs in order. Spaces that were dropped at line boundaries are
  // assigned the position immediately following the previous glyph (or the
  // start of the line if at line beginning).
  let gi = 0;
  let lastX = 0, lastY = 0, lastWidth = 0;
  let currentLine = 0;
  const eventPositions = []; // per non-newline event in order
  const lineForEvent = [];
  for (const ev of events) {
    if (ev.char === '\n') { currentLine++; continue; }
    // Skip endOfLine markers until we find a glyph or reach a marker on a later line
    while (gi < layoutGlyphs.length && layoutGlyphs[gi].endOfLine) {
      lastX = layoutGlyphs[gi].x;
      lastY = layoutGlyphs[gi].y;
      currentLine = layoutGlyphs[gi].line + 1;
      gi++;
    }
    // If next layoutGlyph matches char (best effort), consume it
    if (gi < layoutGlyphs.length && layoutGlyphs[gi].char === ev.char) {
      const g = layoutGlyphs[gi++];
      eventPositions.push({ x: g.x, y: g.y });
      lineForEvent.push(g.line);
      lastX = g.x + g.width; lastY = g.y; lastWidth = g.width;
    } else if (ev.char === ' ') {
      // Dropped space — give it a ghost position at current caret
      eventPositions.push({ x: lastX, y: lastY });
      lineForEvent.push(currentLine);
    } else if (gi < layoutGlyphs.length) {
      // Some misalignment — best effort: take next glyph
      const g = layoutGlyphs[gi++];
      eventPositions.push({ x: g.x, y: g.y });
      lineForEvent.push(g.line);
      lastX = g.x + g.width; lastY = g.y; lastWidth = g.width;
    }
  }

  // Mirror the positions array (same ordering as before — one entry per
  // non-newline event in `events`)
  for (const p of eventPositions) positions.push(p);

  // End-of-content position (where caret sits when no character is selected
  // beyond content): after the last laid-out glyph
  let caretEnd = { x: 0, y: 0 };
  for (let i = layoutGlyphs.length - 1; i >= 0; i--) {
    const g = layoutGlyphs[i];
    if (g.endOfLine) { caretEnd = { x: g.x, y: g.y }; break; }
  }

  return { positions, lineHeight, lines: lineMetrics, caretEnd, layoutGlyphs };
}

function updateContainerHeight(container, positions) {
  if (!container || positions.length === 0) return;
  const maxY = Math.max(...positions.map(p => p.y));
  const style = getComputedStyle(container);
  const fontSize = parseFloat(style.fontSize) || 24;
  const lineHeight = fontSize * 1.5;
  const requiredHeight = maxY + lineHeight + 40;
  const minHeight = parseFloat(getComputedStyle(container).minHeight) || 640;
  const finalHeight = Math.max(requiredHeight, minHeight);
  if (container.style.height !== `${finalHeight}px`) {
    container.style.height = `${finalHeight}px`;
  }
}

// Scroll the paper so that the caret line is visible.
function scrollCaretIntoView() {
  const container = document.getElementById('textArea');
  const paper = container?.closest('.letter-sheet__paper');
  if (!paper || paper.scrollHeight <= paper.clientHeight) return;
  const lineHeight = (parseFloat(getComputedStyle(container).fontSize) || 24) * 1.5;
  const top = container.offsetTop + nextCaretPosition.y;
  if (top < paper.scrollTop + 8) paper.scrollTop = Math.max(0, top - lineHeight);
  else if (top + lineHeight > paper.scrollTop + paper.clientHeight - 8) paper.scrollTop = top + 2 * lineHeight - paper.clientHeight;
}

function updateEmptyFlag() {
  const ta = document.getElementById('textArea');
  if (!ta) return;
  ta.dataset.empty = state.events.length === 0 ? 'true' : 'false';
}

function countNonNewlineBefore(eventIdx) {
  let n = 0;
  for (let i = 0; i < eventIdx && i < state.events.length; i++) {
    if (state.events[i].char !== '\n') n++;
  }
  return n;
}

function moveCaret(delta) {
  state.caretIndex = Math.max(0, Math.min(state.events.length, state.caretIndex + delta));
  updateCaretFromIndex();
}

function moveCaretToLineEdge(direction) {
  const container = document.getElementById('textArea');
  if (!container) return;
  if (state.events.length === 0) return;
  const layout = layoutEventsAligned(container, state.events, state.align);
  // Find line index of current caret position
  const targetLineIdx = caretLineIndex(layout);
  // Move to first/last event of that line
  let firstEventIdx = -1, lastEventIdx = -1;
  let visualIdx = 0;
  for (let i = 0; i < state.events.length; i++) {
    const ev = state.events[i];
    if (ev.char === '\n') continue;
    const pos = layout.positions[visualIdx];
    if (pos && Math.abs(pos.y - layout.lines[targetLineIdx].y) < 0.5) {
      if (firstEventIdx === -1) firstEventIdx = i;
      lastEventIdx = i;
    }
    visualIdx++;
  }
  if (direction < 0 && firstEventIdx !== -1) state.caretIndex = firstEventIdx;
  else if (direction > 0 && lastEventIdx !== -1) state.caretIndex = lastEventIdx + 1;
  updateCaretFromIndex();
}

function caretLineIndex(layout) {
  // Determine which line the caret is currently on, based on caretIndex
  if (!layout || !layout.lines || !layout.lines.length) return 0;
  // Use position of event before caret, or caret position
  if (state.caretIndex === 0) return 0;
  // Walk events to find the y of the previous non-newline event
  let visualIdx = countNonNewlineBefore(state.caretIndex) - 1;
  if (visualIdx < 0) {
    // caret is at start; find first non-newline after start
    return 0;
  }
  const pos = layout.positions[visualIdx];
  if (!pos) return 0;
  // Find line with matching y
  for (let i = 0; i < layout.lines.length; i++) {
    if (Math.abs(layout.lines[i].y - pos.y) < 0.5) return i;
  }
  return layout.lines.length - 1;
}

function moveCaretLine(direction) {
  const container = document.getElementById('textArea');
  if (!container || state.events.length === 0) return;
  const layout = layoutEventsAligned(container, state.events, state.align);
  const cur = caretLineIndex(layout);
  const target = cur + direction;
  if (target < 0 || target >= layout.lines.length) return;
  const lineY = layout.lines[target].y;
  const curX = nextCaretPosition.x || 0;
  // Find event whose position is on target line and x is closest to curX
  let bestEventIdx = state.events.length;
  let bestDist = Infinity;
  let visualIdx = 0;
  for (let i = 0; i < state.events.length; i++) {
    const ev = state.events[i];
    if (ev.char === '\n') continue;
    const pos = layout.positions[visualIdx];
    if (pos && Math.abs(pos.y - lineY) < 0.5) {
      const d = Math.abs(pos.x - curX);
      if (d < bestDist) { bestDist = d; bestEventIdx = i; }
      // Also consider after this glyph
      const afterX = pos.x + (visualIdx + 1 < layout.positions.length && Math.abs(layout.positions[visualIdx + 1].y - lineY) < 0.5 ? layout.positions[visualIdx + 1].x - pos.x : 16);
      const d2 = Math.abs(afterX - curX);
      if (d2 < bestDist) { bestDist = d2; bestEventIdx = i + 1; }
    }
    visualIdx++;
  }
  state.caretIndex = bestEventIdx;
  updateCaretFromIndex();
}

function updateCaretFromIndex() {
  const container = document.getElementById('textArea');
  if (!container) return;
  if (state.events.length === 0) {
    nextCaretPosition.x = alignedCaretX(container, 0);
    nextCaretPosition.y = 0;
    updateCursorPosition(container);
    return;
  }
  const layout = layoutEventsAligned(container, state.events, state.align);

  // Helper: compute the caret X for an empty (or to-be-empty) line at given lineY.
  const emptyLineCaretX = () => alignedCaretX(container, 0);

  // Caret at start
  if (state.caretIndex === 0) {
    if (layout.lines && layout.lines[0]) {
      // For empty first line, respect alignment
      const first = layout.lines[0];
      const lineHasContent = layout.positions.some(p => Math.abs(p.y - first.y) < 0.5);
      nextCaretPosition.x = lineHasContent ? first.startX : emptyLineCaretX();
      nextCaretPosition.y = first.y;
    } else {
      nextCaretPosition.x = 0; nextCaretPosition.y = 0;
    }
    updateCursorPosition(container);
    return;
  }

  // Caret at end
  if (state.caretIndex >= state.events.length) {
    // If the document ends with a '\n', caret is on a new (empty) line — apply alignment
    const last = state.events[state.events.length - 1];
    if (last && last.char === '\n') {
      // Compute y for the line after the last newline
      const style = getComputedStyle(container);
      const fontSize = parseFloat(style.fontSize) || 24;
      const lineHeight = fontSize * 1.5;
      const lastLineY = (layout.lines.length > 0)
        ? layout.lines[layout.lines.length - 1].y + lineHeight
        : 0;
      // If the last line in the layout is empty, use its y; otherwise add a line
      // (layoutEventsAligned creates a line slot for trailing newline)
      const trailingEmptyLine = layout.lines[layout.lines.length - 1];
      let lineY = lastLineY;
      if (trailingEmptyLine) {
        // Check if any glyph sits on the last layout line; if not, that's our line
        const hasContent = layout.positions.some(p => Math.abs(p.y - trailingEmptyLine.y) < 0.5);
        if (!hasContent) lineY = trailingEmptyLine.y;
      }
      nextCaretPosition.x = emptyLineCaretX();
      nextCaretPosition.y = lineY;
    } else {
      nextCaretPosition.x = layout.caretEnd.x;
      nextCaretPosition.y = layout.caretEnd.y;
    }
    updateCursorPosition(container);
    return;
  }

  // Caret in the middle
  const ev = state.events[state.caretIndex];
  const visualIdx = countNonNewlineBefore(state.caretIndex);
  if (ev.char === '\n') {
    const prevVisual = visualIdx - 1;
    if (prevVisual >= 0) {
      const p = layout.positions[prevVisual];
      const style = getComputedStyle(container);
      const charW = measureChar(container, state.events[state.caretIndex - 1].char, style);
      nextCaretPosition.x = p.x + charW;
      nextCaretPosition.y = p.y;
    } else {
      nextCaretPosition.x = emptyLineCaretX();
      nextCaretPosition.y = 0;
    }
  } else {
    const p = layout.positions[visualIdx];
    if (p) { nextCaretPosition.x = p.x; nextCaretPosition.y = p.y; }
  }
  updateCursorPosition(container);
}

// Caret X for an empty line, given the current alignment.
function alignedCaretX(container, contentWidth = 0) {
  const rect = container.getBoundingClientRect();
  const maxWidth = rect.width;
  if (state.align === 'center') return Math.max(0, (maxWidth - contentWidth) / 2);
  if (state.align === 'right') return Math.max(0, maxWidth - contentWidth);
  return 0;
}

function placeCaretFromClick(clientX, clientY) {
  const container = document.getElementById('textArea');
  if (!container) return;
  const rect = container.getBoundingClientRect();
  const x = clientX - rect.left;
  const y = clientY - rect.top;
  if (state.events.length === 0) { state.caretIndex = 0; updateCaretFromIndex(); return; }
  const layout = layoutEventsAligned(container, state.events, state.align);
  // Find nearest event index
  let bestEventIdx = state.events.length;
  let bestDist = Infinity;
  // Consider before/after each non-newline event
  let visualIdx = 0;
  // First, find which line is closest
  let bestLineY = layout.lines && layout.lines[0] ? layout.lines[0].y : 0;
  let bestLineDist = Infinity;
  for (const lm of layout.lines || []) {
    const d = Math.abs(lm.y + (layout.lineHeight / 2) - y);
    if (d < bestLineDist) { bestLineDist = d; bestLineY = lm.y; }
  }
  // Now find the event index on that line whose x boundary is closest to clicked x
  for (let i = 0; i < state.events.length; i++) {
    const ev = state.events[i];
    if (ev.char === '\n') continue;
    const pos = layout.positions[visualIdx];
    if (pos && Math.abs(pos.y - bestLineY) < 0.5) {
      // Distance to position before this glyph
      const dBefore = Math.abs(pos.x - x);
      if (dBefore < bestDist) { bestDist = dBefore; bestEventIdx = i; }
      // Distance to position after this glyph
      const style = getComputedStyle(container);
      const w = measureChar(container, ev.char, style);
      const dAfter = Math.abs(pos.x + w - x);
      if (dAfter < bestDist) { bestDist = dAfter; bestEventIdx = i + 1; }
    }
    visualIdx++;
  }
  state.caretIndex = bestEventIdx;
  updateCaretFromIndex();
}

function updateCharCount() {
  const el = document.getElementById('charCount');
  if (!el) return;
  // "letters" = sung characters (whitespace excluded)
  let sung = 0;
  for (const e of state.events) if (e.note) sung++;
  el.textContent = String(sung);
  const pieceLabel = document.getElementById('pieceLabel');
  if (pieceLabel) {
    const text = getText().trim();
    const firstWord = text.split(/\s+/)[0] || '';
    const short = Array.from(firstWord).slice(0, 18).join('');
    if (Array.from(short).length >= 2) {
      const more = short.length < text.length;
      pieceLabel.textContent = `“${short}${more ? '…' : ''}”`;
    } else {
      pieceLabel.textContent = 'Untitled no. 1';
    }
  }
}

function scheduleInactivityPlayback() {
  if (state.scheduledTimeout) clearTimeout(state.scheduledTimeout);
  state.scheduledTimeout = setTimeout(() => {
    state.scheduledTimeout = null;
    if (document.hidden || state.playback.isPlaying || state.presetJob || state.composing) return;
    if (state.events.some(e => e.note)) playSequence().catch(() => {});
  }, state.inactivityMs);
}

function cancelInactivityPlayback() {
  if (state.scheduledTimeout) { clearTimeout(state.scheduledTimeout); state.scheduledTimeout = null; }
}

function getText() { return state.events.map(e => e.char).join(''); }

// ============================================================================
// Editing model
// ============================================================================
function pushUndo() {
  state.undoStack.push({ text: getText(), gaps: encodeGaps(), caret: state.caretIndex });
  if (state.undoStack.length > CONFIG.UNDO_LIMIT) state.undoStack.shift();
}

function undo() {
  finishPresetTyping();
  const snap = state.undoStack.pop();
  if (!snap) return false;
  setLetterText(snap.text, { caret: snap.caret, gaps: snap.gaps });
  persistToStorage();
  return true;
}

// Every edit that changes the text calls this afterwards.
function afterEdit() {
  persistToStorage();
  updateCharCount();
  updateEmptyFlag();
  updateCaretFromIndex();
  scrollCaretIntoView();
  if (state.events.length === 0) showWelcomeText();
  else if (state.welcomeShown) clearWelcomeText();
}

// Insert text at the caret. One call is one undo step.
//   opts.programmatic: inserted by a preset (no undo step, no preset flush)
//   opts.typed: a single keystroke; its gap since the previous keystroke is recorded
function insertText(text, opts = {}) {
  if (!opts.programmatic) finishPresetTyping();
  const chars = splitGraphemes(text);
  if (!chars.length) return;
  const container = document.getElementById('textArea');
  if (!container) return;
  if (!opts.programmatic) pushUndo();
  if (state.playback.isPlaying) stopPlayback();
  if (state.welcomeShown) clearWelcomeText();

  const idx = Math.max(0, Math.min(state.events.length, state.caretIndex));
  const insertVisualIdx = countNonNewlineBefore(idx);
  const newEvents = chars.map(ch => ({ char: ch, note: noteForChar(ch), gap: 0, x: 0, y: 0 }));
  const tNow = clockNow();
  if (opts.typed && newEvents.length === 1 && state.lastTypedAt != null) newEvents[0].gap = quantizeGap(tNow - state.lastTypedAt);
  state.lastTypedAt = opts.typed ? tNow : null;
  state.events.splice(idx, 0, ...newEvents);
  textVersion++;
  state.caretIndex = idx + newEvents.length;

  // DOM: new spans go before the letter that used to sit at the caret.
  const refEl = letterEls(container)[insertVisualIdx] || null;
  const frag = document.createDocumentFragment();
  const created = new Set();
  for (const e of newEvents) {
    if (e.char === '\n') continue;
    const span = makeLetterSpan(e.char);
    created.add(span);
    frag.appendChild(span);
  }
  if (refEl) container.insertBefore(frag, refEl); else container.appendChild(frag);

  const now = Date.now();
  const delta = now - (state.lastKeyTs || 0);
  state.lastKeyTs = now;
  const single = newEvents.length === 1;
  const animate = newEvents.length <= CONFIG.ANIMATE_MAX_CHARS;

  // Sound: a typed character sings its note; a paste sings only its first note.
  const firstNote = newEvents.find(e => e.note);
  if (firstNote) {
    const vel = Math.max(0.45, Math.min(1.0, 0.55 + Math.min(800, delta) / 900));
    ensureAudio().then(() => playNote(firstNote.note, vel, firstNote.char)).catch(() => {});
  }

  const layout = layoutEventsAligned(container, state.events, state.align);
  const positions = layout.positions;
  updateContainerHeight(container, positions);
  const width = container.clientWidth;
  const letters = letterEls(container);
  const fast = delta < 150;
  let li = 0;
  for (const e of state.events) {
    if (e.char === '\n') continue;
    const el = letters[li];
    const pos = positions[li];
    li++;
    if (!el || !pos) continue;
    const moved = Math.abs(pos.x - e.x) > 0.5 || Math.abs(pos.y - e.y) > 0.5;
    e.x = pos.x; e.y = pos.y;
    if (created.has(el)) {
      dropLetterSpan(el, pos.x, pos.y, animate, width);
      if (single && e.note && !prefersReducedMotion()) {
        el.classList.add('is-lit');
        setTimeout(() => el.classList.remove('is-lit'), 480);
        emitSparkle(container, pos.x, pos.y);
        emitAmbientNote();
      }
    } else if (moved) {
      if (state.physics.enabled) { el.style.left = `${pos.x}px`; el.style.top = `${pos.y}px`; continue; }
      if (!animate || prefersReducedMotion()) {
        gsap.killTweensOf(el, 'left,top');
        el.style.left = `${pos.x}px`; el.style.top = `${pos.y}px`;
      } else {
        gsap.to(el, { left: pos.x, top: pos.y, duration: fast ? 0.14 : 0.32, ease: fast ? 'power2.out' : 'power3.out', overwrite: 'auto' });
      }
    }
  }
  afterEdit();
  scheduleInactivityPlayback();
}

function fadeOutLetter(el) {
  if (!el) return;
  removeLetterBodyByElement(el);
  el.classList.add('is-leaving');
  if (prefersReducedMotion()) { el.remove(); return; }
  gsap.to(el, { opacity: 0, y: '-=20', duration: 0.2, ease: 'power1.in', onComplete: () => el.remove() });
}

// Remove the event at index idx (and its span).
function removeEventAt(idx) {
  const ev = state.events[idx];
  if (!ev) return;
  if (ev.char !== '\n') fadeOutLetter(letterEls()[countNonNewlineBefore(idx)]);
  state.events.splice(idx, 1);
  textVersion++;
}

function deleteLast() {
  finishPresetTyping();
  if (!state.events.length || state.caretIndex === 0) return;
  pushUndo();
  if (state.playback.isPlaying) stopPlayback();
  const idx = state.caretIndex - 1;
  removeEventAt(idx);
  state.caretIndex = idx;
  reflowExistingLetters();
  afterEdit();
  scheduleInactivityPlayback();
}

function deleteForward() {
  finishPresetTyping();
  if (!state.events.length || state.caretIndex >= state.events.length) return;
  pushUndo();
  if (state.playback.isPlaying) stopPlayback();
  removeEventAt(state.caretIndex);
  reflowExistingLetters();
  afterEdit();
  scheduleInactivityPlayback();
}

// Replace the whole letter without animation (restore, share links, import,
// undo). Builds all spans in one fragment and lays them out once.
function setLetterText(text, { caret, gaps } = {}) {
  const container = document.getElementById('textArea');
  if (!container) return;
  if (state.playback.isPlaying) stopPlayback();
  clearLetterBodies();
  container.querySelectorAll('.typed-letter, .note-sparkle').forEach(el => { gsap.killTweensOf(el); el.remove(); });
  const chars = splitGraphemes(text);
  const g = decodeGaps(gaps, chars.length);
  state.events = chars.map((ch, i) => ({ char: ch, note: noteForChar(ch), gap: g ? g[i] : 0, x: 0, y: 0 }));
  state.lastTypedAt = null;
  textVersion++;
  state.caretIndex = caret == null ? state.events.length : Math.max(0, Math.min(state.events.length, caret));
  const frag = document.createDocumentFragment();
  for (const e of state.events) if (e.char !== '\n') frag.appendChild(makeLetterSpan(e.char));
  container.appendChild(frag);
  const { positions } = layoutEventsAligned(container, state.events, state.align);
  container.style.height = '';
  updateContainerHeight(container, positions);
  const letters = letterEls(container);
  let li = 0;
  for (const e of state.events) {
    if (e.char === '\n') continue;
    const el = letters[li], pos = positions[li];
    li++;
    if (!el || !pos) continue;
    e.x = pos.x; e.y = pos.y;
    el.style.left = `${pos.x}px`;
    el.style.top = `${pos.y}px`;
  }
  if (state.physics.enabled) setPhysicsEnabled(true);
  afterEdit();
}

// ============================================================================
// Input
// ============================================================================
// All text arrives through one hidden <textarea> (#letterInput), on desktop
// and on phones. Printable characters, paste and IME commits come from its
// input/composition events; editing keys come from keydown. The textarea is
// emptied after every commit, so it never holds more than the pending text.
function bindLetterInput(input) {
  const commit = (typed = false) => {
    const value = input.value;
    input.value = '';
    if (value) insertText(value, { typed: typed && splitGraphemes(value).length === 1 });
  };

  input.addEventListener('compositionstart', () => {
    state.composing = true;
    cancelInactivityPlayback();
  });
  // Half-composed text (pinyin, kana) stays in the textarea until the IME commits.
  input.addEventListener('compositionend', () => {
    state.composing = false;
    commit();
  });
  input.addEventListener('input', (e) => {
    if (state.composing || e.isComposing) return;
    // A keystroke (not a paste, drop or autocorrect) records its timing.
    commit(e.inputType === 'insertText');
  });
  // Soft keyboards that do not send a usable keydown for Backspace.
  input.addEventListener('beforeinput', (e) => {
    if (state.composing || e.isComposing || input.value) return;
    if (e.inputType === 'deleteContentBackward') { e.preventDefault(); deleteLast(); }
    else if (e.inputType === 'deleteContentForward') { e.preventDefault(); deleteForward(); }
    else if (e.inputType === 'insertLineBreak' || e.inputType === 'insertParagraph') { e.preventDefault(); insertText('\n', { typed: true }); }
    else if (e.inputType === 'historyUndo') { e.preventDefault(); undo(); }
  });
  input.addEventListener('keydown', handleKeyDown);
}

function handleKeyDown(ev) {
  try {
    // Keys pressed while an IME is composing belong to the IME.
    if (ev.isComposing || state.composing || ev.keyCode === 229) return;

    if (ev.metaKey || ev.ctrlKey) {
      const k = (ev.key || '').toLowerCase();
      if (k === 'z' && !ev.shiftKey) { ev.preventDefault(); undo(); return; }
      if (k === 's') { ev.preventDefault(); copyShareLink(); return; }
      if (k === 'enter') { ev.preventDefault(); togglePlayback(); return; }
      return; // paste, copy, select-all, reload and the rest keep their default
    }

    const nav = {
      ArrowLeft: () => moveCaret(-1),
      ArrowRight: () => moveCaret(+1),
      ArrowUp: () => moveCaretLine(-1),
      ArrowDown: () => moveCaretLine(+1),
      Home: () => moveCaretToLineEdge(-1),
      End: () => moveCaretToLineEdge(+1),
    };
    if (nav[ev.key]) { ev.preventDefault(); finishPresetTyping(); nav[ev.key](); scrollCaretIntoView(); return; }

    if (ev.key === 'Backspace') { ev.preventDefault(); deleteLast(); return; }
    if (ev.key === 'Delete') { ev.preventDefault(); deleteForward(); return; }
    if (ev.key === 'Enter') { ev.preventDefault(); insertText('\n', { typed: true }); return; }
    // Printable keys fall through to the textarea's input event.
  } catch (e) { console.error('handleKeyDown', e); }
}

function removeLetterBodyByElement(el) {
  if (!state.physics || !state.physics.world) return;
  const { World } = Matter;
  const arr = state.physics.letterBodies;
  for (let i = arr.length - 1; i >= 0; i -= 1) {
    if (arr[i].el === el) {
      try { World.remove(state.physics.world, arr[i].body); } catch (_) {}
      arr.splice(i, 1);
      break;
    }
  }
}

function showWelcomeText() {
  const welcome = document.getElementById('welcomeOverlay');
  if (!welcome) return;
  welcome.classList.remove('is-hidden');
  welcome.removeAttribute('aria-hidden');
  state.welcomeShown = true;
}

function clearWelcomeText() {
  const welcome = document.getElementById('welcomeOverlay');
  if (welcome) { welcome.classList.add('is-hidden'); welcome.setAttribute('aria-hidden', 'true'); }
  state.welcomeShown = false;
}

function clearAll({ suppressWelcome = false, recordUndo = true } = {}) {
  cancelPresetTyping();
  if (recordUndo && state.events.length) pushUndo();
  try { stopPlayback(); } catch (_) {}
  cancelInactivityPlayback();
  state.events = [];
  textVersion++;
  state.lastTypedAt = null;
  state.caretIndex = 0;
  const container = document.getElementById('textArea');
  if (container) {
    container.querySelectorAll('.typed-letter, .note-sparkle').forEach(el => { gsap.killTweensOf(el); el.remove(); });
    container.style.height = '';
  }
  clearLetterBodies();
  const trailLayer = document.getElementById('trailLayer');
  if (trailLayer) trailLayer.innerHTML = '';
  updateCaretFromIndex();
  updateCharCount();
  updateEmptyFlag();
  if (!suppressWelcome) showWelcomeText();
  persistToStorage();
}

// ============================================================================
// Playback
// ============================================================================
// Playhead target for every sung event: the centre of its glyph, just above it.
function buildMotionPoints(noteEvents) {
  const container = document.getElementById('textArea');
  const paper = container.closest('.letter-sheet__paper');
  const paperRect = paper.getBoundingClientRect();
  const letters = letterEls(container);
  // event index -> letter span
  const spanForEvent = new Map();
  let li = 0;
  state.events.forEach((e, i) => { if (e.char !== '\n') spanForEvent.set(i, letters[li++]); });
  return noteEvents.map(n => {
    const el = spanForEvent.get(n.index);
    if (!el) return { x: 0, y: 0, el: null };
    const r = el.getBoundingClientRect();
    return {
      x: r.left - paperRect.left + paper.scrollLeft + r.width / 2,
      y: r.top - paperRect.top + paper.scrollTop - 8,
      el,
    };
  });
}

function stopPlayback() {
  playRequest++; // cancels a start that is still waiting for audio
  const pb = state.playback;
  const ball = document.getElementById('ball');
  const trailLayer = document.getElementById('trailLayer');
  if (ball) { gsap.killTweensOf(ball); gsap.set(ball, { opacity: 0 }); }
  if (trailLayer) trailLayer.innerHTML = '';
  try { pb.tl?.kill?.(); } catch (_) {}
  try { pb.part?.dispose?.(); } catch (_) {}
  if (pb.cleanupTimer) { clearTimeout(pb.cleanupTimer); pb.cleanupTimer = null; }
  pb.tl = null;
  pb.part = null;
  pb.isPlaying = false;
  if (pb._progressInterval) { clearInterval(pb._progressInterval); pb._progressInterval = null; }
  if (state.audioReady) {
    try {
      Tone.Transport.stop();
      Tone.Transport.cancel(0);
      Tone.Transport.position = 0;
    } catch (_) {}
    // Release anything still sounding so no note hangs after Stop.
    try { state.synth?.releaseAll?.(); } catch (_) {}
  }
  document.querySelectorAll('.typed-letter.is-lit, .typed-letter.is-played').forEach(el => el.classList.remove('is-lit', 'is-played'));
  const playBtn = document.getElementById('playBtn');
  if (playBtn) playBtn.style.setProperty('--play-progress', '0%');
  updateTransportUI(false);
}

function updateTransportUI(isPlaying) {
  const transport = document.querySelector('.transport');
  const label = document.getElementById('playLabel');
  const scoreInd = document.getElementById('scoreIndicator');
  const playBtn = document.getElementById('playBtn');
  if (transport) transport.classList.toggle('is-playing', isPlaying);
  if (label) label.textContent = isPlaying ? 'Stop' : 'Play';
  if (playBtn) playBtn.setAttribute('aria-label', isPlaying ? 'Stop playback' : 'Play the letter');
  if (scoreInd) scoreInd.classList.toggle('is-playing', isPlaying);
}

let playRequest = 0;
async function togglePlayback() {
  try {
    if (state.playback.isPlaying) stopPlayback();
    else await playSequence();
  } catch (e) { console.error(e); showError('Playback failed. Please try again.'); }
}

// Play the letter. Notes are scheduled on the Tone Transport (audio clock);
// letter highlights are drawn through Tone.Draw at the same times; the playhead
// is a GSAP timeline with the same segment durations, rescaled with the tempo.
async function playSequence() {
  finishPresetTyping();
  cancelInactivityPlayback();
  const schedule = buildSchedule();
  if (!schedule.notes.length) return;
  // Only the latest request may start: two overlapping starts would both
  // pass the await and the first one's notes could already be sounding.
  const token = ++playRequest;
  if (!(await ensureAudio())) { toast('Audio is blocked. Click the page and try again.'); return; }
  if (token !== playRequest) return;
  stopPlayback();
  playRequest = token;

  const pb = state.playback;
  const bpm = currentBpm();
  Tone.Transport.bpm.value = bpm;
  const notes = schedule.notes;
  const points = buildMotionPoints(notes);
  const startAt = Tone.now() + 0.1;
  pb.startAudioTime = startAt;
  pb.startBpm = bpm;
  pb.schedule = notes.map(n => ({ index: n.index, char: n.char, note: n.note, offset: ticksToSeconds(n.ticks, bpm) }));

  const lightUp = (el) => {
    if (!el) return;
    el.classList.add('is-lit', 'is-played');
    if (!prefersReducedMotion()) gsap.fromTo(el, { y: 0 }, { y: -3, duration: 0.12, yoyo: true, repeat: 1, ease: 'power2.out' });
    setTimeout(() => el.classList.remove('is-lit'), 380);
  };

  const part = new Tone.Part((time, v) => {
    // Tone can emit an event of a freshly created Part from the Transport's
    // previous tick position just before the new start; such a note is never
    // part of this playback, so it is dropped (seen about 1 run in 3).
    if (token !== playRequest || time < startAt - 0.001) return;
    state.synth?.triggerAttackRelease(v.note, CONFIG.NOTE_SEC, time, v.velocity);
    logNote({ source: 'playback', play: token, note: v.note, char: v.char, index: v.index, seq: v.seq, time, offset: time - startAt, transportState: Tone.Transport.state });
    Tone.Draw.schedule(() => lightUp(points[v.seq]?.el), time);
  }, notes.map((n, seq) => [`${n.ticks}i`, { note: n.note, char: n.char, index: n.index, velocity: n.velocity, seq }]));
  part.start(0);
  pb.part = part;
  const lastTicks = notes[notes.length - 1].ticks;
  Tone.Transport.scheduleOnce((time) => {
    Tone.Draw.schedule(() => finishPlayback(), time);
  }, `${lastTicks + CONFIG.STEP_TICKS * 2}i`);
  pb.isPlaying = true;

  // Playhead
  const ball = document.getElementById('ball');
  const trailLayer = document.getElementById('trailLayer');
  ball.className = 'ball';
  if (state.playheadPreset?.className) ball.classList.add(state.playheadPreset.className);
  gsap.set(ball, { opacity: 1, x: points[0].x, y: points[0].y, scale: 1, rotation: 0, transformOrigin: 'center center' });
  const tl = gsap.timeline({ paused: true });
  const trailScale = state.playheadPreset?.trailScale ?? 1.0;
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i], b = points[i + 1];
    const segDur = ticksToSeconds(notes[i + 1].ticks - notes[i].ticks, bpm);
    const lift = Math.max(playbackTuning.arcLiftMin, Math.min(playbackTuning.arcLiftMax, Math.abs(a.x - b.x) * playbackTuning.arcLiftFactor));
    tl.to(ball, {
      duration: segDur,
      motionPath: {
        path: [{ x: a.x, y: a.y }, { x: (a.x + b.x) / 2, y: Math.min(a.y, b.y) - lift }, { x: b.x, y: b.y }],
        curviness: 1.2 * playbackTuning.playheadElasticity,
        autoRotate: false,
      },
      scale: 0.9 + 0.2 * playbackTuning.playheadElasticity,
      ease: 'power1.inOut',
      onUpdate: () => { if (state.showTrail) dropTrailDot(ball, trailLayer, trailScale); },
    }, ticksToSeconds(notes[i].ticks, bpm));
  }
  pb.tl = tl;

  updateTransportUI(true);
  Tone.Transport.position = 0;
  Tone.Transport.start(startAt, 0);
  // Start the visual timeline when the Transport actually starts.
  Tone.Draw.schedule(() => { if (pb.tl === tl) tl.play(0); }, startAt);

  const playBtn = document.getElementById('playBtn');
  const totalTicks = lastTicks + CONFIG.STEP_TICKS * 2;
  pb._progressInterval = setInterval(() => {
    const pct = Math.min(100, Math.max(0, (Tone.Transport.ticks / totalTicks) * 100));
    if (playBtn) playBtn.style.setProperty('--play-progress', `${pct}%`);
  }, 50);
}

function finishPlayback() {
  const pb = state.playback;
  if (!pb.isPlaying) return;
  try { pb.part?.dispose?.(); } catch (_) {}
  pb.part = null;
  try { Tone.Transport.stop(); Tone.Transport.cancel(0); Tone.Transport.position = 0; } catch (_) {}
  pb.isPlaying = false;
  if (pb._progressInterval) { clearInterval(pb._progressInterval); pb._progressInterval = null; }
  updateTransportUI(false);
  const playBtn = document.getElementById('playBtn');
  if (playBtn) playBtn.style.setProperty('--play-progress', '0%');
  gsap.to(document.getElementById('ball'), { opacity: 0, duration: 0.6, ease: 'power2.out' });
  pb.cleanupTimer = setTimeout(() => {
    document.querySelectorAll('.typed-letter.is-played').forEach(el => el.classList.remove('is-played'));
  }, 1400);
}

function dropTrailDot(ball, trailLayer, trailScale) {
  if (!trailLayer || prefersReducedMotion()) return;
  while (trailLayer.children.length > CONFIG.PERFORMANCE.MAX_TRAIL_DOTS) trailLayer.firstChild.remove();
  const ballRect = ball.getBoundingClientRect();
  const trailRect = trailLayer.getBoundingClientRect();
  const bx = ballRect.left + ballRect.width * 0.5 - trailRect.left;
  const by = ballRect.top - trailRect.top + playbackTuning.playheadYOffsetPx;
  const dot = document.createElement('div');
  dot.className = 'trail-dot';
  gsap.set(dot, { x: bx - 3, y: by - 3, scale: trailScale * 0.9 });
  trailLayer.appendChild(dot);
  gsap.to(dot, { opacity: 0, scale: 0.2, duration: 0.5, ease: 'power1.out', onComplete: () => dot.remove() });
}

// Tempo can change during playback: the Transport rescales the remaining
// notes, and the playhead timeline is sped up or slowed down to match.
function setTempo(factor) {
  state.tempo = factor;
  const pb = state.playback;
  if (state.audioReady) {
    try { Tone.Transport.bpm.value = currentBpm(); } catch (_) {}
  }
  if (pb.isPlaying && pb.tl && pb.startBpm) pb.tl.timeScale(currentBpm() / pb.startBpm);
  const label = document.getElementById('timingValue');
  if (label) label.textContent = `${factor.toFixed(2)}×`;
  const tempoLabel = document.getElementById('tempoLabel');
  if (tempoLabel) tempoLabel.textContent = String(Math.round(currentBpm()));
  const range = document.getElementById('timingRange');
  if (range) {
    range.value = String(factor);
    range.style.setProperty('--range-pct', `${((factor - range.min) / (range.max - range.min)) * 100}%`);
  }
  persistToStorage();
}

// ============================================================================
// Physics
// ============================================================================
function initPhysics() {
  const { Engine, World, Bodies, Runner } = Matter;
  const engine = Engine.create();
  const world = engine.world;
  world.gravity.y = 1.2;
  const runner = Runner.create();
  Runner.run(runner, engine);
  state.physics.engine = engine;
  state.physics.world = world;
  state.physics.runner = runner;
  buildGroundBodies();
  buildWalls();
}

function buildGroundBodies() {
  if (!state.physics || !state.physics.world) return;
  const { Bodies, World } = Matter;
  const textArea = document.getElementById('textArea');
  if (!textArea) return;
  const rect = textArea.getBoundingClientRect();
  state.physics.groundBodies.forEach(b => World.remove(state.physics.world, b));
  state.physics.groundBodies = [];
  const style = getComputedStyle(textArea);
  const fontSize = parseFloat(style.fontSize) || 24;
  const lineHeight = fontSize * 1.5;
  const numLines = Math.floor(rect.height / lineHeight);
  for (let i = 0; i <= numLines; i++) {
    const y = i * lineHeight + 8;
    const ground = Bodies.rectangle(rect.width / 2, y, rect.width + 200, 8, { isStatic: true, restitution: 0.2, friction: 0.6, render: { visible: false } });
    state.physics.groundBodies.push(ground);
  }
  World.add(state.physics.world, state.physics.groundBodies);
}

function buildWalls() {
  if (!state.physics || !state.physics.world) return;
  const { Bodies, World } = Matter;
  const textArea = document.getElementById('textArea');
  if (!textArea) return;
  const rect = textArea.getBoundingClientRect();
  state.physics.wallBodies.forEach(b => World.remove(state.physics.world, b));
  state.physics.wallBodies = [];
  const thickness = 40;
  const left = Bodies.rectangle(-thickness / 2, rect.height / 2, thickness, rect.height * 2, { isStatic: true });
  const right = Bodies.rectangle(rect.width + thickness / 2, rect.height / 2, thickness, rect.height * 2, { isStatic: true });
  state.physics.wallBodies.push(left, right);
  World.add(state.physics.world, state.physics.wallBodies);
}

function addLetterBody(el, x, startY, baselineTop) {
  const { Bodies, World } = Matter;
  const textArea = document.getElementById('textArea');
  const style = getComputedStyle(textArea);
  const fontSize = parseFloat(style.fontSize) || 24;
  const width = el.getBoundingClientRect().width || fontSize * 0.6;
  const height = fontSize * 1.1;
  const body = Bodies.rectangle(x + width / 2, startY, Math.max(8, width), Math.max(14, height), { restitution: playbackTuning.letterElasticity, friction: 0.4, density: 0.0015 });
  World.add(state.physics.world, body);
  state.physics.letterBodies.push({ body, el });
  if (!addLetterBody._bound) {
    addLetterBody._bound = true;
    Matter.Events.on(state.physics.engine, 'afterUpdate', () => {
      let anyMoving = false;
      for (const item of state.physics.letterBodies) {
        const w = item.el.getBoundingClientRect().width || 12;
        const h = fontSize * 1.1;
        item.el.style.left = `${item.body.position.x - w / 2}px`;
        item.el.style.top = `${item.body.position.y - h / 2}px`;
        if (Math.abs(item.body.velocity.x) > 0.05 || Math.abs(item.body.velocity.y) > 0.05) anyMoving = true;
      }
      if (anyMoving) { state.physics.settleCounter = 0; state.physics.snapped = false; }
      else {
        state.physics.settleCounter += 1;
        if (!state.physics.snapped && state.physics.settleCounter > 20) {
          snapLettersToTypesetGrid();
          state.physics.snapped = true;
        }
      }
    });
  }
}

function clearLetterBodies() {
  if (!state.physics.world) { state.physics.letterBodies = []; return; }
  const { World } = Matter;
  for (const { body } of state.physics.letterBodies) {
    try { World.remove(state.physics.world, body); } catch (_) {}
  }
  state.physics.letterBodies = [];
}

function reflowExistingLetters() {
  const container = document.getElementById('textArea');
  if (!container) return;
  const letters = letterEls(container);
  if (letters.length === 0) return;
  if (state.physics.enabled) clearLetterBodies();
  const { positions } = layoutEventsAligned(container, state.events, state.align);
  updateContainerHeight(container, positions);
  let letterIndex = 0;
  for (const ev of state.events) {
    if (ev.char !== '\n') {
      const pos = positions[letterIndex];
      const el = letters[letterIndex++];
      if (!el || !pos) continue;
      const prevX = ev.x; const prevY = ev.y;
      ev.x = pos.x; ev.y = pos.y;
      if (state.physics.enabled) {
        el.style.left = `${pos.x}px`;
        el.style.top = `-64px`;
        addLetterBody(el, pos.x, -64, pos.y);
      } else {
        const dx = Math.abs(pos.x - prevX);
        const dy = Math.abs(pos.y - prevY);
        if (dx > 0.5 || dy > 0.5) {
          gsap.killTweensOf(el, 'left,top');
          if (prefersReducedMotion() || letters.length > 600) { el.style.left = `${pos.x}px`; el.style.top = `${pos.y}px`; }
          else gsap.to(el, { left: pos.x, top: pos.y, duration: 0.45, ease: 'power3.out', overwrite: 'auto' });
        }
      }
    }
  }
}

function snapLettersToTypesetGrid() {
  const container = document.getElementById('textArea');
  if (!container) return;
  const letters = letterEls(container);
  if (letters.length === 0) return;
  const { positions: targets } = layoutEventsAligned(container, state.events, state.align);
  const items = state.physics.letterBodies;
  const count = Math.min(items.length, targets.length);
  for (let i = 0; i < count; i++) {
    const { body, el } = items[i];
    Matter.Body.setStatic(body, true);
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(container);
    const fontSize = parseFloat(style.fontSize) || 24;
    const w = rect.width || fontSize * 0.6;
    const h = fontSize * 1.1;
    const tx = targets[i].x, ty = targets[i].y;
    gsap.to(el, { left: tx, top: ty, duration: 0.35, ease: 'power2.out' });
    gsap.to({}, { duration: 0.36, onComplete: () => Matter.Body.setPosition(body, { x: tx + w / 2, y: ty + h / 2 }) });
  }
}

// The physics engine is created on first use and its runner only runs while
// gravity is switched on.
async function setPhysicsEnabled(enabled) {
  if (enabled && !window.Matter) {
    try { await loadScript(LIBS.matter); } catch (_) {
      toast('Could not load the physics engine');
      const t = document.getElementById('physicsToggle'); if (t) t.checked = false;
      return;
    }
    if (!document.getElementById('physicsToggle')?.checked) return;
  }
  state.physics.enabled = enabled;
  if (enabled) {
    if (!state.physics.engine) initPhysics();
    else if (state.physics.runner && !state.physics.running) { Matter.Runner.run(state.physics.runner, state.physics.engine); }
    state.physics.running = true;
    // Drop all letters
    const container = document.getElementById('textArea');
    if (!container) return;
    const letters = letterEls(container);
    clearLetterBodies();
    const { positions } = layoutEventsAligned(container, state.events, state.align);
    let letterIndex = 0;
    for (const ev of state.events) {
      if (ev.char !== '\n') {
        const pos = positions[letterIndex];
        const el = letters[letterIndex++];
        if (!el || !pos) continue;
        el.style.left = `${pos.x}px`;
        el.style.top = `-64px`;
        addLetterBody(el, pos.x, -64, pos.y);
      }
    }
  } else {
    clearLetterBodies();
    if (state.physics.runner && state.physics.running) Matter.Runner.stop(state.physics.runner);
    state.physics.running = false;
    reflowExistingLetters();
  }
}

// ============================================================================
// Presets
// ============================================================================
// Apply the non-text settings of a preset, a share link or a saved file.
// Unknown values are ignored, so a hand-edited link cannot inject anything.
const KNOWN = {
  theme: Object.keys(themes),
  pattern: ['plain', 'lined', 'dotted', 'grid', 'vintage', 'watercolor', 'marble', 'parchment', 'staff'],
  paperSize: ['postcard', 'letter', 'broadside'],
  align: ['left', 'center', 'right', 'justify'],
  palette: Object.keys(palettes),
  instrument: ['sine_soft', 'triangle_ambient', 'chime_fm', 'pluck', 'saw_pad', 'epiano', 'bell', 'music_box', 'felt_piano'],
  font: Array.from(fontLetterSpacingMap.keys()),
};
const valid = (kind, v) => typeof v === 'string' && KNOWN[kind].includes(v);

function setPalette(name) {
  if (!valid('palette', name)) return;
  state.palette = name;
  state.keyToNote = buildKeyToNote(name);
  const sel = document.getElementById('paletteSelect');
  if (sel) sel.value = name;
  remapNotes();
  updateCharCount();
  persistToStorage();
}

function setInstrument(name) {
  if (!valid('instrument', name)) return;
  state.instrument = name;
  const sel = document.getElementById('soundSelect');
  if (sel) sel.value = name;
  if (state.audioReady) configureSynthForInstrument(name);
  persistToStorage();
}

function applySettings(s) {
  if (!s || typeof s !== 'object') return;
  if (valid('theme', s.theme)) setTheme(s.theme);
  if (valid('pattern', s.pattern)) setPattern(s.pattern);
  if (valid('paperSize', s.paperSize) && s.paperSize !== state.paperSize) setPaperSize(s.paperSize);
  if (valid('font', s.font) && s.font !== state.font) setFont(s.font);
  if (valid('align', s.align)) setAlign(s.align);
  if (valid('palette', s.palette)) setPalette(s.palette);
  if (valid('instrument', s.instrument)) setInstrument(s.instrument);
  if (typeof s.playheadStyle === 'string' && playheadPresets[s.playheadStyle]) setPlayheadStyle(s.playheadStyle);
  if (Number.isFinite(s.tempo)) setTempo(Math.max(0.5, Math.min(2, s.tempo)));
  if (Number.isFinite(s.reverb)) syncRange('reverbRange', Math.max(0, Math.min(100, s.reverb)));
  if (s.rhythm === 'typed' || s.rhythm === 'even') setRhythm(s.rhythm);
}

function setRhythm(mode) {
  state.rhythm = mode === 'even' ? 'even' : 'typed';
  document.querySelectorAll('[data-rhythm]').forEach(c => c.setAttribute('aria-checked', String(c.dataset.rhythm === state.rhythm)));
  if (state.playback.isPlaying) stopPlayback();
  persistToStorage();
}

function syncRange(id, value) {
  const el = document.getElementById(id);
  if (!el) return;
  el.value = String(value);
  el.dispatchEvent(new Event('input'));
}

function cancelPresetTyping() {
  if (state.presetJob) { clearTimeout(state.presetJob.timer); state.presetJob = null; }
}

// If the visitor starts editing while a preset is still typing itself,
// put the rest of the preset in place at once so the two never interleave.
function finishPresetTyping() {
  const job = state.presetJob;
  if (!job) return;
  cancelPresetTyping();
  state.caretIndex = state.events.length;
  if (job.remaining.length) insertText(job.remaining.join(''), { programmatic: true });
}

async function loadPreset(key) {
  const preset = presets[key];
  if (!preset) return;
  clearAll({ suppressWelcome: true });
  applySettings(preset);
  await ensureAudio();
  clearWelcomeText();

  // Type it out with a tiny delay so it feels composed
  const job = { remaining: splitGraphemes(preset.text), timer: null };
  state.presetJob = job;
  const step = () => {
    if (state.presetJob !== job) return;
    const ch = job.remaining.shift();
    if (ch === undefined) { state.presetJob = null; scheduleInactivityPlayback(); return; }
    state.caretIndex = state.events.length;
    insertText(ch, { programmatic: true });
    job.timer = setTimeout(step, prefersReducedMotion() ? 0 : 60 + Math.random() * 40);
  };
  step();
  toast(`Typing “${preset.label}”…`);
  focusLetterInput();
}

// ============================================================================
// Storage
// ============================================================================
function settingsSnapshot() {
  return {
    theme: state.theme,
    pattern: state.pattern,
    paperSize: state.paperSize,
    font: state.font,
    palette: state.palette,
    instrument: state.instrument,
    playheadStyle: state.playheadStyle,
    align: state.align,
    tempo: state.tempo,
    reverb: state.reverbPct,
    rhythm: state.rhythm,
  };
}

// Writes are debounced; a 5,000-character letter is still one small string.
let persistTimer = null;
let restoring = true; // no writes until the saved state has been read
function persistToStorage() {
  if (restoring) return;
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(flushStorage, 250);
}
function flushStorage() {
  if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
  if (restoring) return;
  try {
    const data = {
      ...settingsSnapshot(),
      volumeDb: state.volumeDb,
      ambient: state.ambient,
      // While a preset is typing, save the whole preset text.
      text: getText() + (state.presetJob ? state.presetJob.remaining.join('') : ''),
      gaps: state.presetJob ? '' : encodeGaps(),
      version: '5',
    };
    localStorage.setItem(CONFIG.STORAGE.KEY, JSON.stringify(data));
  } catch (_) {}
}

// Returns { text, gaps } (text '' if none). Settings are applied directly.
// Versions 3 and 4 have no gaps: those letters play even.
function restoreFromStorage() {
  let data;
  try { data = JSON.parse(localStorage.getItem(CONFIG.STORAGE.KEY) || 'null'); } catch (_) { return { text: '' }; }
  if (!data || typeof data !== 'object') return { text: '' };
  applySettings(data);
  if (Number.isFinite(data.volumeDb)) syncRange('volumeRange', Math.max(-36, Math.min(0, data.volumeDb)));
  if (typeof data.ambient === 'boolean') {
    state.ambient = data.ambient;
    const t = document.getElementById('ambientToggle');
    if (t) t.checked = data.ambient;
  }
  if (typeof data.text === 'string') return { text: data.text, gaps: data.gaps };
  // Version 3 stored one object per character.
  if (Array.isArray(data.events)) return { text: data.events.map(e => (e && typeof e.char === 'string') ? e.char : '').join('') };
  return { text: '' };
}

// ============================================================================
// Share-link encoding (URL hash)
// ============================================================================
// The hash is base64url(UTF-8 JSON). Old links used plain base64; both decode.
function toBase64Url(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function fromBase64Url(b64) {
  const std = b64.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(std + '==='.slice((std.length + 3) % 4));
  const bytes = Uint8Array.from(bin, c => c.charCodeAt(0));
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

function encodeStateToHash() {
  const s = settingsSnapshot();
  const data = {
    t: s.theme, p: s.pattern, ps: s.paperSize, f: s.font, pal: s.palette,
    i: s.instrument, ph: s.playheadStyle, a: s.align, tm: s.tempo, rv: s.reverb, rh: s.rhythm,
    text: getText(),
  };
  const gaps = encodeGaps();
  if (gaps) data.g = gaps;
  try { return '#' + toBase64Url(JSON.stringify(data)); } catch (_) { return ''; }
}

function shareUrl() {
  return window.location.origin + window.location.pathname + encodeStateToHash();
}

function copyShareLink() {
  finishPresetTyping();
  if (!state.events.length) { toast('Write something first, then share it'); return; }
  const url = shareUrl();
  const fallback = () => {
    // Put the link in the address bar so it can be copied by hand.
    try { history.replaceState(null, '', url); } catch (_) {}
    toast('Copy the link from the address bar');
  };
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(url).then(() => toast('Share link copied')).catch(fallback);
  } else fallback();
}

// Returns { text, gaps }, or null when the hash holds no valid letter.
// Links without `g` (older builds) have no recorded rhythm and play even.
function decodeStateFromHash() {
  const hash = window.location.hash;
  if (!hash || hash.length < 2) return null;
  let data;
  try { data = JSON.parse(fromBase64Url(decodeURIComponent(hash.slice(1)))); } catch (_) { return null; }
  if (!data || typeof data.text !== 'string') return null;
  applySettings({
    theme: data.t, pattern: data.p, paperSize: data.ps, font: data.f, palette: data.pal,
    instrument: data.i, playheadStyle: data.ph, align: data.a, tempo: data.tm, reverb: data.rv, rhythm: data.rh,
  });
  return { text: data.text, gaps: data.g };
}

// ============================================================================
// Visual flourishes
// ============================================================================
// Sparkles live in the trail layer (paper coordinates), not among the
// letters, so animating them never restyles a long letter.
function emitSparkle(container, x, y) {
  const host = document.getElementById('trailLayer');
  if (!container || !host) return;
  x += container.offsetLeft; y += container.offsetTop;
  const n = 3 + Math.floor(Math.random() * 2);
  for (let i = 0; i < n; i++) {
    const s = document.createElement('span');
    s.className = 'note-sparkle';
    host.appendChild(s);
    const dx = (Math.random() - 0.5) * 40;
    const dy = -10 - Math.random() * 24;
    gsap.fromTo(s,
      { x, y: y + 4, scale: 0.4, opacity: 0 },
      { x: x + dx, y: y + dy, scale: 1, opacity: 0.9, duration: 0.28, ease: 'power2.out',
        onComplete: () => gsap.to(s, { opacity: 0, scale: 0.2, duration: 0.4, ease: 'power2.in',
          onComplete: () => s.remove()
        })
      }
    );
  }
}

function emitAmbientNote(char) {
  const host = document.getElementById('ambientNotes');
  if (!host) return;
  const glyph = '♪♫♩♬☽✧'[Math.floor(Math.random() * 6)];
  const note = document.createElement('span');
  note.className = 'ambient-note';
  note.textContent = glyph;
  const startX = Math.random() * window.innerWidth;
  const dx = (Math.random() - 0.5) * 80;
  const size = 16 + Math.random() * 18;
  const rot = (Math.random() - 0.5) * 40;
  note.style.left = `${startX}px`;
  note.style.fontSize = `${size}px`;
  note.style.setProperty('--x', `${dx}px`);
  note.style.setProperty('--r', `${rot}deg`);
  note.style.animationDuration = `${6 + Math.random() * 5}s`;
  host.appendChild(note);
  setTimeout(() => note.remove(), 12000);
}

// ============================================================================
// Playheads
// ============================================================================
const playheadPresets = {
  classic: { className: '',         speedRatio: 1.0,  trailScale: 1.0 },
  comet:   { className: 'comet',    speedRatio: 0.9,  trailScale: 1.5 },
  star:    { className: 'star',     speedRatio: 1.05, trailScale: 1.0 },
  heart:   { className: 'heart',    speedRatio: 0.95, trailScale: 1.2 },
  flame:   { className: 'flame',    speedRatio: 0.85, trailScale: 1.8 },
  kitten:  { className: 'kitten',   speedRatio: 0.9,  trailScale: 1.0 },
  diamond: { className: 'diamond',  speedRatio: 1.1,  trailScale: 0.9 },
  moon:    { className: 'moon',     speedRatio: 0.9,  trailScale: 1.1 },
};

function setPlayheadStyle(style) {
  state.playheadStyle = style;
  state.playheadPreset = playheadPresets[style] || playheadPresets.classic;
  const ball = document.getElementById('ball');
  if (!ball) return;
  ball.className = 'ball';
  if (state.playheadPreset.className) ball.classList.add(state.playheadPreset.className);
  document.querySelectorAll('[data-playhead]').forEach(c => c.setAttribute('aria-checked', c.dataset.playhead === style ? 'true' : 'false'));
  persistToStorage();
}

// ============================================================================
// Export
// ============================================================================
function exportAsJson() {
  finishPresetTyping();
  const data = { ...settingsSnapshot(), soundPreset: state.instrument, volumeDb: state.volumeDb, text: getText(), gaps: encodeGaps(), version: '5' };
  downloadBlob(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }), 'music-letter.json');
  toast('Score saved as JSON');
}

function handleImportJson(ev) {
  const file = ev.target.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const data = JSON.parse(String(reader.result));
      const text = typeof data.text === 'string' ? data.text
        : Array.isArray(data.events) ? data.events.map(e => (e && typeof e.char === 'string') ? e.char : '').join('') : null;
      if (text === null) throw new Error('no text');
      clearAll({ suppressWelcome: true });
      applySettings({ ...data, instrument: data.instrument || data.soundPreset });
      setLetterText(text, { gaps: typeof data.text === 'string' ? data.gaps : undefined });
      toast('Score loaded');
    } catch (_) { toast('Could not read that file'); }
    ev.target.value = '';
  };
  reader.readAsText(file);
}

// Render the current letter offline with the same instrument, effects and
// schedule as live playback.
async function renderOffline() {
  finishPresetTyping();
  const { notes } = buildSchedule();
  if (!notes.length) { toast('No notes to export yet'); return null; }
  const bpm = currentBpm();
  const totalDur = ticksToSeconds(notes[notes.length - 1].ticks, bpm) + 2.5;
  return Tone.Offline(({ transport }) => {
    transport.bpm.value = bpm;
    const limiter = new Tone.Limiter(-1).toDestination();
    const { synth } = makeChain(state.instrument, state.reverbPct / 100, limiter);
    const part = new Tone.Part((time, v) => synth.triggerAttackRelease(v.note, CONFIG.NOTE_SEC, time, v.velocity),
      notes.map(n => [`${n.ticks}i`, { note: n.note, velocity: n.velocity }]));
    part.start(0);
    transport.start();
  }, totalDur);
}

async function exportAsWav() {
  try {
    const buffer = await renderOffline();
    if (!buffer) return;
    downloadBlob(new Blob([toneAudioBufferToWav(buffer)], { type: 'audio/wav' }), 'music-letter.wav');
    toast('WAV saved');
  } catch (e) { console.error(e); toast('WAV export failed'); }
}

function toneAudioBufferToWav(toneBuffer) {
  const numChannels = toneBuffer.numberOfChannels;
  const length = toneBuffer.length * numChannels * 2 + 44;
  const buffer = new ArrayBuffer(length);
  const view = new DataView(buffer);
  writeString(view, 0, 'RIFF');
  view.setUint32(4, 36 + toneBuffer.length * numChannels * 2, true);
  writeString(view, 8, 'WAVE');
  writeString(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, toneBuffer.sampleRate, true);
  view.setUint32(28, toneBuffer.sampleRate * numChannels * 2, true);
  view.setUint16(32, numChannels * 2, true);
  view.setUint16(34, 16, true);
  writeString(view, 36, 'data');
  view.setUint32(40, toneBuffer.length * numChannels * 2, true);
  const channels = [];
  for (let i = 0; i < numChannels; i++) channels.push(toneBuffer.getChannelData(i));
  let offset = 44;
  for (let i = 0; i < toneBuffer.length; i++) {
    for (let c = 0; c < numChannels; c++) {
      const sample = Math.max(-1, Math.min(1, channels[c][i]));
      view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7FFF, true);
      offset += 2;
    }
  }
  return buffer;
}

function writeString(view, offset, str) { for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i)); }

async function exportAsMp3() {
  try {
    try { await Promise.all([loadScript(LIBS.lame), loadScript(LIBS.id3)]); } catch (_) { toast('MP3 encoder did not load'); return; }
    const offlineBuffer = await renderOffline();
    if (!offlineBuffer) return;
    const numChannels = offlineBuffer.numberOfChannels;
    const sampleRate = offlineBuffer.sampleRate;
    const mp3Encoder = new lamejs.Mp3Encoder(numChannels, sampleRate, 192);
    const left = offlineBuffer.getChannelData(0);
    const right = numChannels > 1 ? offlineBuffer.getChannelData(1) : left;
    const blockSize = 1152;
    const mp3Data = [];
    for (let i = 0; i < left.length; i += blockSize) {
      const leftChunk = floatTo16(left.subarray(i, i + blockSize));
      const rightChunk = floatTo16(right.subarray(i, i + blockSize));
      const mp3buf = numChannels > 1 ? mp3Encoder.encodeBuffer(leftChunk, rightChunk) : mp3Encoder.encodeBuffer(leftChunk);
      if (mp3buf.length > 0) mp3Data.push(mp3buf);
    }
    const encEnd = mp3Encoder.flush();
    if (encEnd.length > 0) mp3Data.push(encEnd);
    const arrayBuffer = await new Blob(mp3Data, { type: 'audio/mpeg' }).arrayBuffer();
    const writer = new ID3Writer(arrayBuffer);
    writer.setFrame('TIT2', 'Music Letter — Composition')
      .setFrame('TPE1', ['Music Letter'])
      .setFrame('USLT', { description: '', lyrics: getText() });
    writer.addTag();
    downloadBlob(writer.getBlob(), 'music-letter.mp3');
    toast('MP3 saved');
  } catch (e) { console.error(e); toast('MP3 export failed'); }
}

function floatTo16(f32arr) {
  const len = f32arr.length;
  const i16 = new Int16Array(len);
  for (let i = 0; i < len; i++) {
    const s = Math.max(-1, Math.min(1, f32arr[i]));
    i16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return i16;
}

// One LRC line per line of the letter, stamped with the time its first
// character is played (same schedule as playback and audio export).
function exportAsLrc() {
  finishPresetTyping();
  if (!state.events.length) return toast('Nothing to export yet');
  const { eventTicks } = buildSchedule();
  const lines = [];
  let cur = null;
  state.events.forEach((e, i) => {
    if (e.char === '\n') { if (cur) lines.push(cur); cur = null; return; }
    if (!cur) cur = { text: '', t: ticksToSeconds(eventTicks[i]) };
    cur.text += e.char;
  });
  if (cur) lines.push(cur);
  const toTag = (sec) => {
    const cs = Math.round(sec * 100);
    const m = Math.floor(cs / 6000), s = Math.floor((cs % 6000) / 100), c = cs % 100;
    return `[${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(c).padStart(2, '0')}]`;
  };
  let lrc = `[ti:Music Letter]\n[ar:Music Letter]\n[by:Music Letter]\n`;
  for (const line of lines) lrc += `${toTag(line.t)}${line.text}\n`;
  downloadBlob(new Blob([lrc], { type: 'text/plain;charset=utf-8' }), 'music-letter.lrc');
  toast('Lyrics saved');
}

// Draw the paper and the letters on a canvas (an SVG foreignObject snapshot
// loses the stylesheet and web fonts).
async function exportAsPng() {
  try {
    finishPresetTyping();
    const paper = document.querySelector('.letter-sheet__paper');
    const container = document.getElementById('textArea');
    if (!paper || !container) return;
    await document.fonts?.ready;
    const paperRect = paper.getBoundingClientRect();
    const cs = getComputedStyle(container);
    const rootCs = getComputedStyle(document.documentElement);
    const width = Math.round(paperRect.width);
    const height = Math.round(Math.max(paper.clientHeight, container.offsetTop + container.offsetHeight + 24));
    const scale = 2;
    const canvas = document.createElement('canvas');
    canvas.width = width * scale; canvas.height = height * scale;
    const ctx = canvas.getContext('2d');
    ctx.scale(scale, scale);
    ctx.fillStyle = rootCs.getPropertyValue('--paper').trim() || '#faf3e2';
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = rootCs.getPropertyValue('--ink').trim() || '#2a231a';
    ctx.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    ctx.textBaseline = 'middle';
    for (const el of letterEls(container)) {
      const r = el.getBoundingClientRect();
      ctx.fillText(el.textContent, r.left - paperRect.left + paper.scrollLeft, r.top - paperRect.top + paper.scrollTop + r.height / 2);
    }
    canvas.toBlob(b => { if (b) { downloadBlob(b, 'music-letter.png'); toast('Snapshot saved'); } else toast('Could not render snapshot'); });
  } catch (_) { toast('Snapshot failed'); }
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ============================================================================
// UI / toasts / overlays
// ============================================================================
function toast(message) {
  const host = document.getElementById('toastHost');
  if (!host) return;
  const t = document.createElement('div');
  t.className = 'toast';
  t.innerHTML = `
    <span class="toast__icon" aria-hidden="true">
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M9 12l2 2 4-4"/></svg>
    </span>
    <span class="toast__label"></span>`;
  t.querySelector('.toast__label').textContent = message;
  host.appendChild(t);
  setTimeout(() => { t.classList.add('toast--leave'); setTimeout(() => t.remove(), 240); }, 2400);
}

let errorTimer = null;
function showError(message, duration = 4000) {
  const notification = document.getElementById('errorNotification');
  const messageEl = document.getElementById('errorMessage');
  if (!notification || !messageEl) return;
  messageEl.textContent = message;
  notification.style.display = 'flex';
  clearTimeout(errorTimer);
  errorTimer = setTimeout(hideError, duration);
}
function hideError() { const n = document.getElementById('errorNotification'); if (n) n.style.display = 'none'; }
function hideLoadingIndicator() { const l = document.getElementById('loadingIndicator'); if (l) { l.classList.add('hidden'); setTimeout(() => l.style.display = 'none', 300); } }

function focusLetterInput() {
  const input = document.getElementById('letterInput');
  if (input && document.activeElement !== input) input.focus({ preventScroll: true });
}

// Closed overlays are inert so that Tab cannot reach their hidden controls.
function setOverlayOpen(el, open) {
  if (!el) return;
  el.classList.toggle('is-open', open);
  el.setAttribute('aria-hidden', String(!open));
  el.inert = !open;
}

function setOpenComposer(open) {
  const c = document.getElementById('controls');
  const wasOpen = c?.classList.contains('is-open');
  setOverlayOpen(c, open);
  document.getElementById('scrim')?.classList.toggle('is-open', open || isOpen('helpOverlay'));
  const toggleBtn = document.getElementById('controlsToggle');
  if (toggleBtn) toggleBtn.setAttribute('aria-expanded', String(open));
  if (open && !wasOpen) c.querySelector('.composer__tab.is-active')?.focus({ preventScroll: true });
  if (!open && wasOpen && c.contains(document.activeElement)) toggleBtn?.focus({ preventScroll: true });
}
function setOpenPresets(open) {
  const m = document.getElementById('presetsMenu');
  const wasOpen = m?.classList.contains('is-open');
  setOverlayOpen(m, open);
  document.getElementById('presetsBtn')?.setAttribute('aria-expanded', String(open));
  if (open && !wasOpen) m.querySelector('.presets__item')?.focus({ preventScroll: true });
  if (!open && wasOpen && m.contains(document.activeElement)) document.getElementById('presetsBtn')?.focus({ preventScroll: true });
}
function setOpenHelp(open) {
  const h = document.getElementById('helpOverlay');
  const wasOpen = h?.classList.contains('is-open');
  setOverlayOpen(h, open);
  document.getElementById('scrim')?.classList.toggle('is-open', open || isOpen('controls'));
  if (open && !wasOpen) document.getElementById('helpClose')?.focus({ preventScroll: true });
  if (!open && wasOpen && h.contains(document.activeElement)) document.getElementById('helpBtn')?.focus({ preventScroll: true });
}
function isOpen(id) { return !!document.getElementById(id)?.classList.contains('is-open'); }

function bindTabs() {
  const tabs = Array.from(document.querySelectorAll('.composer__tab'));
  const panes = document.querySelectorAll('.composer__pane');
  const select = (t) => {
    tabs.forEach(x => {
      const on = x === t;
      x.classList.toggle('is-active', on);
      x.setAttribute('aria-selected', String(on));
      x.tabIndex = on ? 0 : -1;
    });
    panes.forEach(p => p.classList.toggle('is-active', p.dataset.pane === t.dataset.tab));
  };
  tabs.forEach((t, i) => {
    t.id = `tab-${t.dataset.tab}`;
    t.setAttribute('aria-controls', `pane-${t.dataset.tab}`);
    t.tabIndex = t.classList.contains('is-active') ? 0 : -1;
    t.addEventListener('click', () => select(t));
    t.addEventListener('keydown', (e) => {
      const d = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
      if (!d) return;
      e.preventDefault();
      const next = tabs[(i + d + tabs.length) % tabs.length];
      select(next);
      next.focus();
    });
  });
  panes.forEach(p => { p.id = `pane-${p.dataset.pane}`; p.setAttribute('aria-labelledby', `tab-${p.dataset.pane}`); });
}

function bindRanges() {
  const setPct = (el, v) => el.style.setProperty('--range-pct', `${((v - el.min) / (el.max - el.min)) * 100}%`);
  const vol = document.getElementById('volumeRange');
  if (vol) {
    const updateVol = () => { const v = parseFloat(vol.value); setMasterVolumeDb(v); setPct(vol, v); persistToStorage(); };
    vol.addEventListener('input', updateVol);
    updateVol();
  }
  const rev = document.getElementById('reverbRange');
  if (rev) {
    const updateRev = () => {
      const v = parseFloat(rev.value);
      setReverbAmount(v);
      const label = document.getElementById('reverbValue');
      if (label) label.textContent = `${Math.round(v)}%`;
      setPct(rev, v);
      persistToStorage();
    };
    rev.addEventListener('input', updateRev);
    updateRev();
  }
  const el = document.getElementById('elasticityRange');
  if (el) {
    const updateEl = () => {
      const v = parseFloat(el.value);
      playbackTuning.playheadElasticity = v;
      playbackTuning.letterElasticity = v * 0.6;
      const label = document.getElementById('elasticityValue');
      if (label) label.textContent = v.toFixed(2);
      setPct(el, v);
    };
    el.addEventListener('input', updateEl);
    updateEl();
  }
  const tim = document.getElementById('timingRange');
  if (tim) {
    tim.addEventListener('input', () => setTempo(parseFloat(tim.value)));
    setTempo(parseFloat(tim.value));
  }
}

function bindChips() {
  document.querySelectorAll('.chip[data-pattern]').forEach(chip => {
    chip.addEventListener('click', () => { setPattern(chip.dataset.pattern); });
  });
  document.querySelectorAll('.chip[data-rhythm]').forEach(chip => {
    chip.addEventListener('click', () => { setRhythm(chip.dataset.rhythm); });
  });
  document.querySelectorAll('.chip[data-playhead]').forEach(chip => {
    chip.addEventListener('click', () => { setPlayheadStyle(chip.dataset.playhead); });
  });
  document.querySelectorAll('.swatch[data-theme]').forEach(sw => {
    sw.addEventListener('click', () => { setTheme(sw.dataset.theme); });
  });
}

function bindFontPicker() {
  const fontPickerBtn = document.getElementById('fontPickerBtn');
  const list = document.getElementById('fontPickerList');
  if (!fontPickerBtn || !list) return;
  const options = Array.from(list.querySelectorAll('li[data-font]'));
  options.forEach(li => { li.tabIndex = -1; });
  const isListOpen = () => list.classList.contains('open');
  const setOpen = (open) => {
    list.classList.toggle('open', open);
    fontPickerBtn.setAttribute('aria-expanded', String(open));
    if (open) {
      options.forEach(li => li.setAttribute('aria-selected', String(li.dataset.font === state.font)));
      (options.find(li => li.dataset.font === state.font) || options[0]).focus();
    }
  };
  const choose = (li) => { setFont(li.dataset.font); setOpen(false); fontPickerBtn.focus(); };
  fontPickerBtn.addEventListener('click', (e) => { e.stopPropagation(); setOpen(!isListOpen()); });
  list.addEventListener('click', (e) => {
    const li = e.target.closest('li[data-font]');
    if (!li) return;
    e.stopPropagation();
    choose(li);
  });
  list.addEventListener('keydown', (e) => {
    const i = options.indexOf(document.activeElement);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const next = options[Math.max(0, Math.min(options.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))];
      next?.focus();
    } else if ((e.key === 'Enter' || e.key === ' ') && i >= 0) {
      e.preventDefault();
      choose(options[i]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      fontPickerBtn.focus();
    } else if (e.key === 'Tab') setOpen(false);
  });
  document.addEventListener('click', () => { if (isListOpen()) setOpen(false); });
}

// ============================================================================
// Init
// ============================================================================
function init() {
  try {
    setTimeout(hideLoadingIndicator, 700);

    document.documentElement.setAttribute('data-theme', 'sonnet');
    document.documentElement.setAttribute('data-pattern', 'plain');
    document.documentElement.setAttribute('data-paper-size', 'letter');
    state.keyToNote = buildKeyToNote('majorC');
    ['controls', 'presetsMenu', 'helpOverlay'].forEach(id => { const el = document.getElementById(id); if (el) el.inert = true; });

    const sheet = document.getElementById('letterSheet');
    const input = document.getElementById('letterInput');
    bindLetterInput(input);

    // A click or tap on the paper focuses the hidden textarea (on a phone this
    // is what opens the keyboard) and moves the caret to the nearest letter.
    // 'click' does not fire after a scroll gesture, so scrolling the paper by
    // touch does not pop the keyboard up.
    sheet.addEventListener('click', (e) => {
      if (e.target.closest('button, a, select, input:not(#letterInput), .picker-list')) return;
      if (state.welcomeShown && !e.target.closest('.welcome')) clearWelcomeText();
      if (state.events.length > 0 && e.target.closest('.letter-sheet__paper')) {
        finishPresetTyping();
        placeCaretFromClick(e.clientX, e.clientY);
      }
      focusLetterInput();
    });
    // Keep focus in the textarea while clicking on the paper itself.
    sheet.addEventListener('mousedown', (e) => {
      if (e.target.closest('button, a, select, input, .picker-list')) return;
      e.preventDefault();
    });
    input.addEventListener('focus', () => sheet.classList.add('is-focused'));
    input.addEventListener('blur', () => sheet.classList.remove('is-focused'));

    // Keyboard focus ring only for keyboard users.
    document.addEventListener('keydown', (e) => { if (e.key === 'Tab') document.body.classList.add('kbd-nav'); }, true);
    document.addEventListener('pointerdown', () => document.body.classList.remove('kbd-nav'), true);

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (isOpen('controls') || isOpen('helpOverlay') || isOpen('presetsMenu')) {
          e.preventDefault();
          setOpenComposer(false);
          setOpenHelp(false);
          setOpenPresets(false);
        }
        return;
      }
      // '?' opens the shortcuts only outside the letter; in the letter it is a character.
      const tag = (e.target?.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'select' || tag === 'textarea' || e.target?.isContentEditable) return;
      if (e.key === '?' && !e.metaKey && !e.ctrlKey) { e.preventDefault(); setOpenHelp(true); }
    });

    // Masthead buttons
    document.getElementById('helpBtn')?.addEventListener('click', () => setOpenHelp(true));
    document.getElementById('helpClose')?.addEventListener('click', () => setOpenHelp(false));
    document.getElementById('shareBtn')?.addEventListener('click', copyShareLink);

    document.getElementById('presetsBtn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      setOpenPresets(!isOpen('presetsMenu'));
    });
    document.addEventListener('click', (e) => {
      if (!e.target.closest('#presetsMenu') && !e.target.closest('#presetsBtn')) setOpenPresets(false);
    });
    document.querySelectorAll('[data-preset]').forEach(btn => {
      btn.addEventListener('click', () => { setOpenPresets(false); loadPreset(btn.dataset.preset); });
    });
    document.getElementById('presetsClear')?.addEventListener('click', () => { setOpenPresets(false); clearAll(); focusLetterInput(); });

    document.getElementById('welcomeBegin')?.addEventListener('click', () => { clearWelcomeText(); focusLetterInput(); });

    // Composer open/close
    document.getElementById('controlsToggle')?.addEventListener('click', (e) => {
      e.stopPropagation();
      setOpenComposer(!isOpen('controls'));
    });
    document.getElementById('composerClose')?.addEventListener('click', () => setOpenComposer(false));
    document.getElementById('scrim')?.addEventListener('click', () => { setOpenComposer(false); setOpenHelp(false); });
    document.getElementById('dismissError')?.addEventListener('click', hideError);

    // Transport
    // After a mouse click on a transport button, typing goes back to the
    // letter (keyboard users keep focus on the button).
    const backToLetter = (e) => { if (e.detail > 0 && !window.matchMedia?.('(pointer: coarse)').matches) focusLetterInput(); };
    document.getElementById('playBtn')?.addEventListener('click', (e) => { togglePlayback(); backToLetter(e); });
    document.getElementById('clearBtn')?.addEventListener('click', (e) => {
      const had = state.events.length > 0;
      clearAll();
      if (had) toast('Page cleared. Undo brings it back.');
      backToLetter(e);
    });
    document.getElementById('undoBtn')?.addEventListener('click', (e) => { if (!undo()) toast('Nothing to undo'); backToLetter(e); });

    // Form controls
    document.getElementById('alignSelect')?.addEventListener('change', (e) => setAlign(e.target.value));
    document.getElementById('paperSizeSelect')?.addEventListener('change', (e) => setPaperSize(e.target.value));
    document.getElementById('paletteSelect')?.addEventListener('change', (e) => setPalette(e.target.value));
    document.getElementById('soundSelect')?.addEventListener('change', (e) => {
      setInstrument(e.target.value);
      ensureAudio().catch(() => {});
    });
    document.getElementById('ambientToggle')?.addEventListener('change', async (e) => {
      state.ambient = e.target.checked;
      persistToStorage();
      if (state.ambient) { await ensureAudio(); startAmbientPad(); }
      else stopAmbientPad();
    });
    document.getElementById('trailToggle')?.addEventListener('change', (e) => { state.showTrail = e.target.checked; });
    document.getElementById('physicsToggle')?.addEventListener('change', (e) => setPhysicsEnabled(e.target.checked));

    // Export
    document.getElementById('exportJsonBtn')?.addEventListener('click', exportAsJson);
    document.getElementById('exportWavBtn')?.addEventListener('click', exportAsWav);
    document.getElementById('exportMp3Btn')?.addEventListener('click', exportAsMp3);
    document.getElementById('exportLrcBtn')?.addEventListener('click', exportAsLrc);
    document.getElementById('exportPngBtn')?.addEventListener('click', exportAsPng);
    document.getElementById('importBtn')?.addEventListener('click', () => document.getElementById('importFile').click());
    document.getElementById('importFile')?.addEventListener('change', handleImportJson);

    bindFontPicker();
    bindTabs();
    bindChips();
    bindRanges();

    let lastResizeW = window.innerWidth;
    let resizeTimer = null;
    window.addEventListener('resize', () => {
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        if (state.physics.world) { buildGroundBodies(); buildWalls(); }
        if (Math.abs(window.innerWidth - lastResizeW) > 1) {
          lastResizeW = window.innerWidth;
          resetMeasurers();
          reflowExistingLetters();
          updateCaretFromIndex();
        }
      }, 110);
    });

    // A hidden tab stops playback and auto-play (no out-of-sync playhead,
    // no notes left hanging) and saves immediately.
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        cancelInactivityPlayback();
        if (state.playback.isPlaying) stopPlayback();
        flushStorage();
      }
    });
    window.addEventListener('pagehide', flushStorage);
    // A share link pasted into the address bar of an open tab only changes
    // the hash; load it the same way as on page load.
    window.addEventListener('hashchange', () => {
      const shared = decodeStateFromHash();
      history.replaceState(null, '', window.location.pathname + window.location.search);
      if (!shared) return;
      clearAll({ suppressWelcome: true });
      setLetterText(shared.text, { gaps: shared.gaps });
      toast('Shared letter loaded. Press Play to hear it.');
    });

    // Restore: saved letter first, then a share link in the URL replaces it.
    let saved = { text: '' };
    try { saved = restoreFromStorage(); } catch (_) {}
    let fromLink = false;
    try {
      const shared = decodeStateFromHash();
      if (shared !== null) { saved = shared; fromLink = true; }
      // The link has been applied and is saved locally from now on; remove
      // it so that a reload does not throw away later edits.
      if (window.location.hash) history.replaceState(null, '', window.location.pathname + window.location.search);
    } catch (_) {}

    const targetFont = state.font || 'Pacifico';
    setFont(targetFont);
    setPlayheadStyle(state.playheadStyle || 'kitten');
    restoring = false;
    if (saved.text) {
      setLetterText(saved.text, { gaps: saved.gaps });
      clearWelcomeText();
      if (fromLink) toast('Shared letter loaded. Press Play to hear it.');
    } else {
      updateCaretFromIndex();
      showWelcomeText();
    }
    updateEmptyFlag();
    updateCharCount();
    persistToStorage();

    // After fonts settle, do one more global reflow so positions are pixel-accurate
    ensureFontReady(targetFont).then(() => {
      resetMeasurers();
      reflowExistingLetters();
      updateCaretFromIndex();
    });

    if (!window.matchMedia?.('(pointer: coarse)').matches) setTimeout(focusLetterInput, 0);

    gsap.fromTo('.transport__play', { scale: 0.94, opacity: 0.5 }, { scale: 1, opacity: 1, duration: 0.8, ease: 'power3.out' });
  } catch (error) {
    console.error(error);
    showError('Application failed to initialize. Please refresh the page.');
  }
}

// Read-only hook for automated tests and debugging.
window.MusicLetter = Object.freeze({
  getText,
  getSchedule: () => buildSchedule().notes.map(n => ({ index: n.index, char: n.char, note: n.note, offset: ticksToSeconds(n.ticks) })),
  noteFor: (ch) => noteForChar(ch),
  noteLog,
  playback: () => ({ audioReady: state.audioReady, isPlaying: state.playback.isPlaying, startAudioTime: state.playback.startAudioTime, bpm: currentBpm() }),
  shareUrl,
  caret: () => state.caretIndex,
  gaps: () => state.events.map(e => e.gap || 0),
  rhythm: () => state.rhythm,
  // Tests drive gap timing with their own clock (milliseconds).
  useClock: (fn) => { clockNow = typeof fn === 'function' ? fn : () => performance.now(); },
});

window.addEventListener('DOMContentLoaded', init);
})();
