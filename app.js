/*
  Music Letter — interactive typography, with a song attached.
  Re-architected for clarity, polish, and delight.
*/

if (window.gsap && window.MotionPathPlugin) {
  gsap.registerPlugin(MotionPathPlugin);
}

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
  events: [], // { char, note, time, x, y }

  lastKeyTs: 0,
  inactivityMs: 2200,
  scheduledTimeout: null,
  ambientNotesInterval: null,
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
  PERFORMANCE: { MAX_TRAIL_DOTS: 60, FAST_TYPING_THRESHOLD: 150 },
  STORAGE: { KEY: 'music-letter-v3', ENABLED: true },
  AUDIO: { MASTER_VOLUME: -12, REVERB_WET: 0.22, DELAY_WET: 0.16 },
};

const playbackTuning = {
  maxPixelsPerSecond: 700,
  minSegmentSec: 0.12,
  noteOverlapSec: 0.06,
  arcLiftMin: 22,
  arcLiftMax: 72,
  arcLiftFactor: 0.26,
  minTimeBetweenNotes: 0.08,
  maxTimeBetweenNotes: 2.0,
  letterElasticity: 0.5,
  playheadElasticity: 0.8,
  playheadYOffsetPx: -6,
  playheadXAnchor: -1,
  tempoBpm: 96,
  gridSubdivision: 2,
};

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

function buildKeyToNote(paletteName) {
  const pool = palettes[paletteName] || palettes.majorC;
  const mapping = {};
  const charset = 'abcdefghijklmnopqrstuvwxyz0123456789.,;:!?\'"()[]{}-_/\\|@#$%^&*+=<>~`';
  for (let i = 0; i < charset.length; i++) mapping[charset[i]] = pool[i % pool.length];
  mapping[' '] = null;
  mapping['\n'] = null;
  return mapping;
}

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
  try {
    if (Tone.getContext().state === 'running' && state.synth) configureSynthForInstrument(state.instrument);
  } catch (_) {}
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
  persistToStorage();
  requestAnimationFrame(() => {
    const container = document.getElementById('textArea');
    if (container) reflowExistingLetters();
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
  const container = document.getElementById('textArea');
  // Reset measurers to use the new font metrics
  resetMeasurers();
  // First reflow with current (possibly fallback) metrics
  reflowExistingLetters();
  // Once the requested font finishes loading, reflow again to correct any drift
  ensureFontReady(fontFamily).then(() => {
    resetMeasurers();
    reflowExistingLetters();
    if (container) {
      calculateCursorFromLetterPositions(container);
      updateCursorPosition(container);
    }
    if (state.physics && state.physics.world) buildGroundBodies();
  });
  if (state.physics && state.physics.world) buildGroundBodies();
  if (container) {
    calculateCursorFromLetterPositions(container);
    updateCursorPosition(container);
  }
  persistToStorage();
  if (state.playback.isPlaying) playSequence();
}

function resetMeasurers() {
  try { if (nextCaretPosition.measurer) { nextCaretPosition.measurer.remove(); nextCaretPosition.measurer = null; } } catch (_) {}
  try { if (measureChar.measurer) { measureChar.measurer.remove(); measureChar.measurer = null; } } catch (_) {}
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
  reflowExistingLetters();
  const container = document.getElementById('textArea');
  calculateCursorFromLetterPositions(container);
  updateCursorPosition(container);
  persistToStorage();
  if (state.playback.isPlaying) playSequence();
}

// ============================================================================
// Audio
// ============================================================================
async function ensureAudio() {
  if (!state.synth) {
    await Tone.start();
    configureSynthForInstrument(state.instrument);
    // Build ambient pad synth (muted until toggled on)
    buildAmbientPad();
    // Volume
    try { Tone.Destination.volume.value = CONFIG.AUDIO.MASTER_VOLUME; } catch (_) {}
  }
}

function configureSynthForInstrument(preset) {
  state.instrument = preset;
  try { state.synth?.dispose?.(); } catch (_) {}
  try { state.effects.reverb?.dispose?.(); } catch (_) {}
  try { state.effects.delay?.dispose?.(); } catch (_) {}

  const reverb = new Tone.Reverb({ decay: 2.4, wet: CONFIG.AUDIO.REVERB_WET }).toDestination();
  const delay = new Tone.FeedbackDelay({ delayTime: 0.2, feedback: 0.22, wet: CONFIG.AUDIO.DELAY_WET }).connect(reverb);

  let synth;
  switch (preset) {
    case 'triangle_ambient':
      synth = new Tone.PolySynth(Tone.Synth, { oscillator: { type: 'triangle' }, envelope: { attack: 0.02, decay: 0.32, sustain: 0.16, release: 1.4 } });
      break;
    case 'chime_fm':
      synth = new Tone.PolySynth(Tone.FMSynth, { modulationIndex: 9, harmonicity: 2.2, envelope: { attack: 0.005, decay: 0.28, sustain: 0.02, release: 1.4 } });
      break;
    case 'pluck':
      synth = new Tone.PolySynth(Tone.PluckSynth, { attackNoise: 1, dampening: 3800, resonance: 0.88 });
      break;
    case 'saw_pad':
      synth = new Tone.PolySynth(Tone.Synth, { oscillator: { type: 'sawtooth' }, envelope: { attack: 0.04, decay: 0.4, sustain: 0.22, release: 1.6 } });
      break;
    case 'epiano':
      synth = new Tone.PolySynth(Tone.AMSynth, { harmonicity: 1, modulationIndex: 2.2, oscillator: { type: 'sine' }, envelope: { attack: 0.005, decay: 0.2, sustain: 0.18, release: 1.2 } });
      break;
    case 'bell':
      synth = new Tone.PolySynth(Tone.MetalSynth, { frequency: 200, envelope: { attack: 0.001, decay: 1.3, release: 1.6 }, harmonicity: 5.1, modulationIndex: 24, resonance: 380, octaves: 1.4 });
      break;
    case 'music_box':
      synth = new Tone.PolySynth(Tone.FMSynth, { modulationIndex: 4.5, harmonicity: 3.1, envelope: { attack: 0.003, decay: 0.7, sustain: 0, release: 1.2 }, modulation: { type: 'sine' }, modulationEnvelope: { attack: 0.005, decay: 0.45, sustain: 0, release: 0.5 } });
      break;
    case 'felt_piano':
      synth = new Tone.PolySynth(Tone.Synth, { oscillator: { type: 'triangle' }, envelope: { attack: 0.012, decay: 0.6, sustain: 0.1, release: 1.1 } });
      break;
    case 'sine_soft':
    default:
      synth = new Tone.PolySynth(Tone.Synth, { oscillator: { type: 'sine' }, envelope: { attack: 0.005, decay: 0.22, sustain: 0.1, release: 0.8 } });
  }
  synth.connect(delay);
  state.synth = synth;
  state.effects = { reverb, delay };
}

function buildAmbientPad() {
  try { state.pad?.dispose?.(); } catch (_) {}
  const padReverb = new Tone.Reverb({ decay: 6, wet: 0.5 }).toDestination();
  const pad = new Tone.PolySynth(Tone.AMSynth, {
    harmonicity: 2, oscillator: { type: 'sine' },
    envelope: { attack: 2.2, decay: 0.8, sustain: 0.9, release: 4 },
    volume: -24,
  }).connect(padReverb);
  state.pad = pad;
  state.padStarted = false;
}

function startAmbientPad() {
  if (!state.pad || state.padStarted) return;
  try {
    const pool = palettes[state.palette] || palettes.majorC;
    const a = pool[0], b = pool[Math.min(2, pool.length - 1)];
    // Very quiet, slow, drifting drone
    const loop = new Tone.Loop((time) => {
      if (!state.padStarted) return;
      state.pad.triggerAttackRelease([a, b], 8, time);
    }, '8m');
    loop.start(0);
    if (Tone.Transport.state !== 'started') Tone.Transport.start();
    state.padStarted = true;
  } catch (_) {}
}

function stopAmbientPad() {
  state.padStarted = false;
  try { state.pad?.releaseAll?.(); } catch (_) {}
}

function setReverbAmount(pct) {
  try {
    if (state.effects.reverb) state.effects.reverb.wet.value = pct / 100;
  } catch (_) {}
}

function setMasterVolumeDb(db) {
  CONFIG.AUDIO.MASTER_VOLUME = db;
  try { Tone.Destination.volume.value = db; } catch (_) {}
  const label = document.getElementById('volumeValue');
  if (label) label.textContent = `${db} dB`;
}

function playNote(note, velocity = 0.8) {
  try {
    if (!note || !state.synth) return;
    state.synth.triggerAttackRelease(note, 0.26, undefined, velocity);
  } catch (_) {}
}

// ============================================================================
// Letter rendering
// ============================================================================
function createLetterSpan(char, container, x, y, animate = true, refEl = null) {
  try {
    const span = document.createElement('span');
    span.className = 'typed-letter';
    span.textContent = char;
    if (refEl && refEl.parentNode === container) container.insertBefore(span, refEl);
    else container.appendChild(span);

    const rect = container.getBoundingClientRect();

    if (!state.physics.enabled) {
      const rand = (min, max) => Math.random() * (max - min) + min;
      const startY = -rand(60, 140);
      const startX = Math.max(0, Math.min(rect.width - 16, x + rand(-120, 120)));
      span.style.left = `${startX}px`;
      span.style.top = `${startY}px`;
      span.style.opacity = '1';
      if (animate) {
        gsap.fromTo(span,
          { left: startX, top: startY, rotation: rand(-8, 8) },
          {
            left: x, top: y, rotation: 0,
            duration: 0.72,
            ease: 'power3.out',
            onComplete: () => {
              span.style.left = `${x}px`;
              span.style.top = `${y}px`;
            }
          }
        );
      } else {
        span.style.left = `${x}px`;
        span.style.top = `${y}px`;
      }
    } else {
      span.style.left = `${x}px`;
      span.style.top = `-64px`;
      addLetterBody(span, x, -64, y);
    }
    return span;
  } catch (e) {
    console.error('createLetterSpan', e);
    return null;
  }
}

// ============================================================================
// Caret + layout
// ============================================================================
function updateCursorPosition(container) {
  if (!container) return;
  const x = nextCaretPosition.x || 0;
  const y = nextCaretPosition.y || 0;
  container.style.setProperty('--cursor-x', `${x}px`);
  container.style.setProperty('--cursor-y', `${y}px`);
}

function calculateCursorFromLetterPositions(container) {
  if (!container || state.events.length === 0) {
    nextCaretPosition.x = 0;
    nextCaretPosition.y = 0;
    return;
  }
  const layout = layoutEventsAligned(container, state.events, state.align);
  if (layout.caretEnd) {
    nextCaretPosition.x = layout.caretEnd.x;
    nextCaretPosition.y = layout.caretEnd.y;
    return;
  }
  // Fallback: previous logic
  const lastEventOverall = state.events[state.events.length - 1];
  if (lastEventOverall && lastEventOverall.char === '\n') {
    const layoutAfterPlaceholder = layoutEventsAligned(container, [...state.events, { char: 'M', note: null }], state.align);
    const nextPos = layoutAfterPlaceholder.positions[layoutAfterPlaceholder.positions.length - 1];
    if (nextPos) { nextCaretPosition.x = nextPos.x; nextCaretPosition.y = nextPos.y; return; }
  }
  const { positions } = layout;
  const nonNewlineEvents = state.events.filter(e => e.char !== '\n');
  if (positions.length > 0 && nonNewlineEvents.length > 0) {
    const lastPos = positions[positions.length - 1];
    const lastEvent = nonNewlineEvents[nonNewlineEvents.length - 1];
    const style = getComputedStyle(container);
    const charWidth = measureChar(container, lastEvent.char, style);
    nextCaretPosition.x = lastPos.x + charWidth;
    nextCaretPosition.y = lastPos.y;
  }
}

function initializeCursor(container) {
  nextCaretPosition.x = 0;
  nextCaretPosition.y = 0;
  updateCursorPosition(container);
}

function nextCaretPosition(container, char) {
  if (!nextCaretPosition.measurer) {
    const m = document.createElement('span');
    m.style.visibility = 'hidden';
    m.style.position = 'absolute';
    m.style.left = '-9999px';
    m.style.top = '-9999px';
    m.style.whiteSpace = 'pre';
    m.textContent = 'M';
    container.appendChild(m);
    nextCaretPosition.measurer = m;
    nextCaretPosition.x = 0;
    nextCaretPosition.y = 0;
    nextCaretPosition.lineHeight = 36;
  }
  const measurer = nextCaretPosition.measurer;
  measurer.textContent = (char && char !== '\n' && char !== ' ') ? char : 'M';
  const mRect = measurer.getBoundingClientRect();
  const baseWidth = (char === ' ') ? mRect.width * 0.6 : (char === '\n' ? 0 : mRect.width);
  const rect = container.getBoundingClientRect();
  const maxWidth = rect.width;
  const style = getComputedStyle(container);
  const letterSpacingPx = parseFloat(style.letterSpacing);
  const letterSpacing = Number.isFinite(letterSpacingPx) ? letterSpacingPx : 0;
  const advance = (char === '\n') ? 0 : (baseWidth + (char === ' ' ? 0 : letterSpacing));
  if (char === '\n') { nextCaretPosition.x = 0; nextCaretPosition.y += nextCaretPosition.lineHeight; }
  else {
    if (nextCaretPosition.x + advance > maxWidth) {
      nextCaretPosition.x = 0;
      nextCaretPosition.y += nextCaretPosition.lineHeight;
    }
  }
  const result = { x: nextCaretPosition.x, y: nextCaretPosition.y };
  if (char !== '\n') nextCaretPosition.x += advance;
  const fontSize = parseFloat(style.fontSize) || 24;
  nextCaretPosition.lineHeight = fontSize * 1.5;
  return result;
}

function measureChar(container, ch, style) {
  if (!measureChar.measurer) {
    const m = document.createElement('span');
    m.style.visibility = 'hidden';
    m.style.position = 'absolute';
    m.style.left = '-9999px';
    m.style.top = '-9999px';
    m.style.whiteSpace = 'pre';
    container.appendChild(m);
    measureChar.measurer = m;
  }
  const m = measureChar.measurer;
  m.textContent = ch === '\n' ? '' : ch || 'M';
  const base = m.getBoundingClientRect().width;
  const letterSpacingPx = parseFloat(style.letterSpacing);
  const letterSpacing = Number.isFinite(letterSpacingPx) ? letterSpacingPx : 0;
  return base + (ch === ' ' ? 0 : letterSpacing);
}

function layoutEventsAligned(container, events, align = state.align) {
  const style = getComputedStyle(container);
  const fontSize = parseFloat(style.fontSize) || 24;
  const lineHeight = fontSize * 1.5;
  const rect = container.getBoundingClientRect();
  const maxWidth = rect.width;
  const positions = [];

  // Measurer for whole strings (accounts for kerning)
  const stringMeasurer = (() => {
    if (!stringMeasurer._m) {
      const m = document.createElement('span');
      m.style.cssText = 'visibility:hidden;position:absolute;left:-9999px;top:-9999px;white-space:pre;';
      container.appendChild(m);
      stringMeasurer._m = m;
    }
    return stringMeasurer._m;
  });
  const measureString = (s) => {
    const m = stringMeasurer();
    m.textContent = s;
    return m.getBoundingClientRect().width;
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
    const paper = container.closest('.letter-sheet__paper');
    if (paper && requiredHeight > minHeight) {
      setTimeout(() => { paper.scrollTop = paper.scrollHeight - paper.clientHeight; }, 50);
    }
  }
}

function recordEvent(char, note, position) {
  // Insert at caret position (default = end)
  const idx = (state.caretIndex == null) ? state.events.length : state.caretIndex;
  state.events.splice(idx, 0, { char, note, time: Tone.now(), x: position.x, y: position.y });
  state.caretIndex = idx + 1;
  persistToStorage();
  updateCharCount();
  updateEmptyFlag();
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
  const nonNewline = state.events.filter(e => e.char !== '\n').length;
  el.textContent = String(nonNewline);
  const pieceLabel = document.getElementById('pieceLabel');
  if (pieceLabel) {
    const firstWord = state.events.filter(e => /\S/.test(e.char)).slice(0, 18).map(e => e.char).join('').split(' ')[0];
    if (firstWord && firstWord.length >= 2) {
      pieceLabel.textContent = `“${firstWord}${state.events.length > 4 ? '…' : ''}”`;
    } else {
      pieceLabel.textContent = 'Untitled no. 1';
    }
  }
}

function scheduleInactivityPlayback() {
  if (state.scheduledTimeout) clearTimeout(state.scheduledTimeout);
  state.scheduledTimeout = setTimeout(() => {
    const eventsWithNotes = state.events.filter(e => e.note);
    if (eventsWithNotes.length > 0 && !state.playback.isPlaying) {
      playSequence().catch(() => {});
    }
  }, state.inactivityMs);
}

// ============================================================================
// Input
// ============================================================================
function handleMobileInput(ev) {
  try {
    const input = ev.target;
    const newValue = input.value;
    if (newValue.length > 0) {
      const lastChar = newValue[newValue.length - 1];
      handleKeyDown({ key: lastChar, preventDefault: () => {}, target: input });
      setTimeout(() => { input.value = ''; }, 50);
    }
  } catch (_) {}
}

function handleKeyDown(ev) {
  try {
    if (ev.metaKey || ev.ctrlKey) {
      if (ev.key && ev.key.toLowerCase() === 'z') {
        ev.preventDefault && ev.preventDefault();
        deleteLast(); updateCharCount();
        return;
      }
      if (ev.key && ev.key.toLowerCase() === 's') {
        ev.preventDefault && ev.preventDefault();
        copyShareLink();
        return;
      }
    }

    if (state.welcomeShown) clearWelcomeText();

    // Caret movement
    if (ev.key === 'ArrowLeft') { ev.preventDefault && ev.preventDefault(); moveCaret(-1); return; }
    if (ev.key === 'ArrowRight'){ ev.preventDefault && ev.preventDefault(); moveCaret(+1); return; }
    if (ev.key === 'ArrowUp')  { ev.preventDefault && ev.preventDefault(); moveCaretLine(-1); return; }
    if (ev.key === 'ArrowDown'){ ev.preventDefault && ev.preventDefault(); moveCaretLine(+1); return; }
    if (ev.key === 'Home')     { ev.preventDefault && ev.preventDefault(); moveCaretToLineEdge(-1); return; }
    if (ev.key === 'End')      { ev.preventDefault && ev.preventDefault(); moveCaretToLineEdge(+1); return; }

    if (ev.key === 'Backspace' || ev.key === 'Delete') {
      ev.preventDefault && ev.preventDefault();
      if (ev.key === 'Delete') deleteForward();
      else deleteLast();
      scheduleInactivityPlayback();
      return;
    }

    if (ev.key && (ev.key.length === 1 || ev.key === 'Enter' || ev.key === ' ')) {
      ev.preventDefault && ev.preventDefault();
    }

    let char = '';
    if (ev.key === 'Enter') char = '\n';
    else if (ev.key === ' ' || ev.code === 'Space' || ev.key === 'Spacebar') char = ' ';
    else if (ev.key && ev.key.length === 1) char = ev.key;

    if (!char) return;

    const lower = char.toLowerCase();
    const note = state.keyToNote[lower] ?? null;
    const now = Date.now();
    const delta = now - (state.lastKeyTs || 0);
    const vel = Math.max(0.45, Math.min(1.0, 0.55 + Math.min(800, delta) / 900));

    ensureAudio().then(() => playNote(note, vel)).catch(() => {});

    const container = document.getElementById('textArea');
    if (!container) return;

    const insertVisualIdx = countNonNewlineBefore(state.caretIndex);
    recordEvent(char, note, { x: 0, y: 0 });

    const layout = layoutEventsAligned(container, state.events, state.align);
    const allPositions = layout.positions;

    let createdSpan = null;
    if (char !== '\n') {
      const target = allPositions[insertVisualIdx] || allPositions[allPositions.length - 1] || { x: 0, y: 0 };
      // Insert before existing letter at insertVisualIdx (or append at end)
      const existing = Array.from(container.querySelectorAll('.typed-letter'));
      const refEl = existing[insertVisualIdx] || null;
      createdSpan = createLetterSpan(char, container, target.x, target.y, true, refEl);
      if (createdSpan && note) {
        createdSpan.classList.add('is-lit');
        setTimeout(() => createdSpan.classList.remove('is-lit'), 480);
        emitSparkle(container, target.x, target.y);
      }
      emitAmbientNote(char);
    }

    const letters = Array.from(container.querySelectorAll('.typed-letter'));
    updateContainerHeight(container, allPositions);

    let letterIndex = 0;
    for (let i = 0; i < state.events.length; i++) {
      const e = state.events[i];
      if (e.char !== '\n' && letterIndex < letters.length && letterIndex < allPositions.length) {
        const el = letters[letterIndex];
        const target = allPositions[letterIndex];
        const prevX = e.x, prevY = e.y;
        e.x = target.x; e.y = target.y;
        const isCreatedLetter = (el === createdSpan);
        if (!isCreatedLetter) {
          const dx = Math.abs(target.x - prevX);
          const dy = Math.abs(target.y - prevY);
          if (dx < 0.5 && dy < 0.5) {
            // Snap into place to prevent any drift from a prior in-flight tween
            gsap.killTweensOf(el, 'left,top');
            el.style.left = `${target.x}px`;
            el.style.top = `${target.y}px`;
          } else {
            const isFastTyping = delta < 150;
            const duration = isFastTyping ? 0.14 : 0.32;
            gsap.to(el, { left: target.x, top: target.y, duration, ease: isFastTyping ? 'power2.out' : 'power3.out', overwrite: true });
          }
        }
        letterIndex++;
      }
    }

    state.lastKeyTs = now;
    updateCaretFromIndex();
    scheduleInactivityPlayback();
  } catch (e) { console.error('handleKeyDown', e); }
}

function deleteLast() {
  if (!state.events.length || state.caretIndex === 0) return;
  const idx = state.caretIndex - 1;
  const ev = state.events[idx];
  if (ev.char !== '\n') {
    const container = document.getElementById('textArea');
    const visualIdx = countNonNewlineBefore(idx);
    const letters = container.querySelectorAll('.typed-letter');
    const targetEl = letters[visualIdx];
    if (targetEl) {
      removeLetterBodyByElement(targetEl);
      gsap.to(targetEl, {
        opacity: 0, y: '-=20', duration: 0.2, ease: 'power1.in',
        onComplete: () => targetEl.remove()
      });
    }
  }
  state.events.splice(idx, 1);
  state.caretIndex = idx;
  persistToStorage();
  updateCharCount();
  updateEmptyFlag();
  reflowExistingLetters();
  updateCaretFromIndex();
  if (state.events.length === 0) showWelcomeText();
}

function deleteForward() {
  if (!state.events.length || state.caretIndex >= state.events.length) return;
  const idx = state.caretIndex;
  const ev = state.events[idx];
  if (ev.char !== '\n') {
    const container = document.getElementById('textArea');
    const visualIdx = countNonNewlineBefore(idx);
    const letters = container.querySelectorAll('.typed-letter');
    const targetEl = letters[visualIdx];
    if (targetEl) {
      removeLetterBodyByElement(targetEl);
      gsap.to(targetEl, { opacity: 0, y: '-=20', duration: 0.2, ease: 'power1.in', onComplete: () => targetEl.remove() });
    }
  }
  state.events.splice(idx, 1);
  // caretIndex stays the same
  persistToStorage();
  updateCharCount();
  updateEmptyFlag();
  reflowExistingLetters();
  updateCaretFromIndex();
  if (state.events.length === 0) showWelcomeText();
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
  state.welcomeShown = true;
}

function clearWelcomeText() {
  const welcome = document.getElementById('welcomeOverlay');
  if (welcome) welcome.classList.add('is-hidden');
  state.welcomeShown = false;
}

function clearAll({ suppressWelcome = false } = {}) {
  try { stopPlayback(); } catch (_) {}
  if (state.scheduledTimeout) { clearTimeout(state.scheduledTimeout); state.scheduledTimeout = null; }
  state.events = [];
  state.caretIndex = 0;
  const container = document.getElementById('textArea');
  if (container) {
    container.innerHTML = '';
    container.style.height = '';
  }
  resetMeasurers();
  nextCaretPosition.x = 0; nextCaretPosition.y = 0;
  clearLetterBodies();
  const trailLayer = document.getElementById('trailLayer');
  if (trailLayer) trailLayer.innerHTML = '';
  const ball = document.getElementById('ball');
  try { gsap.killTweensOf(ball); } catch (_) {}
  gsap.set(ball, { opacity: 0 });
  if (container) initializeCursor(container);
  updateCharCount();
  updateEmptyFlag();
  if (!suppressWelcome) showWelcomeText();
  persistToStorage();
}

// ============================================================================
// Playback
// ============================================================================
function buildMotionPathFromEvents() {
  const container = document.getElementById('textArea');
  const paper = container.closest('.letter-sheet__paper');
  const paperRect = paper.getBoundingClientRect();
  const containerRect = container.getBoundingClientRect();
  const style = getComputedStyle(container);
  const layout = layoutEventsAligned(container, state.events, state.align);
  const positions = layout.positions;
  const offsetX = containerRect.left - paperRect.left;
  const offsetY = containerRect.top - paperRect.top;
  const fontSize = parseFloat(style.fontSize) || 24;
  // We want the playhead's CENTER hovering just above the top of the glyph.
  // After the CSS update, the ball is centered on its transform position
  // (margin-left/top: -half-size). So we put the transform at the center
  // of the glyph horizontally and slightly above the glyph vertically.
  const points = [];
  let glyphIndex = 0;
  // Use the actual rendered letter element's center where possible (most
  // accurate, accounts for any per-letter style nuance).
  const letterEls = Array.from(container.querySelectorAll('.typed-letter'));
  for (let i = 0; i < state.events.length; i++) {
    const ev = state.events[i];
    if (ev.char === '\n') continue;
    if (ev.note) {
      const el = letterEls[glyphIndex];
      let cx, cy;
      if (el) {
        const r = el.getBoundingClientRect();
        cx = r.left - paperRect.left + r.width / 2;
        cy = r.top - paperRect.top - 8; // float just above the glyph
      } else {
        const pos = positions[glyphIndex];
        if (!pos) break;
        const w = measureChar(container, ev.char, style);
        cx = offsetX + pos.x + w / 2;
        cy = offsetY + pos.y - 8;
      }
      points.push({ x: cx, y: cy, char: ev.char });
    }
    glyphIndex += 1;
  }
  return points.length ? points : null;
}

function stopPlayback() {
  const ball = document.getElementById('ball');
  const trailLayer = document.getElementById('trailLayer');
  gsap.killTweensOf(ball);
  gsap.set(ball, { opacity: 0 });
  if (trailLayer) trailLayer.innerHTML = '';
  try { state.playback.tl?.kill?.(); } catch (_) {}
  try { state.playback.part?.dispose?.(); } catch (_) {}
  state.playback.tl = null;
  state.playback.part = null;
  state.playback.isPlaying = false;
  if (state.playback._progressInterval) { clearInterval(state.playback._progressInterval); state.playback._progressInterval = null; }
  if (Tone.Transport.state === 'started') {
    Tone.Transport.stop();
    Tone.Transport.position = 0;
  }
  document.querySelectorAll('.typed-letter.is-lit').forEach(el => el.classList.remove('is-lit'));
  document.querySelectorAll('.typed-letter.is-played').forEach(el => el.classList.remove('is-played'));
  const playBtn = document.getElementById('playBtn');
  if (playBtn) playBtn.style.setProperty('--play-progress', '0%');
  updateTransportUI(false);
}

function updateTransportUI(isPlaying) {
  const transport = document.querySelector('.transport');
  const label = document.getElementById('playLabel');
  const scoreInd = document.getElementById('scoreIndicator');
  if (transport) transport.classList.toggle('is-playing', isPlaying);
  if (label) label.textContent = isPlaying ? 'Stop' : 'Play';
  if (scoreInd) scoreInd.classList.toggle('is-playing', isPlaying);
}

async function playSequence() {
  if (!state.events.length) return;
  const eventsWithNotes = state.events.filter(e => e.note);
  if (eventsWithNotes.length === 0) return;

  await ensureAudio();
  stopPlayback();

  const ball = document.getElementById('ball');
  const trailLayer = document.getElementById('trailLayer');
  const container = document.getElementById('textArea');
  const points = buildMotionPathFromEvents();
  if (!points || points.length === 0) return;

  const noteEvents = state.events.filter(e => e.note);
  const startTime = noteEvents[0].time;
  const rel = noteEvents.map((e, i) => ({ ...e, t: Math.max(0, e.time - startTime) }));

  for (let i = 1; i < rel.length; i++) {
    const prev = rel[i - 1].t;
    const diff = rel[i].t - prev;
    if (diff < playbackTuning.minTimeBetweenNotes) rel[i].t = prev + playbackTuning.minTimeBetweenNotes;
    else if (diff > playbackTuning.maxTimeBetweenNotes) rel[i].t = prev + playbackTuning.maxTimeBetweenNotes;
  }
  try {
    const secondsPerBeat = 60 / playbackTuning.tempoBpm;
    const grid = secondsPerBeat / playbackTuning.gridSubdivision;
    for (let i = 0; i < rel.length; i++) {
      rel[i].t = Math.round(rel[i].t / grid) * grid;
      if (i > 0 && rel[i].t <= rel[i - 1].t) rel[i].t = rel[i - 1].t + grid;
    }
  } catch (_) {}

  const totalDur = (rel[rel.length - 1].t || 0) + 0.35;

  const part = new Tone.Part((time, value) => {
    if (value.note) state.synth?.triggerAttackRelease(value.note, 0.22, time);
  }, rel.map((e, i) => [e.t, { note: e.note, index: i }]));
  part.loop = false;
  part.start(0);
  state.playback.part = part;
  state.playback.isPlaying = true;

  gsap.killTweensOf(ball);
  if (trailLayer) trailLayer.innerHTML = '';
  const firstPoint = points[0];
  gsap.set(ball, { opacity: 1, x: firstPoint.x, y: firstPoint.y, scale: 1, rotation: 0, transformOrigin: 'center center' });

  ball.className = 'ball';
  if (state.playheadPreset && state.playheadPreset.className) ball.classList.add(state.playheadPreset.className);

  const lastT = rel[rel.length - 1].t || 0.0001;
  const keyframes = points.map((p, i) => ({ x: p.x, y: p.y, t: (rel[i]?.t ?? (i / (points.length - 1) * lastT)) / totalDur }));
  for (let i = 0; i < keyframes.length; i++) if (!isFinite(keyframes[i].t)) keyframes[i].t = i / Math.max(1, keyframes.length - 1);

  const tl = gsap.timeline({ defaults: { ease: 'power1.inOut' }, repeat: 0 });
  state.playback.tl = tl;

  const speedRatio = (state.playheadPreset?.speedRatio) ?? 1.0;
  const trailScale = (state.playheadPreset?.trailScale) ?? 1.0;

  const letterSpans = Array.from(container.querySelectorAll('.typed-letter'));
  // Build a parallel array: glyphIndex -> letter span (for lighting on hit)
  const glyphToLetter = [];
  let glyphIdx = 0;
  for (const ev of state.events) {
    if (ev.char === '\n') continue;
    glyphToLetter.push(letterSpans[glyphIdx]);
    glyphIdx++;
  }
  // Map rel (filtered by note) back onto original state.events indexes
  let relIdx = 0;
  const relToLetter = [];
  let gi = 0;
  for (const ev of state.events) {
    if (ev.char === '\n') continue;
    if (ev.note) { relToLetter[relIdx] = glyphToLetter[gi]; relIdx++; }
    gi++;
  }

  const lightUp = (idx) => {
    const el = relToLetter[idx];
    if (!el) return;
    el.classList.add('is-lit');
    el.classList.add('is-played');
    gsap.fromTo(el, { y: 0 }, { y: -3, duration: 0.12, yoyo: true, repeat: 1, ease: 'power2.out' });
    setTimeout(() => { el.classList.remove('is-lit'); gsap.set(el, { y: 0 }); }, 380);
  };

  for (let i = 0; i < keyframes.length - 1; i += 1) {
    const a = keyframes[i], b = keyframes[i + 1];
    const dx = b.x - a.x, dy = b.y - a.y;
    const dist = Math.hypot(dx, dy);
    let segDur = (keyframes[i + 1].t - keyframes[i].t) * totalDur;
    const speedLimited = dist / playbackTuning.maxPixelsPerSecond;
    segDur = Math.max(playbackTuning.minSegmentSec, Math.max(segDur, speedLimited));
    segDur = segDur / speedRatio;
    const midX = (a.x + b.x) / 2;
    const lift = Math.max(playbackTuning.arcLiftMin, Math.min(playbackTuning.arcLiftMax, Math.abs(a.x - b.x) * playbackTuning.arcLiftFactor));
    const cp = { x: midX, y: Math.min(a.y, b.y) - lift };
    tl.to(ball, {
      duration: segDur,
      motionPath: {
        path: [ { x: a.x, y: a.y }, { x: cp.x, y: cp.y }, { x: b.x, y: b.y } ],
        curviness: 1.2 * playbackTuning.playheadElasticity,
        autoRotate: false,
      },
      scale: `${0.9 + 0.2 * playbackTuning.playheadElasticity}`,
      rotation: 0,
      ease: 'power1.inOut',
      onStart: () => { if (i === 0) lightUp(0); },
      onComplete: () => {
        lightUp(i + 1);
        const e = rel[i + 1];
        if (e?.note) state.synth?.triggerAttackRelease(e.note, 0.22 + playbackTuning.noteOverlapSec, '+0');
      },
      onUpdate: function () {
        if (!state.showTrail) return;
        const existingDots = trailLayer.children.length;
        if (existingDots > CONFIG.PERFORMANCE.MAX_TRAIL_DOTS) {
          const toRemove = existingDots - CONFIG.PERFORMANCE.MAX_TRAIL_DOTS;
          for (let k = 0; k < toRemove; k++) trailLayer.children[0]?.remove();
        }
        const ballRect = ball.getBoundingClientRect();
        const trailRect = trailLayer.getBoundingClientRect();
        const bx = ballRect.left + ballRect.width * 0.5 - trailRect.left;
        const by = ballRect.top - trailRect.top + playbackTuning.playheadYOffsetPx;
        const dot = document.createElement('div');
        dot.className = 'trail-dot';
        gsap.set(dot, { x: bx - 3, y: by - 3, scale: trailScale * 0.9, willChange: 'transform, opacity' });
        trailLayer.appendChild(dot);
        gsap.to(dot, { opacity: 0, scale: 0.2, duration: 0.5, ease: 'power1.out', onComplete: () => { dot.style.willChange = 'auto'; dot.remove(); } });
      },
    }, i === 0 ? 0 : undefined);
  }

  updateTransportUI(true);
  Tone.Transport.stop();
  Tone.Transport.position = 0;
  Tone.Transport.start('+0.1');

  // Continuously update progress ring on Play button
  const playBtn = document.getElementById('playBtn');
  const progressInterval = setInterval(() => {
    const total = tl.duration() || 1;
    const cur = tl.time();
    const pct = Math.min(100, Math.max(0, (cur / total) * 100));
    if (playBtn) playBtn.style.setProperty('--play-progress', `${pct}%`);
  }, 50);
  state.playback._progressInterval = progressInterval;

  tl.eventCallback('onComplete', () => {
    try { Tone.Transport.stop(); Tone.Transport.position = 0; } catch (_) {}
    state.playback.isPlaying = false;
    updateTransportUI(false);
    gsap.to(ball, { opacity: 0, duration: 0.6, ease: 'power2.out' });
    clearInterval(progressInterval);
    if (playBtn) playBtn.style.setProperty('--play-progress', '0%');
    // Fade cumulative reveal back to neutral after a beat
    setTimeout(() => {
      document.querySelectorAll('.typed-letter.is-played').forEach(el => el.classList.remove('is-played'));
    }, 1400);
  });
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
  const { World } = Matter;
  for (const { body } of state.physics.letterBodies) {
    try { World.remove(state.physics.world, body); } catch (_) {}
  }
  state.physics.letterBodies = [];
}

function reflowExistingLetters() {
  const container = document.getElementById('textArea');
  if (!container) return;
  const letters = Array.from(container.querySelectorAll('.typed-letter'));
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
          gsap.to(el, { left: pos.x, top: pos.y, duration: 0.45, ease: 'power3.out', overwrite: 'auto' });
        } else {
          // Snap to prevent sub-pixel drift
          el.style.left = `${pos.x}px`;
          el.style.top = `${pos.y}px`;
        }
      }
    }
  }
  calculateCursorFromLetterPositions(container);
  updateCursorPosition(container);
}

function snapLettersToTypesetGrid() {
  const container = document.getElementById('textArea');
  if (!container) return;
  const letters = Array.from(container.querySelectorAll('.typed-letter'));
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

function setPhysicsEnabled(enabled) {
  state.physics.enabled = enabled;
  if (enabled) {
    // Drop all letters
    const container = document.getElementById('textArea');
    if (!container) return;
    const letters = Array.from(container.querySelectorAll('.typed-letter'));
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
    reflowExistingLetters();
  }
}

// ============================================================================
// Presets
// ============================================================================
async function loadPreset(key) {
  const preset = presets[key];
  if (!preset) return;
  clearAll({ suppressWelcome: true });
  setTheme(preset.theme);
  setPattern(preset.pattern);
  setFont(preset.font);
  if (preset.align) {
    const alignSel = document.getElementById('alignSelect');
    if (alignSel) alignSel.value = preset.align;
    setAlign(preset.align);
  }
  const paletteSel = document.getElementById('paletteSelect');
  if (paletteSel) paletteSel.value = preset.palette;
  state.palette = preset.palette;
  state.keyToNote = buildKeyToNote(preset.palette);
  const soundSel = document.getElementById('soundSelect');
  if (soundSel) soundSel.value = preset.instrument;
  await ensureAudio();
  configureSynthForInstrument(preset.instrument);
  setPlayheadStyle(preset.playheadStyle);
  const playheadChipSet = document.querySelectorAll('[data-playhead]');
  playheadChipSet.forEach(c => c.setAttribute('aria-checked', c.dataset.playhead === preset.playheadStyle ? 'true' : 'false'));

  // Type it out with a tiny delay so it feels composed
  clearWelcomeText();
  const text = preset.text;
  let delay = 0;
  for (const ch of text) {
    setTimeout(() => {
      const k = ch === '\n' ? 'Enter' : ch === ' ' ? ' ' : ch;
      handleKeyDown({ key: k, preventDefault: () => {} });
    }, delay);
    delay += 60 + Math.random() * 40;
  }
  toast(`Typing “${preset.label}”…`);
}

// ============================================================================
// Storage
// ============================================================================
function persistToStorage() {
  if (!CONFIG.STORAGE.ENABLED) return;
  try {
    const data = {
      theme: state.theme,
      pattern: state.pattern,
      paperSize: state.paperSize,
      font: state.font,
      palette: state.palette,
      instrument: state.instrument,
      playheadStyle: state.playheadStyle,
      align: state.align,
      events: state.events,
      version: '3.0',
    };
    localStorage.setItem(CONFIG.STORAGE.KEY, JSON.stringify(data));
  } catch (_) {}
}

function restoreFromStorage() {
  if (!CONFIG.STORAGE.ENABLED) {
    try { localStorage.removeItem('music-letter-v1'); localStorage.removeItem('music-letter-v2'); } catch (_) {}
    return;
  }
  try {
    const raw = localStorage.getItem(CONFIG.STORAGE.KEY);
    if (!raw) return;
    const data = JSON.parse(raw);
    if (data.theme) { state.theme = data.theme; document.documentElement.setAttribute('data-theme', data.theme); updateSwatchSelection(data.theme); }
    if (data.pattern) setPattern(data.pattern);
    if (data.paperSize) { state.paperSize = data.paperSize; document.documentElement.setAttribute('data-paper-size', data.paperSize); const sel = document.getElementById('paperSizeSelect'); if (sel) sel.value = data.paperSize; }
    if (data.font) setFont(data.font);
    if (data.align) { state.align = data.align; document.documentElement.style.setProperty('--align', data.align); const as = document.getElementById('alignSelect'); if (as) as.value = data.align; }
    if (data.palette) { const ps = document.getElementById('paletteSelect'); if (ps) ps.value = data.palette; state.palette = data.palette; state.keyToNote = buildKeyToNote(data.palette); }
    if (data.instrument) { state.instrument = data.instrument; const ss = document.getElementById('soundSelect'); if (ss) ss.value = data.instrument; }
    if (data.playheadStyle) setPlayheadStyle(data.playheadStyle);
    if (Array.isArray(data.events)) {
      const container = document.getElementById('textArea');
      resetMeasurers();
      state.events = [];
      state.caretIndex = 0;
      for (const ev of data.events) {
        const pos = nextCaretPosition(container, ev.char);
        if (ev.char !== '\n') createLetterSpan(ev.char, container, pos.x, pos.y, false);
        recordEvent(ev.char, ev.note, pos);
      }
      state.caretIndex = state.events.length;
      if (data.events.length > 0) {
        clearWelcomeText();
        requestAnimationFrame(() => { reflowExistingLetters(); updateCaretFromIndex(); });
      }
    }
  } catch (_) {}
}

// ============================================================================
// Share-link encoding (URL hash)
// ============================================================================
function encodeStateToHash() {
  const data = {
    t: state.theme,
    p: state.pattern,
    ps: state.paperSize,
    f: state.font,
    pal: state.palette,
    i: state.instrument,
    ph: state.playheadStyle,
    a: state.align,
    text: state.events.map(e => e.char).join(''),
  };
  try {
    const b64 = btoa(unescape(encodeURIComponent(JSON.stringify(data))));
    return '#' + b64;
  } catch (_) { return ''; }
}

function copyShareLink() {
  const hash = encodeStateToHash();
  if (!hash) return;
  const url = window.location.origin + window.location.pathname + hash;
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(url).then(() => {
      toast('Share link copied to clipboard');
    }).catch(() => toast('Could not copy — URL bar has it'));
  } else {
    toast('Link generated');
  }
  try { history.replaceState(null, '', hash); } catch (_) {}
}

function decodeStateFromHash() {
  try {
    const hash = window.location.hash;
    if (!hash || hash.length < 2) return false;
    const raw = decodeURIComponent(escape(atob(hash.slice(1))));
    const data = JSON.parse(raw);
    if (data.t) setTheme(data.t);
    if (data.p) setPattern(data.p);
    if (data.ps) setPaperSize(data.ps);
    if (data.f) setFont(data.f);
    if (data.pal) { state.palette = data.pal; state.keyToNote = buildKeyToNote(data.pal); const ps = document.getElementById('paletteSelect'); if (ps) ps.value = data.pal; }
    if (data.i) { state.instrument = data.i; const ss = document.getElementById('soundSelect'); if (ss) ss.value = data.i; }
    if (data.ph) setPlayheadStyle(data.ph);
    if (data.a) { const as = document.getElementById('alignSelect'); if (as) as.value = data.a; setAlign(data.a); }
    if (typeof data.text === 'string' && data.text.length) {
      clearAll({ suppressWelcome: true });
      let d = 0;
      for (const ch of data.text) {
        setTimeout(() => handleKeyDown({ key: ch === '\n' ? 'Enter' : ch, preventDefault: () => {} }), d);
        d += 40;
      }
      return true;
    }
  } catch (_) {}
  return false;
}

// ============================================================================
// Visual flourishes
// ============================================================================
function emitSparkle(container, x, y) {
  if (!container) return;
  const n = 3 + Math.floor(Math.random() * 2);
  for (let i = 0; i < n; i++) {
    const s = document.createElement('span');
    s.className = 'note-sparkle';
    container.appendChild(s);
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
  const data = {
    theme: state.theme, pattern: state.pattern, paperSize: state.paperSize,
    align: state.align, font: state.font, palette: state.palette,
    playheadStyle: state.playheadStyle, soundPreset: state.instrument,
    volumeDb: CONFIG.AUDIO.MASTER_VOLUME, events: state.events,
    version: '3.0',
  };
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
      clearAll({ suppressWelcome: true });
      if (data.theme) setTheme(data.theme);
      if (data.pattern) setPattern(data.pattern);
      if (data.paperSize) setPaperSize(data.paperSize);
      if (data.font) setFont(data.font);
      if (data.align) { const as = document.getElementById('alignSelect'); if (as) as.value = data.align; setAlign(data.align); }
      if (data.palette) { const ps = document.getElementById('paletteSelect'); if (ps) ps.value = data.palette; state.palette = data.palette; state.keyToNote = buildKeyToNote(data.palette); }
      if (data.playheadStyle) setPlayheadStyle(data.playheadStyle);
      if (data.soundPreset) { state.instrument = data.soundPreset; const ss = document.getElementById('soundSelect'); if (ss) ss.value = data.soundPreset; try { ensureAudio().then(() => configureSynthForInstrument(data.soundPreset)); } catch (_) {} }
      const container = document.getElementById('textArea');
      if (nextCaretPosition.measurer) { nextCaretPosition.measurer.remove(); nextCaretPosition.measurer = null; }
      state.events = [];
      for (const e of (data.events || [])) {
        const pos = nextCaretPosition(container, e.char);
        if (e.char !== '\n') createLetterSpan(e.char, container, pos.x, pos.y, false);
        recordEvent(e.char, e.note, pos);
      }
      try { reflowExistingLetters(); } catch (_) {}
      persistToStorage();
      toast('Score loaded');
    } catch (_) { toast('Could not read that file'); }
    ev.target.value = '';
  };
  reader.readAsText(file);
}

async function exportAsWav() {
  try {
    if (!state.events.length) return toast('Nothing to export yet');
    const relStart = state.events[0].time;
    const rel = state.events.map(e => ({ t: Math.max(0, e.time - relStart), note: e.note })).filter(e => e.note);
    if (!rel.length) return toast('No notes to export');
    const totalDur = rel[rel.length - 1].t + 0.8;
    const buffer = await Tone.Offline(({ transport }) => {
      const reverb = new Tone.Reverb({ decay: 1.6, wet: 0.2 }).toDestination();
      const delay = new Tone.FeedbackDelay({ delayTime: 0.15, feedback: 0.15, wet: 0.12 }).connect(reverb);
      const synth = buildOfflineSynth(state.instrument).connect(delay);
      const part = new Tone.Part((time, v) => synth.triggerAttackRelease(v.note, 0.22, time), rel.map(r => [r.t, { note: r.note }]));
      part.start(0);
      transport.start();
    }, totalDur);
    const wav = toneAudioBufferToWav(buffer);
    downloadBlob(new Blob([wav], { type: 'audio/wav' }), 'music-letter.wav');
    toast('WAV saved');
  } catch (e) { console.error(e); toast('WAV export failed'); }
}

function buildOfflineSynth(preset) {
  switch (preset) {
    case 'triangle_ambient': return new Tone.PolySynth(Tone.Synth, { oscillator: { type: 'triangle' }, envelope: { attack: 0.02, decay: 0.3, sustain: 0.15, release: 1.2 } });
    case 'chime_fm': return new Tone.PolySynth(Tone.FMSynth, { modulationIndex: 10, harmonicity: 2.5, envelope: { attack: 0.005, decay: 0.3, sustain: 0.0, release: 1.2 } });
    case 'pluck': return new Tone.PolySynth(Tone.PluckSynth, {});
    case 'saw_pad': return new Tone.PolySynth(Tone.Synth, { oscillator: { type: 'sawtooth' }, envelope: { attack: 0.03, decay: 0.4, sustain: 0.2, release: 1.5 } });
    case 'epiano': return new Tone.PolySynth(Tone.AMSynth, { harmonicity: 1, modulationIndex: 2, oscillator: { type: 'sine' } });
    case 'bell': return new Tone.PolySynth(Tone.MetalSynth, { frequency: 200, envelope: { attack: 0.001, decay: 1.4, release: 2 }, harmonicity: 5.1, modulationIndex: 32, resonance: 400, octaves: 1.5 });
    case 'music_box': return new Tone.PolySynth(Tone.FMSynth, { modulationIndex: 4.5, harmonicity: 3.1, envelope: { attack: 0.003, decay: 0.7, sustain: 0, release: 1.2 } });
    case 'felt_piano': return new Tone.PolySynth(Tone.Synth, { oscillator: { type: 'triangle' }, envelope: { attack: 0.012, decay: 0.6, sustain: 0.1, release: 1.1 } });
    case 'sine_soft':
    default: return new Tone.PolySynth(Tone.Synth, { oscillator: { type: 'sine' }, envelope: { attack: 0.005, decay: 0.2, sustain: 0.1, release: 0.5 } });
  }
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
      let sample = Math.max(-1, Math.min(1, channels[c][i]));
      view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7FFF, true);
      offset += 2;
    }
  }
  return buffer;
}

function writeString(view, offset, str) { for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i)); }

async function exportAsMp3() {
  try {
    if (!state.events.length) return toast('Nothing to export yet');
    const relStart = state.events[0].time;
    const rel = state.events.map(e => ({ t: Math.max(0, e.time - relStart), note: e.note, char: e.char })).filter(e => e.note);
    if (!rel.length) return toast('No notes to export');
    const totalDur = rel[rel.length - 1].t + 0.8;
    const offlineBuffer = await Tone.Offline(({ transport }) => {
      const reverb = new Tone.Reverb({ decay: 1.6, wet: 0.2 }).toDestination();
      const delay = new Tone.FeedbackDelay({ delayTime: 0.15, feedback: 0.15, wet: 0.12 }).connect(reverb);
      const synth = buildOfflineSynth(state.instrument).connect(delay);
      const part = new Tone.Part((time, v) => synth.triggerAttackRelease(v.note, 0.22, time), rel.map(r => [r.t, { note: r.note }]));
      part.start(0);
      transport.start();
    }, totalDur);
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
      const mp3buf = mp3Encoder.encodeBuffer(leftChunk, rightChunk);
      if (mp3buf.length > 0) mp3Data.push(mp3buf);
    }
    const encEnd = mp3Encoder.flush();
    if (encEnd.length > 0) mp3Data.push(encEnd);
    const mp3Blob = new Blob(mp3Data, { type: 'audio/mpeg' });
    const plainText = state.events.map(e => e.char).join('');
    const arrayBuffer = await mp3Blob.arrayBuffer();
    const writer = new ID3Writer(arrayBuffer);
    writer.setFrame('TIT2', 'Music Letter — Composition')
      .setFrame('TPE1', ['Music Letter'])
      .setFrame('USLT', { description: '', lyrics: plainText });
    writer.addTag();
    downloadBlob(writer.getBlob(), 'music-letter.mp3');
    toast('MP3 saved');
  } catch (e) { console.error(e); toast('MP3 export failed'); }
}

function floatTo16(f32arr) {
  const len = f32arr.length;
  const i16 = new Int16Array(len);
  for (let i = 0; i < len; i++) {
    let s = Math.max(-1, Math.min(1, f32arr[i]));
    i16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return i16;
}

function exportAsLrc() {
  if (!state.events.length) return toast('Nothing to export yet');
  const relStart = state.events[0].time;
  const lines = [];
  let curChars = [], curTimes = [];
  for (const e of state.events) {
    if (e.char === '\n') {
      if (curChars.length) lines.push({ text: curChars.join(''), t: curTimes[0] ?? 0 });
      curChars = []; curTimes = [];
      continue;
    }
    curChars.push(e.char);
    curTimes.push(Math.max(0, e.time - relStart));
  }
  if (curChars.length) lines.push({ text: curChars.join(''), t: curTimes[0] ?? 0 });
  const toTag = (sec) => {
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    const cs = Math.floor((sec - Math.floor(sec)) * 100);
    return `[${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}.${String(cs).padStart(2,'0')}]`;
  };
  let lrc = `[ti:Music Letter]\n[ar:Music Letter]\n[by:Music Letter]\n`;
  for (const line of lines) lrc += `${toTag(line.t || 0)}${line.text.replace(/\r?\n/g,'')}\n`;
  downloadBlob(new Blob([lrc], { type: 'text/plain;charset=utf-8' }), 'music-letter.lrc');
  toast('Lyrics saved');
}

async function exportAsPng() {
  try {
    const paper = document.querySelector('.letter-sheet__paper');
    if (!paper) return;
    // Use a basic SVG foreignObject render as a lightweight fallback
    const rect = paper.getBoundingClientRect();
    const cssText = document.querySelector('link[rel="stylesheet"]')?.href;
    const xml = new XMLSerializer().serializeToString(paper);
    const svg = `
      <svg xmlns="http://www.w3.org/2000/svg" width="${Math.round(rect.width)}" height="${Math.round(rect.height)}">
        <foreignObject width="100%" height="100%">
          <div xmlns="http://www.w3.org/1999/xhtml" style="width:${rect.width}px;height:${rect.height}px;">${xml}</div>
        </foreignObject>
      </svg>`;
    const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = rect.width * 2; canvas.height = rect.height * 2;
      const ctx = canvas.getContext('2d');
      ctx.scale(2, 2);
      ctx.drawImage(img, 0, 0);
      canvas.toBlob(b => { downloadBlob(b, 'music-letter.png'); toast('Snapshot saved'); });
      URL.revokeObjectURL(url);
    };
    img.onerror = () => { URL.revokeObjectURL(url); toast('Could not render snapshot'); };
    img.src = url;
  } catch (_) { toast('Snapshot failed'); }
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  URL.revokeObjectURL(url);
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
    <span class="toast__label">${message}</span>`;
  host.appendChild(t);
  setTimeout(() => { t.classList.add('toast--leave'); setTimeout(() => t.remove(), 240); }, 2400);
}

function showError(message, duration = 4000) {
  const notification = document.getElementById('errorNotification');
  const messageEl = document.getElementById('errorMessage');
  const dismissBtn = document.getElementById('dismissError');
  if (!notification || !messageEl) return;
  messageEl.textContent = message;
  notification.style.display = 'flex';
  const timeoutId = setTimeout(hideError, duration);
  const handle = () => { clearTimeout(timeoutId); hideError(); dismissBtn.removeEventListener('click', handle); };
  dismissBtn.addEventListener('click', handle);
}
function hideError() { const n = document.getElementById('errorNotification'); if (n) n.style.display = 'none'; }
function hideLoadingIndicator() { const l = document.getElementById('loadingIndicator'); if (l) { l.classList.add('hidden'); setTimeout(() => l.style.display = 'none', 300); } }

function setOpenComposer(open) {
  const c = document.getElementById('controls');
  const s = document.getElementById('scrim');
  if (c) { c.classList.toggle('is-open', open); c.setAttribute('aria-hidden', String(!open)); }
  if (s) s.classList.toggle('is-open', open);
  const toggleBtn = document.getElementById('controlsToggle');
  if (toggleBtn) toggleBtn.setAttribute('aria-expanded', String(open));
}
function setOpenPresets(open) {
  const m = document.getElementById('presetsMenu');
  if (m) { m.classList.toggle('is-open', open); m.setAttribute('aria-hidden', String(!open)); }
}
function setOpenHelp(open) {
  const h = document.getElementById('helpOverlay');
  const s = document.getElementById('scrim');
  if (h) { h.classList.toggle('is-open', open); h.setAttribute('aria-hidden', String(!open)); }
  if (s) s.classList.toggle('is-open', open);
}

function bindTabs() {
  const tabs = document.querySelectorAll('.composer__tab');
  const panes = document.querySelectorAll('.composer__pane');
  tabs.forEach(t => {
    t.addEventListener('click', () => {
      tabs.forEach(x => { x.classList.toggle('is-active', x === t); x.setAttribute('aria-selected', x === t ? 'true' : 'false'); });
      panes.forEach(p => p.classList.toggle('is-active', p.dataset.pane === t.dataset.tab));
    });
  });
}

function bindRanges() {
  const vol = document.getElementById('volumeRange');
  if (vol) {
    const updateVol = () => {
      const v = parseFloat(vol.value);
      setMasterVolumeDb(v);
      const pct = ((v - vol.min) / (vol.max - vol.min)) * 100;
      vol.style.setProperty('--range-pct', `${pct}%`);
    };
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
      rev.style.setProperty('--range-pct', `${v}%`);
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
      const pct = ((v - el.min) / (el.max - el.min)) * 100;
      el.style.setProperty('--range-pct', `${pct}%`);
    };
    el.addEventListener('input', updateEl);
    updateEl();
  }
  const tim = document.getElementById('timingRange');
  if (tim) {
    const updateTim = () => {
      const factor = parseFloat(tim.value);
      playbackTuning.minTimeBetweenNotes = 0.08 * factor;
      playbackTuning.maxTimeBetweenNotes = 2.0 * factor;
      const label = document.getElementById('timingValue');
      if (label) label.textContent = `${factor.toFixed(1)}×`;
      const tempoLabel = document.getElementById('tempoLabel');
      if (tempoLabel) tempoLabel.textContent = String(Math.round(96 / factor));
      const pct = ((factor - tim.min) / (tim.max - tim.min)) * 100;
      tim.style.setProperty('--range-pct', `${pct}%`);
    };
    tim.addEventListener('input', updateTim);
    updateTim();
  }
}

function bindChips() {
  // Patterns
  document.querySelectorAll('.chip[data-pattern]').forEach(chip => {
    chip.addEventListener('click', () => { setPattern(chip.dataset.pattern); });
  });
  // Playheads
  document.querySelectorAll('.chip[data-playhead]').forEach(chip => {
    chip.addEventListener('click', () => { setPlayheadStyle(chip.dataset.playhead); });
  });
  // Swatches
  document.querySelectorAll('.swatch[data-theme]').forEach(sw => {
    sw.addEventListener('click', () => { setTheme(sw.dataset.theme); });
  });
}

function bindFontPicker() {
  const fontPicker = document.getElementById('fontPicker');
  const fontPickerBtn = document.getElementById('fontPickerBtn');
  const fontPickerList = document.getElementById('fontPickerList');
  if (!fontPicker || !fontPickerBtn || !fontPickerList) return;
  const setOpen = (open) => {
    fontPickerList.classList.toggle('open', open);
    fontPickerBtn.setAttribute('aria-expanded', String(open));
  };
  fontPickerBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    setOpen(!fontPickerList.classList.contains('open'));
    if (fontPickerList.classList.contains('open')) fontPickerList.focus();
  });
  fontPickerList.addEventListener('click', (e) => {
    const li = e.target.closest('li[data-font]');
    if (!li) return;
    const font = li.getAttribute('data-font');
    if (font) setFont(font);
    setOpen(false);
    e.stopPropagation();
  });
  document.addEventListener('click', () => setOpen(false));
}

// ============================================================================
// Init
// ============================================================================
function init() {
  try {
    setTimeout(hideLoadingIndicator, 700);

    // Defaults
    document.documentElement.setAttribute('data-theme', 'sonnet');
    document.documentElement.setAttribute('data-pattern', 'plain');
    document.documentElement.setAttribute('data-paper-size', 'letter');
    state.keyToNote = buildKeyToNote('majorC');

    const sheet = document.getElementById('letterSheet');
    const mobileInput = document.getElementById('mobileInput');

    const isMobile = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent)
                     || ('ontouchstart' in window) || navigator.maxTouchPoints > 0;

    if (isMobile && mobileInput) {
      mobileInput.addEventListener('input', handleMobileInput);
      mobileInput.addEventListener('keydown', handleKeyDown);
      sheet.addEventListener('touchstart', (e) => {
        e.preventDefault();
        if (state.welcomeShown) clearWelcomeText();
        mobileInput.focus();
      });
      sheet.addEventListener('pointerdown', () => {
        if (state.welcomeShown) clearWelcomeText();
        mobileInput.focus();
      });
    } else {
      sheet.addEventListener('keydown', handleKeyDown);
      sheet.addEventListener('pointerdown', (e) => {
        if (e.target.closest('.chip-btn, .swatch, .chip, button, .icon-btn, select, .picker-list')) return;
        if (state.welcomeShown && !e.target.closest('.welcome')) clearWelcomeText();
        sheet.focus();
        // Place caret at clicked position when there's content
        if (state.events.length > 0 && e.target.closest('.letter-sheet__paper')) {
          placeCaretFromClick(e.clientX, e.clientY);
        }
      });
      setTimeout(() => sheet.focus(), 0);
    }

    document.addEventListener('keydown', (e) => {
      // Global hotkeys only when not inside form controls
      const tag = (e.target?.tagName || '').toLowerCase();
      const isInInput = tag === 'input' || tag === 'select' || tag === 'textarea' || e.target?.isContentEditable;
      if (isInInput) return;
      if (e.key === 'Escape') {
        setOpenComposer(false);
        setOpenHelp(false);
        setOpenPresets(false);
      }
      if (e.key === '?' && !e.metaKey && !e.ctrlKey) { e.preventDefault(); setOpenHelp(true); }
      // Only intercept letters if the letter sheet isn't already handling them
    });

    // Masthead buttons
    document.getElementById('helpBtn')?.addEventListener('click', () => setOpenHelp(true));
    document.getElementById('helpClose')?.addEventListener('click', () => setOpenHelp(false));
    document.getElementById('shareBtn')?.addEventListener('click', copyShareLink);

    document.getElementById('presetsBtn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      const menu = document.getElementById('presetsMenu');
      setOpenPresets(!menu.classList.contains('is-open'));
    });
    document.addEventListener('click', (e) => {
      if (!e.target.closest('#presetsMenu') && !e.target.closest('#presetsBtn')) setOpenPresets(false);
    });
    document.querySelectorAll('[data-preset]').forEach(btn => {
      btn.addEventListener('click', () => {
        const k = btn.dataset.preset;
        if (k === 'clear') { setOpenPresets(false); clearAll(); return; }
        setOpenPresets(false);
        loadPreset(k);
      });
    });
    document.getElementById('presetsClear')?.addEventListener('click', () => { setOpenPresets(false); clearAll(); });

    // Welcome overlay actions
    document.getElementById('welcomeBegin')?.addEventListener('click', () => {
      clearWelcomeText();
      sheet.focus();
    });

    // Composer open/close
    const composerToggle = document.getElementById('controlsToggle');
    const composerClose = document.getElementById('composerClose');
    composerToggle?.addEventListener('click', (e) => {
      e.stopPropagation();
      const open = document.getElementById('controls').classList.contains('is-open');
      setOpenComposer(!open);
    });
    composerClose?.addEventListener('click', () => setOpenComposer(false));
    document.getElementById('scrim')?.addEventListener('click', () => {
      setOpenComposer(false);
      setOpenHelp(false);
    });

    // Transport
    document.getElementById('playBtn')?.addEventListener('click', async () => {
      try {
        if (state.playback.isPlaying) stopPlayback();
        else await playSequence();
      } catch (e) { console.error(e); showError('Playback failed. Please try again.'); }
    });
    document.getElementById('clearBtn')?.addEventListener('click', () => clearAll());
    document.getElementById('undoBtn')?.addEventListener('click', () => deleteLast());

    // Form controls
    document.getElementById('alignSelect')?.addEventListener('change', (e) => setAlign(e.target.value));
    document.getElementById('paperSizeSelect')?.addEventListener('change', (e) => setPaperSize(e.target.value));
    document.getElementById('paletteSelect')?.addEventListener('change', (e) => {
      state.palette = e.target.value;
      state.keyToNote = buildKeyToNote(e.target.value);
      persistToStorage();
    });
    document.getElementById('soundSelect')?.addEventListener('change', (e) => {
      state.instrument = e.target.value;
      ensureAudio().then(() => configureSynthForInstrument(e.target.value)).catch(() => {});
      persistToStorage();
    });
    document.getElementById('ambientToggle')?.addEventListener('change', async (e) => {
      if (e.target.checked) { await ensureAudio(); startAmbientPad(); }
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

    // Font picker
    bindFontPicker();
    bindTabs();
    bindChips();
    bindRanges();

    // Physics
    initPhysics();
    let lastResizeW = window.innerWidth;
    let resizeTimer = null;
    window.addEventListener('resize', () => {
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        buildGroundBodies();
        if (Math.abs(window.innerWidth - lastResizeW) > 1) {
          lastResizeW = window.innerWidth;
          resetMeasurers();
          reflowExistingLetters();
          updateCaretFromIndex();
        }
      }, 110);
    });

    // Restore state from storage or URL hash
    try { restoreFromStorage(); } catch (_) {}
    try {
      if (window.location.hash && window.location.hash.length > 1) {
        const restored = decodeStateFromHash();
        if (restored) clearWelcomeText();
      }
    } catch (_) {}

    const targetFont = state.font || 'Pacifico';

    // Apply font immediately with current metrics, then reflow when font loads
    if (state.events.length === 0) {
      setFont(targetFont);
      setPlayheadStyle(state.playheadStyle || 'kitten');
      showWelcomeText();
    } else {
      setFont(targetFont);
      setPlayheadStyle(state.playheadStyle || 'kitten');
      clearWelcomeText();
    }

    const container = document.getElementById('textArea');
    if (container) initializeCursor(container);
    updateEmptyFlag();

    // After fonts settle, do one more global reflow so positions are pixel-accurate
    ensureFontReady(targetFont).then(() => {
      resetMeasurers();
      reflowExistingLetters();
      if (container) {
        calculateCursorFromLetterPositions(container);
        updateCursorPosition(container);
      }
    });

    // Sync UI to state
    const themeSwatches = document.querySelectorAll('.swatch[data-theme]');
    themeSwatches.forEach(s => s.setAttribute('aria-checked', s.dataset.theme === state.theme ? 'true' : 'false'));
    const patternChips = document.querySelectorAll('.chip[data-pattern]');
    patternChips.forEach(c => c.setAttribute('aria-checked', c.dataset.pattern === state.pattern ? 'true' : 'false'));

    updateCharCount();
    startPerformanceMonitoring();

    // Small welcome nudge: subtle breathing animation for play button
    gsap.fromTo('.transport__play', { scale: 0.94, opacity: 0.5 }, { scale: 1, opacity: 1, duration: 0.8, ease: 'power3.out' });
  } catch (error) {
    console.error(error);
    showError('Application failed to initialize. Please refresh the page.');
  }
}

const PerformanceMonitor = {
  frameCount: 0,
  lastTime: performance.now(),
  fps: 60,
  update() {
    const now = performance.now();
    const delta = now - this.lastTime;
    this.frameCount++;
    if (delta >= 1000) {
      this.fps = (this.frameCount * 1000) / delta;
      this.frameCount = 0;
      this.lastTime = now;
      if (this.fps < 30) CONFIG.PERFORMANCE.MAX_TRAIL_DOTS = Math.max(20, CONFIG.PERFORMANCE.MAX_TRAIL_DOTS - 5);
      else if (this.fps > 55) CONFIG.PERFORMANCE.MAX_TRAIL_DOTS = Math.min(60, CONFIG.PERFORMANCE.MAX_TRAIL_DOTS + 2);
    }
  },
};
function startPerformanceMonitoring() {
  function frame() { PerformanceMonitor.update(); requestAnimationFrame(frame); }
  requestAnimationFrame(frame);
}

window.addEventListener('DOMContentLoaded', init);
