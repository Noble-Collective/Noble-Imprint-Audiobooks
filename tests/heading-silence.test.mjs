// Eleven v4 mostly ignores a [long pause]/[short pause] tag just BEFORE a heading (Come, Let Us
// Adore Him, 2026-12-01: median 0.17 s before an h2 vs 1.5 s on v2). The pause is made real:
// silence is inserted into the chunk audio before each heading whose block asks for one,
// topping the gap up to the v2 duration, and the chunk's alignment shifts to match.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { headingSilences, shiftAlignment, headingTargets, quietestPoint } from '../src/heading-silence.js';

// Each spoken character takes 0.1 s; line breaks and [bracketed] markup take no time.
function align(text, gapBefore = {}) {
  const starts = [], ends = []; let t = 0, inTag = false;
  for (let i = 0; i < text.length; i++) {
    if (gapBefore[i]) t += gapBefore[i];
    if (text[i] === '[') inTag = true;
    const silent = inTag || text[i] === '\n';
    if (text[i] === ']') inTag = false;
    starts.push(t); ends.push(silent ? t : (t += 0.1));
  }
  return { characters: [...text], character_start_times_seconds: starts, character_end_times_seconds: ends };
}

const blocks = [
  { sub_type: 'p', nodes: [{ text: 'Body one.' }] },
  { sub_type: 'h2', nodes: [{ text: '[long pause]Section[long pause]' }] },
  { sub_type: 'h3', nodes: [{ text: 'Sub[short pause]' }] },          // leading pause deduped away
  { sub_type: 'p', nodes: [{ text: 'Body two.' }] },
  { sub_type: 'h3', nodes: [{ text: '[short pause]Next[short pause]' }] },
];

test('targets: only headings whose block starts with a pause, at the v2 durations', () => {
  assert.deepEqual(headingTargets(blocks).map(h => h.seconds), [1.5, 0, 1.0]);
});

test('silence tops the gap up to the target, cut in the middle of the gap', () => {
  const chunk = 'Body one.\n\n[long pause]Section[long pause]\n\nSub[short pause]\n\nBody two.\n\n[short pause]Next[short pause]';
  const h = chunk.indexOf('Section'), n = chunk.indexOf('Next');
  const a = align(chunk, { [h]: 0.2, [n]: 1.2 });   // v4 left 0.2 s before "Section", 1.2 s before "Next"
  const targets = headingTargets(blocks);
  const { cuts } = headingSilences(chunk, a, targets, { next: 0 });
  // Gap before "Section" = start("S") - end of "." (last spoken char) ; whitespace/markup take 0.1 s each here
  const prevEnd = a.character_end_times_seconds[chunk.indexOf('.')];
  const gap = a.character_start_times_seconds[h] - prevEnd;
  assert.equal(cuts.length, 1);                        // "Next" already has ≥ 1.0 s
  assert.ok(Math.abs(cuts[0].add - (1.5 - gap)) < 1e-9);
  assert.ok(Math.abs(cuts[0].at - (prevEnd + gap / 2)) < 1e-9);
});

test('a heading split onto a later chunk (direction tag + seam first) is still found in order', () => {
  const targets = headingTargets(blocks);
  const c0 = 'Body one.';
  const c1 = '[calm, reverent narration] [long pause]Section[long pause]\n\nSub[short pause]';
  const st = { next: 0 };
  assert.equal(headingSilences(c0, align(c0), targets, st).cuts.length, 0);
  const { cuts } = headingSilences(c1, align(c1), targets, st);
  assert.equal(cuts.length, 1);                         // Section (Sub has no leading pause)
  assert.equal(st.next, 2);
});

test('alignment after a cut moves later by the silence added', () => {
  const a = { characters: ['a', 'b'], character_start_times_seconds: [0, 1], character_end_times_seconds: [0.5, 1.5] };
  assert.deepEqual(shiftAlignment(a, [{ at: 0.75, add: 1 }]),
    { characters: ['a', 'b'], character_start_times_seconds: [0, 2], character_end_times_seconds: [0.5, 2.5] });
});

// 2026-12-02 check of the first re-assembly: 698 of 699 headings START a chunk, and there the
// alignment's first times are unreliable (speech began at 0.06 s, alignment said 0.23 s) — the
// mid-gap cut landed in "P|oetical" and in breaths. A heading with no spoken text before it in
// its chunk gets its silence at 0 s, before any of the chunk's audio.
test('a heading that starts its chunk gets its silence before all the audio (at 0)', () => {
  const c1 = '[calm, reverent narration] [long pause]Section[long pause]\n\nSub[short pause]';
  const a = align(c1, { [c1.indexOf('Section')]: 0.3 });
  const { cuts } = headingSilences(c1, a, headingTargets(blocks), { next: 0 });
  assert.equal(cuts.length, 1);
  assert.equal(cuts[0].at, 0);
  const gap = a.character_start_times_seconds[c1.indexOf('Section')];   // silence before the word
  assert.ok(Math.abs(cuts[0].add - (1.5 - gap)) < 1e-9);
  const shifted = shiftAlignment(a, cuts);
  assert.ok(Math.abs(shifted.character_start_times_seconds[c1.indexOf('Section')] - 1.5) < 1e-9);
});

test('mid-chunk: cut moves to the quietest 10 ms of the gap; none if the gap has no silence', () => {
  const sr = 1000, x = new Float32Array(1000).fill(0.5);      // 1 s of loud audio
  for (let i = 400; i < 430; i++) x[i] = 0;                    // 30 ms of silence at 0.40-0.43 s
  const q = quietestPoint(x, sr, 0.3, 0.5);
  assert.ok(q.at >= 0.4 && q.at <= 0.43, `at ${q.at}`);
  assert.ok(q.db < -60);
  assert.ok(quietestPoint(x, sr, 0.1, 0.3).db > -60);           // no silence there
});
