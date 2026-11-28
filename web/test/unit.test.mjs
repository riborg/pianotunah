// Unit tests for tuning theory and signal processing. Run with: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeTargets, temperamentOffsets, partialFreq, centsBetween, noteName,
  migrateSettings, recommendedOverpull, octaveStretch, bOutliers, intervalBeat, DEFAULT_SETTINGS,
} from '../static/js/theory.js';
import { Analyzer, steady, BeatMeter, partialMedians } from '../static/js/dsp.js';
import { wavBlob, inputIsStale, defaultGroup, RestartBudget } from '../static/js/mic.js';
import { Saver } from '../static/js/saver.js';
import { TonePlayer } from '../static/js/tone.js';
import { fmtC, parseNum } from '../static/js/format.js';
import { newRun, nextPending, handled, wrongKey } from '../static/js/survey.js';
import { buildOrder, nextPos, prevPos, clampPos, taskAt, progress, newConfirm, confirmReading, checkRows, tunedBefore, unisonAdvice } from '../static/js/order.js';

const SR = 48000;
const N = 32768;
const T = computeTargets(DEFAULT_SETTINGS);

// Seeded noise so the tests are deterministic.
let seed = 1;
const noise = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648 - 0.5) * 0.01;

// Synthetic tone with inharmonicity B; the fundamental damped in the bass as on a piano.
const tone = (k, detune = 0, B = T.B[k]) => toneFor(T, k, detune, B);

function toneFor(t, k, detune = 0, B = t.B[k]) {
  const f0 = (t.freq[k] * 2 ** (detune / 1200)) / Math.sqrt(1 + B);
  const buf = new Float32Array(N);
  for (let p = 1; p <= 16; p++) {
    const f = p * f0 * Math.sqrt(1 + B * p * p);
    if (f > SR / 2.2) break;
    const a = (k < 20 && p === 1 ? 0.05 : 1) / p ** 0.8;
    for (let i = 0; i < N; i++) buf[i] += a * Math.sin((2 * Math.PI * f * i) / SR + p);
  }
  for (let i = 0; i < N; i++) buf[i] += noise();
  return buf;
}

const analyse = (buf) => {
  const A = new Analyzer(SR);
  A.load(buf);
  return A;
};

test('temperaments: Werckmeister III against published values (A = 0)', () => {
  const w = temperamentOffsets('werckmeister3').map((x) => Math.round(x * 10) / 10);
  assert.deepEqual(w, [11.7, 2, 3.9, 5.9, 2, 9.8, 0, 7.8, 3.9, 0, 7.8, 3.9]);
});

test('equal temperament without stretch gives exact 12-TET', () => {
  const t = computeTargets({ ...DEFAULT_SETTINGS, stretch: 'none' });
  assert.ok(Math.abs(t.freq[49] - 440) < 1e-9);
  assert.ok(Math.abs(t.freq[1] - 27.5) < 1e-9);
});

test('stretch: bass lower, treble higher, more for smaller pianos', () => {
  const small = computeTargets({ ...DEFAULT_SETTINGS, sizeCm: 100 });
  const grand = computeTargets({ ...DEFAULT_SETTINGS, pianoKind: 'grand', sizeCm: 274 });
  assert.ok(small.cents[1] < grand.cents[1] && grand.cents[1] < 0);
  assert.ok(small.cents[88] > grand.cents[88] && grand.cents[88] > 0);
});

// B measured on a 120 cm upright (Jehle): with 4:2 octaves all the way up,
// A7 came out at +57 cents.
test('stretch: treble octaves move to 2:1 by C8 and rise smoothly', () => {
  const measured = { 1: 5.62e-4, 13: 2.26e-4, 25: 1.87e-4, 37: 3.28e-4, 49: 7.9e-4, 61: 2.41e-3, 73: 4.85e-3, 85: 9.96e-3 };
  const t = computeTargets(DEFAULT_SETTINGS, measured);
  const S = t.stretch;
  assert.ok(Math.abs(S[88] - S[76] - octaveStretch(t.B[76], t.B[88], '2:1')) < 0.5);
  assert.ok(Math.abs(S[64] - S[52] - octaveStretch(t.B[52], t.B[64], '4:2')) < 0.5);
  for (let k = 50; k <= 88; k++) assert.ok(S[k] > S[k - 1], `stretch rises at key ${k}`);
  assert.ok(S[85] > 25 && S[85] < 40, `A7 at ${S[85].toFixed(1)} cents`);
});

test('stretch: no step where the octave type changes', () => {
  // Normal: 4:2 in the middle, 6:3 in the bass. Each semitone should be close
  // to its neighbours, also at A3, A2 and A1.
  const S = computeTargets(DEFAULT_SETTINGS).stretch;
  for (let k = 3; k <= 87; k++) {
    const irregular = S[k] - S[k - 1] - (S[k - 1] - S[k - 2] + S[k + 1] - S[k]) / 2;
    assert.ok(Math.abs(irregular) < 0.2, `semitone up to key ${k} is off by ${irregular.toFixed(2)} cents`);
  }
});

test('stretch: breaks in B do not make steps between neighbouring keys', () => {
  // B from the model on every key, ×2.4 from E3 (wound to plain strings) and
  // ×1.8 from E5, as measured on a 120 cm upright.
  const model = computeTargets(DEFAULT_SETTINGS).B;
  const measured = {};
  for (let k = 1; k <= 88; k++) measured[k] = model[k] * (k >= 56 ? 2.4 * 1.8 : k >= 32 ? 2.4 : 1);
  const S = computeTargets(DEFAULT_SETTINGS, measured).stretch;
  for (let k = 3; k <= 87; k++) {
    const irregular = S[k] - S[k - 1] - (S[k - 1] - S[k - 2] + S[k + 1] - S[k]) / 2;
    assert.ok(Math.abs(irregular) < 1, `semitone up to key ${k} is off by ${irregular.toFixed(2)} cents`);
  }
});

test('a measured B far from both sides is left out, a break is kept', () => {
  // Measured on a 120 cm upright: B♭1 (14) eight times its neighbours, and
  // the break between E♭3 (31) and E3 (32).
  const measured = { 12: 2.51e-4, 13: 2.26e-4, 14: 1.86e-3, 15: 2.48e-4, 16: 2.41e-4, 29: 1.92e-4, 30: 1.92e-4, 31: 1.78e-4, 32: 4.33e-4, 33: 4.13e-4, 34: 3.8e-4 };
  assert.deepEqual([...bOutliers(measured)], [14]);
  const t = computeTargets(DEFAULT_SETTINGS, measured);
  assert.ok(t.B[14] > 2e-4 && t.B[14] < 2.6e-4, `B♭1 interpolated to ${t.B[14]}`);
  assert.deepEqual([...bOutliers({ 1: 5.6e-4, 13: 2.3e-4, 25: 1.9e-4, 37: 3.3e-4 })], []); // All A: not judged
});

test('old instrument choices are migrated', () => {
  assert.deepEqual(migrateSettings({ pianoType: 'old85' }), { pianoKind: 'upright', sizeCm: 120, keyCount: 85 });
});

test('recommended overpull: none for small deviations, 25% when flat', () => {
  assert.equal(recommendedOverpull(-5), 0);
  assert.equal(recommendedOverpull(15), 0);
  assert.equal(recommendedOverpull(-15.7), 25); // 436 Hz against 440 Hz
});

test('beats: equal temperament without inharmonicity gives the textbook rates', () => {
  const t = computeTargets({ ...DEFAULT_SETTINGS, stretch: 'none' });
  t.B.fill(0);
  const near = (lo, hi, want) => assert.ok(Math.abs(intervalBeat(t, lo, hi) - want) < 0.01, `${lo}–${hi}: ${intervalBeat(t, lo, hi)}`);
  near(33, 37, 6.93); // F3–A3, major third, wide
  near(33, 40, -0.59); // F3–C4, fifth, narrow
  near(37, 42, 0.99); // A3–D4, fourth, wide
  near(37, 49, 0); // A3–A4, octave
  assert.ok(Math.abs(intervalBeat(t, 33, 49) - intervalBeat(t, 33, 37)) < 0.01); // M10 = M3 with pure partials
});

test('beats: a stretched octave beats at 2:1 and is beatless at its own type', () => {
  const t = computeTargets({ ...DEFAULT_SETTINGS, stretch: 'custom', midOctave: '4:2' });
  assert.ok(Math.abs(intervalBeat(t, 37, 49, [4, 2])) < 0.01);
  assert.ok(intervalBeat(t, 37, 49) > 0.1); // wider than 2:1
});

test('key detection on all 88 keys, two piano sizes, in tune and 20 cents flat', () => {
  for (const settings of [DEFAULT_SETTINGS, { ...DEFAULT_SETTINGS, sizeCm: 100 }]) {
    const t = computeTargets(settings);
    for (let k = 1; k <= 88; k++) {
      for (const det of [0, -20]) {
        const A = analyse(toneFor(t, k, det));
        assert.equal(noteName(A.detectKey(t).key), noteName(k), `${noteName(k)} ${det} cent`);
      }
    }
  }
});

test('B♭0 with a strong 5th partial is not taken for D3', () => {
  // Peaks (Hz, amplitude) of B♭0 recorded with a laptop microphone, where
  // detection picked D3, the key 28 semitones up.
  const peaks = [
    [84.72, 0.0048], [113.38, 0.0061], [141.59, 0.0062], [171.19, 0.0015], [200.06, 0.00083],
    [230.4, 0.00061], [260.12, 0.00058], [290.83, 0.0017], [321.41, 0.0021], [352.63, 0.0057],
    [384.16, 0.0021], [416.63, 0.00062], [449.45, 0.0022], [482.87, 0.00039], [517.07, 0.00015],
    [550.53, 0.00027], [586.02, 0.0015], [621.2, 0.0018], [658.2, 0.0004], [694.64, 0.0013],
    [737.03, 0.00036], [800.93, 0.00015], [809.39, 0.00012], [833.6, 0.00017], [865.89, 0.00015],
    [889.36, 0.00013], [899.36, 0.00027], [931.1, 0.00025], [972.54, 0.00049], [1015.1, 0.00044],
    [1033.25, 0.00026], [1058.33, 0.00023], [1102.12, 0.00034], [1147.54, 0.00028], [1192.89, 8.9e-05],
    [1244.48, 4.6e-05], [1279.09, 6.6e-05], [1286.27, 7.9e-05], [1334.49, 3.2e-05], [1353.75, 6.2e-05],
    [1383.18, 0.00013], [1433.78, 9.1e-05], [1485.37, 2.2e-05], [1547.12, 1.6e-05], [1590.2, 1.3e-05],
    [1698.11, 1.3e-05],
  ];
  const sr = 44100;
  const buf = new Float32Array(N);
  peaks.forEach(([f, a], j) => {
    for (let i = 0; i < N; i++) buf[i] += a * Math.sin((2 * Math.PI * f * i) / sr + j);
  });
  for (let i = 0; i < N; i++) buf[i] += noise() * 0.16;
  const A = new Analyzer(sr);
  A.load(buf);
  assert.equal(noteName(A.detectKey(T).key), 'B♭0');
});

test('a key far from its target is found where it was last measured', () => {
  // A4 60 cents flat sounds where A♭4 is 40 cents sharp.
  const A = analyse(tone(49, -60));
  assert.equal(noteName(A.detectKey(T).key), 'A♭4');
  const heard = new Float64Array(89).fill(NaN);
  heard[49] = -58;
  const d = A.detectKey(T, 0, 88, heard);
  assert.equal(noteName(d.key), 'A4');
  assert.equal(d.shift, -58);
  // Back near its target, the key is found there again.
  assert.equal(noteName(analyse(tone(49, -5)).detectKey(T, 0, 88, heard).key), 'A4');
});

test('partial measured to a hundredth of a cent', () => {
  for (const [k, n, det] of [[49, 1, 3], [13, 6, -7.5], [25, 4, 1.2], [76, 1, -2]]) {
    const target = partialFreq(T.freq[k], T.B[k], n);
    const m = analyse(tone(k, det)).measure(target, 150, 8);
    assert.ok(Math.abs(centsBetween(m.freq, target) - det) < 0.05, `${noteName(k)}`);
  }
});

test('badly flat note is found with a wide window', () => {
  const target = T.freq[49];
  const m = analyse(tone(49, -140)).measure(target, 150, 8);
  assert.ok(Math.abs(centsBetween(m.freq, target) + 140) < 0.1);
});

test('inharmonicity is estimated from the partials', () => {
  for (const [k, B] of [[13, 0.0003], [49, 0.0004], [76, 0.003]]) {
    const r = analyse(tone(k, 0, B)).inharmonicity(T.freq[k], T.B[k]);
    assert.ok(Math.abs(r.B / B - 1) < 0.02, `${noteName(k)}: ${r.B}`);
  }
});

test('survey run: ends when every planned key is measured or skipped', () => {
  const run = newRun('quick', 88, () => true); // earlier surveys do not count for the quick plan
  const seen = [];
  for (let k = nextPending(run, 'quick', 88, 0); k; k = nextPending(run, 'quick', 88, k)) {
    seen.push(k);
    (k === 37 ? run.skipped : run.done).add(k);
  }
  assert.deepEqual(seen, [1, 13, 25, 37, 49, 61, 73, 85]);
  assert.ok(handled(run, 37) && run.skipped.size === 1);
});

test('survey run: a full survey resumes, wraps around and starts over when complete', () => {
  const surveyed = (k) => k <= 10 || k === 50;
  const run = newRun('full', 88, surveyed);
  assert.equal(nextPending(run, 'full', 88, 0), 11);
  assert.equal(nextPending(run, 'full', 88, 49), 51);
  assert.equal(nextPending(run, 'full', 88, 88), 11);
  assert.equal(newRun('full', 88, () => true).done.size, 0);
});

test('survey: wrong key is recognised, a flat piano is not', () => {
  const clear = (key) => ({ key, score: 20, margin: 10 });
  const T2 = computeTargets(DEFAULT_SETTINGS);
  // A3 struck when A2 is asked for: detection hears A3.
  const heard = analyse(toneFor(T2, 37)).detectKey(T2);
  assert.equal(wrongKey(heard, 25, -5, NaN), 37);
  // B♭4 instead of A4 on a piano that is otherwise in tune.
  assert.equal(wrongKey(clear(50), 49, 100, 0), 50);
  // B♭4 again, but detection is unsure: the pitch alone gives it away.
  assert.equal(wrongKey(null, 49, 100, 0), -1);
  // A4 on a piano 80 cents flat: detection picks A♭4, the other keys lay as low.
  assert.equal(wrongKey(clear(48), 49, -80, -75), 0);
  // First key of a run on a flat piano: no reference yet, so a neighbour is accepted.
  assert.equal(wrongKey(clear(48), 49, -80, NaN), 0);
  assert.equal(wrongKey(clear(49), 49, 0, 0), 0);
  // A2 still ringing when A3 is struck.
  assert.equal(wrongKey(clear(25), 37, 0, 0, new Set([25])), 0);
});

const pitched = (t) => ['middle', 'one', 'pair'].includes(t.what); // the task that sets the key's pitch

test('tuning order: every key is tuned once, the temperament covers F3–E4', () => {
  for (const [top, dsu] of [[85, false], [88, false], [85, true], [88, true]]) {
    const order = buildOrder({ top, twoStringsTo: 32, oneStringTo: 8, dsu });
    const tuned = order.filter((s) => s.id !== 'raise').flatMap((s) => s.tasks).filter(pitched).map((t) => t.k);
    assert.deepEqual([...tuned].sort((a, b) => a - b), Array.from({ length: top }, (_, i) => i + 1));
    const temper = order.find((s) => s.id === 'temperament').tasks.map((t) => t.k);
    assert.deepEqual([...temper].sort((a, b) => a - b), [33, 34, 35, 36, 38, 39, 40, 41, 42, 43, 44]); // F3–E4 but A3
    // Each key is tuned from one already tuned.
    const done = new Set();
    for (const t of order.filter((s) => s.id !== 'raise').flatMap((s) => s.tasks)) {
      if (t.from) assert.ok(done.has(t.from), `${t.k} from ${t.from}`);
      if (pitched(t)) done.add(t.k);
    }
    assert.equal(order.find((s) => s.id === 'raise').tasks.length, top);
  }
});

test('tuning order: the bass goes two keys at a time, single strings have no unison', () => {
  const bass = buildOrder({ top: 88, twoStringsTo: 32, oneStringTo: 8 }).find((s) => s.id === 'bass').tasks;
  assert.deepEqual(bass.slice(0, 4).map((t) => `${t.k}${t.what[0]}`), ['32o', '31o', '32u', '31u']);
  assert.ok(!bass.some((t) => t.what === 'unison' && t.k <= 8));
  assert.equal(bass.filter((t) => t.what === 'one').length, 32);
});

test('tuning order: double string unisons, a wedge between two keys', () => {
  const order = buildOrder({ top: 88, twoStringsTo: 32, oneStringTo: 8, dsu: true });
  const code = (t) => `${t.k}${t.what[0]}`;
  const treble = order.find((s) => s.id === 'treble').tasks;
  // Both pairs with the wedge in, then both third strings with it out.
  assert.deepEqual(treble.slice(0, 4).map(code), ['50p', '51p', '50t', '51t']);
  // 50–88 is an odd count: C8 is on its own.
  assert.deepEqual(treble.slice(-2).map(code), ['88p', '88t']);
  assert.equal(treble.filter((t) => t.what === 'pair').length, 88 - 49);
  assert.equal(treble.filter((t) => t.what === 'third').length, 88 - 49);
  assert.ok(treble.every((t) => t.what !== 'pair' || (t.from === t.k - 12 && t.checks.length)));
  const bass = order.find((s) => s.id === 'bass').tasks;
  // Two strings: the pair is the unison, no wedge and no third string.
  assert.deepEqual(bass.slice(0, 2).map(code), ['32p', '31p']);
  assert.ok(!bass.some((t) => t.what === 'third' || t.what === 'unison'));
  // Single strings are tuned as before.
  assert.deepEqual(bass.filter((t) => t.k <= 8).map((t) => t.what), Array(8).fill('one'));
  // The temperament and the strip are the same either way.
  const plain = buildOrder({ top: 88, twoStringsTo: 32, oneStringTo: 8 });
  for (const id of ['middle', 'temperament', 'upper', 'pull']) {
    assert.deepEqual(order.find((s) => s.id === id), plain.find((s) => s.id === id));
  }
});

test('tuning order: a three-string bass key with double string unisons gets its third string', () => {
  const bass = buildOrder({ top: 88, twoStringsTo: 20, oneStringTo: 0, dsu: true }).find((s) => s.id === 'bass').tasks;
  assert.deepEqual(bass.slice(0, 4).map((t) => `${t.k}${t.what[0]}`), ['32p', '31p', '32t', '31t']);
  assert.ok(!bass.some((t) => t.what === 'third' && t.k <= 20));
  // Where the count changes, the keys are not paired: 22 has three strings, 21 two.
  const mixed = buildOrder({ top: 88, twoStringsTo: 21, oneStringTo: 0, dsu: true }).find((s) => s.id === 'bass').tasks;
  const at = (k) => mixed.findIndex((t) => t.k === k);
  assert.deepEqual(mixed.slice(at(22), at(22) + 3).map((t) => `${t.k}${t.what[0]}`), ['22p', '22t', '21p']);
  assert.ok(!mixed.some((t) => t.what === 'third' && t.k <= 21));
});

test('tuning order: positions step through and back, empty steps count once', () => {
  const order = buildOrder({ top: 88 }, [12, 60]);
  let pos = { step: 0, i: 0 };
  let n = 1;
  while ((pos = nextPos(order, pos))) n++;
  assert.equal(n, order.reduce((s, x) => s + Math.max(1, x.tasks.length), 0));
  assert.deepEqual(prevPos(order, { step: 3, i: 0 }), { step: 2, i: 0 });
  assert.deepEqual(clampPos(order, { step: 99, i: 5 }), { step: 9, i: 1 });
  assert.equal(taskAt(order, { step: 2, i: 0 }), null);
  assert.equal(progress(order, { step: 0, i: 0 }), 0);
});

test('tuning order: a task is done after two strikes in a row that end in tune', () => {
  const c = newConfirm(5);
  assert.equal(confirmReading(c, 5, true), false); // before the task started
  assert.equal(confirmReading(c, 6, true), false);
  assert.equal(confirmReading(c, 6, false), false); // turned past it while ringing
  assert.equal(confirmReading(c, 7, true), false); // strike 6 ended out of tune
  assert.equal(confirmReading(c, 8, true), true);
});

test('tuning order: checks carry the beat rate, inaudible partials left out', () => {
  const t = computeTargets({ ...DEFAULT_SETTINGS, stretch: 'none' });
  t.B.fill(0);
  const order = buildOrder({ top: 88 });
  const f3 = order.find((s) => s.id === 'temperament').tasks.find((x) => x.k === 33);
  const rows = checkRows(t, f3, 88);
  assert.deepEqual(rows.map((r) => `${r.lo}-${r.hi}`), ['33-40', '33-37']);
  assert.ok(Math.abs(rows[0].beat + 0.59) < 0.01 && Math.abs(rows[1].beat - 6.93) < 0.01);
  const c8 = order.find((s) => s.id === 'treble').tasks.find((x) => x.k === 88);
  assert.ok(checkRows(t, c8, 88).every((r) => r.p[0] * t.freq[r.lo] <= 5000));
});

test('tuning order: a third or sixth with the key is shown between its tuned neighbours', () => {
  const t = computeTargets({ ...DEFAULT_SETTINGS, stretch: 'none' });
  t.B.fill(0);
  const order = buildOrder({ top: 88 });
  const step = order.findIndex((s) => s.id === 'temperament');
  const at = (k) => ({ step, i: order[step].tasks.findIndex((x) => x.k === k) });
  const rowsFor = (k) => checkRows(t, taskAt(order, at(k)), 88, tunedBefore(order, at(k)));
  const name = (r) => (r ? `${r.lo}-${r.hi}` : null);

  // Before B3 the keys tuned are A4, A3 and ten of the temperament; B3 is next.
  assert.deepEqual([...tunedBefore(order, at(39))].sort((a, b) => a - b), [33, 34, 35, 36, 37, 38, 40, 41, 42, 43, 49]);
  // B3: G3–B3 lies between F♯3–B♭3 and A♭3–C4, one semitone (5.95 %) each way.
  const gb = rowsFor(39).find((r) => name(r) === '35-39');
  assert.equal(name(gb.below), '34-38');
  assert.equal(name(gb.above), '36-40');
  assert.ok(Math.abs(gb.beat / gb.below.beat - 2 ** (1 / 12)) < 1e-3);
  assert.ok(Math.abs(gb.above.beat / gb.beat - 2 ** (1 / 12)) < 1e-3);
  // B♭3–D4 is the lower neighbour of B3–E♭4, so it has no row of its own.
  assert.equal(name(rowsFor(39).find((r) => name(r) === '39-43').below), '38-42');
  assert.ok(!rowsFor(39).some((r) => name(r) === '38-42'));
  // A row without the key is not given neighbours, nor is a fourth or fifth.
  assert.ok(rowsFor(39).filter((r) => r.lo !== 39 && r.hi !== 39).every((r) => !r.below && !r.above));
  assert.ok(rowsFor(39).filter((r) => [5, 7].includes(r.semis)).every((r) => !r.below && !r.above));
  // B♭3: the first third above F3–A3, so only a lower neighbour, five semitones down.
  const bd = rowsFor(38).find((r) => name(r) === '38-42');
  assert.equal(name(bd.below), '33-37');
  assert.equal(bd.above, undefined);
  // F3: F3–A3 is the only third tuned, so it has no neighbours.
  assert.ok(rowsFor(33).every((r) => !r.below && !r.above));
  // A neighbour never holds the key being tuned: with 36–40, 37–41 and 38–42
  // untuned, B3–E♭4 is not taken as the window above G3–B3.
  const lone = checkRows(t, { k: 39, from: 34, what: 'middle', checks: [[35, 39]] }, 88, new Set([34, 35, 38, 43]));
  assert.equal(lone.find((r) => name(r) === '35-39').above, undefined);
  // Without the tuned keys the rows are as before.
  assert.ok(checkRows(t, taskAt(order, at(39)), 88).every((r) => !r.below && !r.above));
});

test('tuning order: a clean unison off target is moved as a whole', () => {
  const strings = (k) => (k <= 8 ? 1 : k <= 32 ? 2 : 3);
  const clean = { clean: true, status: 'warn' };
  // Three strings sound: mute one, move the pair, then the third string.
  for (const what of ['unison', 'pull', 'third']) assert.equal(unisonAdvice({ k: 50, what }, strings, clean), 'shift3');
  // Two strings sound: a key with two strings, or a double string unison pair.
  assert.equal(unisonAdvice({ k: 20, what: 'unison' }, strings, clean), 'shift2');
  assert.equal(unisonAdvice({ k: 50, what: 'pair' }, strings, clean), 'shift2');
  // Nothing while the unison beats, when it is in tune, or for one string.
  assert.equal(unisonAdvice({ k: 50, what: 'unison' }, strings, { clean: false, status: 'warn' }), null);
  assert.equal(unisonAdvice({ k: 50, what: 'unison' }, strings, { clean: true, status: 'good' }), null);
  assert.equal(unisonAdvice({ k: 50, what: 'one' }, strings, clean), null);
  assert.equal(unisonAdvice({ k: 49, what: 'middle' }, strings, clean), null);
  assert.equal(unisonAdvice({ k: 50, what: 'unison' }, strings, { clean: true, status: 'none' }), null);
});

test('recording: mono 32-bit float WAV', async () => {
  const v = new DataView(await wavBlob([new Float32Array([0.5, -0.25]), new Float32Array([1])], 44100).arrayBuffer());
  const str = (o) => String.fromCharCode(...[0, 1, 2, 3].map((i) => v.getUint8(o + i)));
  assert.deepEqual([str(0), str(8), str(12), str(36)], ['RIFF', 'WAVE', 'fmt ', 'data']);
  assert.equal(v.getUint32(4, true), v.byteLength - 8);
  assert.deepEqual([v.getUint16(20, true), v.getUint16(22, true), v.getUint32(24, true), v.getUint16(34, true)], [3, 1, 44100, 32]);
  assert.equal(v.getUint32(40, true), 12);
  assert.deepEqual([0, 1, 2].map((i) => v.getFloat32(44 + i * 4, true)), [0.5, -0.25, 1]);
});

test('saver: a conflict is handed over without blocking the queue', async () => {
  let status = 409;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: status === 200, status, json: async () => ({ rev: 5 }) });
  try {
    let cur = { id: 'a', rev: 1 };
    let conflicts = 0;
    const saver = new Saver({
      current: () => cur,
      onState() {},
      onSaved() {},
      // As the app does: wait for the queue, then show the server's version.
      async onConflict() {
        conflicts++;
        await saver.flush();
        cur = { id: 'a', rev: 4 };
      },
    });
    const soon = (p) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error('the save queue hangs')), 500))]);
    const stale = cur;
    saver.markDirty();
    await soon(saver.flush());
    // Told before onConflict has shown the server's version, so a sync on
    // return (app.js) leaves the reload and its message to it.
    assert.ok(saver.conflicted(stale));
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(conflicts, 1);
    assert.ok(!saver.conflicted(cur));
    status = 200;
    saver.markDirty();
    await soon(saver.flush());
    assert.equal(cur.rev, 5);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('format: the sign of a cent value follows what is shown', () => {
  assert.deepEqual([1.23, -0.44, 0.04, -0.04, NaN].map((c) => fmtC(c)), ['+1.2', '−0.4', '±0.0', '±0.0', '–']);
  assert.deepEqual([0.3, -0.3, 0.6, -12.4].map((c) => fmtC(c, 0)), ['±0', '±0', '+1', '−12']);
});

test('format: a typed number takes comma or point', () => {
  assert.deepEqual(['441,5', '441.5', ' 440 ', '440,', ',5'].map(parseNum), [441.5, 441.5, 440, 440, 0.5]);
  assert.ok(['', 'abc', '441,5,1', '4e2', '441 Hz', '1.2.3'].every((s) => Number.isNaN(parseNum(s))));
});

test('steady: a reading that swings a few cents counts, a glide or a short run does not', () => {
  // F4 on a real piano, single readings 90 ms apart: never five in a row within 0.8 cents.
  const f4 = [2.9, 3.5, 2.7, 1.3, 4.1, 3.5, 0.6, 2.2, 2.6];
  assert.equal(steady(f4), true);
  // Two stray readings (the attack, a neighbour) do not stop it.
  assert.equal(steady([2.6, 34.7, 2.5, 4.1, 2.9, 3, 0.2, 2.4, 2.1]), true);
  // A string still moving: 0.4 cents per reading, though the middle five lie within 2 cents.
  assert.equal(steady([0, 0.4, 0.8, 1.2, 1.6, 2, 2.4, 2.8, 3.2]), false);
  // Too few readings yet.
  assert.equal(steady([3, 3, 3, 3, 3, 3, 3, 3]), false);
  // The window is the latest nine.
  assert.equal(steady([40, -30, ...f4]), true);
});

// Strings of A4: one at 440 Hz and others [Hz apart, strength] from it, fed
// to a BeatMeter in frames 90 ms apart as the app does. Returns the meter and
// its verdict after the last frame.
function beatMeterOn(others, secs) {
  const f = 440;
  const x = new Float32Array(Math.round((secs + 0.7) * SR));
  for (let i = 0; i < x.length; i++) {
    const t = i / SR;
    let y = Math.sin(2 * Math.PI * f * t);
    others.forEach(([d, a], j) => (y += a * Math.sin(2 * Math.PI * (f + d) * t + 1 + j)));
    x[i] = Math.exp(-t / 2.5) * y + noise();
  }
  const bm = new BeatMeter();
  let verdict = null;
  for (let end = N; end <= x.length; end += Math.round(0.09 * SR)) {
    bm.add(x.subarray(end - N, end), SR, f, end / SR);
    verdict = bm.beats();
  }
  return { bm, verdict };
}

test('beats: a pulse twice a second or faster counts, a slower one does not', () => {
  assert.equal(beatMeterOn([[3, 0.5]], 1).verdict, null); // not enough of the note yet
  assert.equal(beatMeterOn([], 2.5).verdict, false); // one string
  assert.equal(beatMeterOn([[0.8, 0.5]], 2.5).verdict, false); // as slow as a single string's own pulse
  for (const a of [1, 0.3]) {
    const { bm, verdict } = beatMeterOn([[3, a]], 2.5);
    assert.equal(verdict, true);
    assert.ok(Math.abs(bm.pulse().rate - 3) < 0.15, `rate ${bm.pulse().rate}`);
  }
  // A beat must be missed three times in a row to count as gone.
  const h = new BeatMeter();
  h.pulse = () => ({ rate: 3, db: 3 });
  assert.deepEqual([h.beats(), h.beats(), h.beats()], [null, null, true]);
  h.pulse = () => ({ rate: 0.7, db: 3 });
  assert.deepEqual([h.beats(), h.beats(), h.beats()], [null, null, false]);
  // Too little heard, or a beat not yet confirmed: not quiet, so not counted clean.
  assert.equal(beatMeterOn([[3, 0.5]], 0.3).bm.quiet, false);
  const q = beatMeterOn([], 1).bm;
  assert.equal(q.quiet, true);
  q.pulse = () => ({ rate: 3, db: 3 });
  q.beats();
  assert.equal(q.quiet, false);
  // A string with its own slow pulse, and a second string beating 3 a second.
  assert.equal(beatMeterOn([[0.7, 0.3], [3, 0.7]], 2.5).verdict, true);
  // Levels are taken once each, so frames that overlap give a steady grid.
  const { bm } = beatMeterOn([[3, 1]], 2.5);
  assert.ok(bm.ts.every((t, i) => !i || Math.abs(t - bm.ts[i - 1] - 0.02) < 1e-9));
  // A gap the buffer cannot fill starts the meter again.
  const g = new BeatMeter();
  const buf = new Float32Array(N).map((_, i) => Math.sin((2 * Math.PI * 440 * i) / SR));
  g.add(buf, SR, 440, 10);
  g.add(buf, SR, 440, 12);
  assert.ok(g.ts[0] > 11.8);
});

// The microphone follows the inputs (AudioSession.isStale in the Mac app).
const input = (deviceId, groupId = deviceId + '-g') => ({ kind: 'audioinput', deviceId, groupId });
const output = (deviceId) => ({ kind: 'audiooutput', deviceId, groupId: deviceId + '-g' });
const on = (o) => ({ chosen: '', usedFallback: false, defaultGroup: '', ...o });

test('mic: an input that is unplugged is stale', () => {
  assert.equal(inputIsStale('usb', on({ chosen: 'usb', devices: [input('built-in'), output('usb')] })), true);
  assert.equal(inputIsStale('usb', on({ chosen: 'usb', devices: [input('built-in'), input('usb')] })), false);
});

test('mic: the chosen input plugged in again after a fallback is switched to', () => {
  assert.equal(inputIsStale('built-in', on({ chosen: 'usb', usedFallback: true, devices: [input('built-in')] })), false);
  assert.equal(inputIsStale('built-in', on({ chosen: 'usb', usedFallback: true, devices: [input('built-in'), input('usb')] })), true);
  // After a fallback, a moved default is not followed; the chosen one is waited for.
  const moved = [input('default', 'usb2-g'), input('built-in'), input('usb2')];
  assert.equal(inputIsStale('built-in', on({ chosen: 'usb', usedFallback: true, defaultGroup: 'built-in-g', devices: moved })), false);
});

test('mic: on the default, a default that moved is followed where the browser shows it', () => {
  const devices = (g) => [input('default', g), input('built-in'), input('usb')];
  assert.equal(defaultGroup(devices('built-in-g')), 'built-in-g');
  assert.equal(inputIsStale('default', on({ defaultGroup: 'built-in-g', devices: devices('built-in-g') })), false);
  assert.equal(inputIsStale('default', on({ defaultGroup: 'built-in-g', devices: devices('usb-g') })), true);
  // No 'default' entry (Firefox, Safari), or none seen at the start: nothing to compare with.
  assert.equal(defaultGroup([input('built-in'), input('usb')]), '');
  assert.equal(inputIsStale('built-in', on({ devices: [input('built-in'), input('usb')] })), false);
  assert.equal(inputIsStale('default', on({ devices: devices('usb-g') })), false);
});

test('mic: an input the browser does not name is never stale', () => {
  assert.equal(inputIsStale('', on({ chosen: 'usb', usedFallback: true, devices: [input('usb')] })), false);
});

test('mic: at most three automatic restarts in 10 s, a fresh budget from the user', () => {
  const b = new RestartBudget();
  assert.deepEqual([0, 1000, 2000, 3000].map((t) => b.take(t)), [true, true, true, false]);
  assert.equal(b.take(10001), true); // the first has left the window
  b.reset();
  assert.deepEqual([10002, 10003, 10004].map((t) => b.take(t)), [true, true, true]);
});

// The sine is not left on over a sound the browser paused (the Mac app's sine watch).
class FakeAudioContext extends EventTarget {
  state = 'running';
  currentTime = 0;
  destination = {};
  allowResume = true;
  resume() {
    if (this.allowResume && this.state !== 'running') this.set('running');
    return Promise.resolve();
  }
  set(state) {
    this.state = state;
    this.dispatchEvent(new Event('statechange'));
  }
  createOscillator() {
    return { frequency: { value: 0, setTargetAtTime() {} }, connect: (n) => n, start() {}, stop() {} };
  }
  createGain() {
    const param = { value: 0, setValueAtTime() {}, linearRampToValueAtTime() {}, cancelScheduledValues() {} };
    return { gain: param, connect: (n) => n };
  }
}

test('sine: a paused sound that resumes keeps the sine', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  globalThis.AudioContext = FakeAudioContext;
  const p = new TonePlayer();
  let lost = 0;
  p.onSineLost = () => lost++;
  p.startSine(440);
  p.ctx.set('suspended'); // resumed at once by the watch
  t.mock.timers.tick(TonePlayer.lostAfterMs + 1);
  assert.equal(p.sineOn, true);
  assert.equal(lost, 0);
});

test('sine: a sound that stays paused stops the sine and says so', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  globalThis.AudioContext = FakeAudioContext;
  const p = new TonePlayer();
  let lost = 0;
  p.onSineLost = () => lost++;
  p.startSine(440);
  p.ctx.allowResume = false;
  p.ctx.set('interrupted');
  t.mock.timers.tick(TonePlayer.lostAfterMs - 1);
  assert.equal(p.sineOn, true);
  t.mock.timers.tick(2);
  assert.equal(p.sineOn, false);
  assert.equal(lost, 1);
  // Stopped by the user before the watch gives up: no message.
  p.startSine(440);
  p.ctx.set('suspended');
  p.stopSine();
  t.mock.timers.tick(TonePlayer.lostAfterMs + 1);
  assert.equal(lost, 1);
});

test('partialMedians: the median of each partial found in at least three fits', () => {
  const sets = [
    [[1, 100], [2, 200.2], [3, 300.9]],
    [[1, 100.1], [2, 200.4]],
    [[1, 99.9], [2, 200.3], [3, 301.1], [4, 402.123456789]],
  ];
  assert.deepEqual(partialMedians(sets), { 1: 100, 2: 200.3 });
  assert.deepEqual(partialMedians(sets, 2), { 1: 100, 2: 200.3, 3: 301 });
  assert.deepEqual(partialMedians([[[4, 402.123456789]]], 1), { 4: 402.1235 });
  assert.deepEqual(partialMedians([]), {});
});
