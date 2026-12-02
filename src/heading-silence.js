/**
 * heading-silence.js — real silence before headings where the model skips the pause tag.
 *
 * On v2 the pause before a heading is an exact SSML <break>. Eleven v4 has only
 * [long pause]/[short pause] tags and mostly ignores the one just BEFORE a heading (the one
 * after it renders): Come, Let Us Adore Him (2026-12-01) had a median 0.17 s before an h2
 * vs 1.5 s in HomeStead (v2), and half its h3s under 0.4 s. So when the chunks are joined,
 * silence is inserted into each chunk's audio before every heading whose block starts with a
 * pause, topping the gap up to the v2 duration (pauses.js); the chunk's alignment shifts to
 * match, so timestamps stay exact. 0 credits: works on stored chunks, which are never changed.
 *
 * WHERE the silence goes (2026-12-02, after a check of the first re-assembly found 8 of 699
 * cuts inside sound — "P|oetical", split breaths): a heading that STARTS its chunk (698 of
 * 699 in Come, Let Us Adore Him) gets it at 0 s, before any of the chunk's audio — the
 * alignment's first times are unreliable there (speech at 0.06 s, alignment 0.23 s). A heading
 * mid-chunk gets it at the quietest 10 ms of its gap, measured in the audio (refineCuts), and
 * none at all if that gap has no real silence.
 */
import { execSync } from 'node:child_process';
import { PAUSES, HEADING_PAUSE, pauseMarkupLengthAt } from './pauses.js';

const HEADINGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
const MIN_ADD = 0.1;   // smaller top-ups aren't heard; skip them
const SILENT_DB = -60; // a mid-chunk cut must land in audio at least this quiet

/** Leading pause markup / direction tags / whitespace removed. */
function stripLeading(s) {
  let i = 0;
  for (;;) {
    const m = pauseMarkupLengthAt(s, i);
    if (m) { i += m; continue; }
    if (i < s.length && /\s/.test(s[i])) { i++; continue; }
    return s.slice(i);
  }
}

/**
 * The session's headings in order: { key (text without leading markup), seconds }.
 * seconds = the v2 pause before it when its block asks for one (starts with pause markup),
 * else 0 (a leading pause deduped away between stacked headings stays away).
 */
export function headingTargets(blocks) {
  return blocks.filter(b => HEADINGS.has(b.sub_type)).map(b => {
    const text = b.nodes[0].text;
    return { key: stripLeading(text), seconds: pauseMarkupLengthAt(text, 0) ? PAUSES[HEADING_PAUSE[b.sub_type]].seconds : 0 };
  });
}

/**
 * Silences to insert into one chunk: [{ at (s, chunk-relative), add (s) }]. `state.next` =
 * index of the next heading in `targets` (carried across a session's chunks, in order).
 */
export function headingSilences(chunkText, alignment, targets, state = { next: 0 }) {
  const cuts = [];
  if (!alignment || !alignment.character_start_times_seconds) return { cuts };
  const starts = alignment.character_start_times_seconds, ends = alignment.character_end_times_seconds;
  if (starts.length !== chunkText.length) return { cuts };   // can't place cuts safely
  // Spoken characters (not markup, not whitespace).
  const spoken = new Array(chunkText.length).fill(true);
  for (let i = 0; i < chunkText.length;) {
    const m = pauseMarkupLengthAt(chunkText, i);
    if (m) { for (let k = i; k < i + m; k++) spoken[k] = false; i += m; continue; }
    if (/\s/.test(chunkText[i])) spoken[i] = false;
    i++;
  }
  let off = 0;
  for (const piece of chunkText.split('\n\n')) {
    const t = targets[state.next];
    if (t && stripLeading(piece) === t.key) {
      state.next++;
      if (t.seconds > 0) {
        let h = off; while (h < off + piece.length && !spoken[h]) h++;
        let p = off - 1; while (p >= 0 && !spoken[p]) p--;
        if (h < off + piece.length) {
          const prevEnd = p >= 0 ? ends[p] : 0;
          const gap = Math.max(0, starts[h] - prevEnd);
          const add = t.seconds - gap;
          if (add >= MIN_ADD) {
            cuts.push(p < 0
              ? { at: 0, add }                                              // before all audio
              : { at: prevEnd + gap / 2, add, lo: prevEnd, hi: starts[h] }); // refined by refineCuts
          }
        }
      }
    }
    off += piece.length + 2;
  }
  return { cuts };
}

/** The alignment with every time after a cut moved later by the silence added there. */
export function shiftAlignment(alignment, cuts) {
  const shift = t => t + cuts.reduce((s, c) => (t >= c.at ? s + c.add : s), 0);
  return {
    ...alignment,
    character_start_times_seconds: alignment.character_start_times_seconds.map(shift),
    character_end_times_seconds: alignment.character_end_times_seconds.map(shift),
  };
}

/** The quietest 10 ms window centred in [lo, hi] (seconds) of mono samples: { at, db }. */
export function quietestPoint(x, sr, lo, hi) {
  const w = Math.max(1, Math.round(sr / 100)), step = Math.max(1, Math.round(w / 10));
  let best = { at: (lo + hi) / 2, db: Infinity };
  const a = Math.max(0, Math.floor(lo * sr)), b = Math.min(x.length, Math.ceil(hi * sr));
  for (let s0 = a; s0 + w <= b; s0 += step) {
    let e = 0; for (let k = 0; k < w; k++) e += x[s0 + k] * x[s0 + k];
    const db = 10 * Math.log10(e / w + 1e-12);
    if (db < best.db) best = { at: (s0 + w / 2) / sr, db };
  }
  if (best.db === Infinity) best.db = 0;   // gap shorter than a window: not provably silent
  return best;
}

/**
 * Mid-chunk cuts moved to the quietest point of their gap in the real audio; dropped if no
 * point there is below SILENT_DB. Cuts at 0 (before all audio) are kept as they are.
 */
export function refineCuts(path, cuts) {
  if (!cuts.some(c => c.at > 0)) return { cuts, dropped: [] };
  const SR = 16000;
  const buf = execSync(`ffmpeg -v quiet -i "${path}" -ac 1 -ar ${SR} -f f32le -`, { maxBuffer: 1 << 30 });
  const x = new Float32Array(buf.buffer, buf.byteOffset, buf.length / 4);
  const kept = [], dropped = [];
  for (const c of cuts) {
    if (c.at <= 0) { kept.push(c); continue; }
    const q = quietestPoint(x, SR, c.lo, c.hi);
    if (q.db <= SILENT_DB) kept.push({ ...c, at: q.at });
    else dropped.push({ ...c, db: +q.db.toFixed(1) });
  }
  return { cuts: kept, dropped };
}

/** Write `inPath` with silence inserted at each cut to `outPath` (WAV: no extra MP3 pass). */
export function applySilences(inPath, outPath, cuts) {
  let sr = 44100, chn = 1;
  try {
    const pr = execSync(`ffprobe -v quiet -select_streams a:0 -show_entries stream=sample_rate,channels -of csv=p=0 "${inPath}"`, { encoding: 'utf-8' }).trim().split(',');
    if (pr[0]) sr = parseInt(pr[0], 10);
    if (pr[1]) chn = parseInt(pr[1], 10);
  } catch { /* defaults */ }
  const zero = chn === 1 ? '0' : '0|0';
  const parts = [], labels = [];
  const sorted = [...cuts].sort((a, b) => a.at - b.at);
  let from = 0;
  sorted.forEach((c, i) => {
    if (c.at > from) {   // a cut at 0 has no audio before it
      parts.push(`[0:a]atrim=start=${from}:end=${c.at},asetpts=PTS-STARTPTS[p${i}]`);
      labels.push(`[p${i}]`);
    }
    parts.push(`aevalsrc=exprs=${zero}:s=${sr}:d=${c.add.toFixed(3)}[z${i}]`);
    labels.push(`[z${i}]`);
    from = Math.max(from, c.at);
  });
  parts.push(`[0:a]atrim=start=${from},asetpts=PTS-STARTPTS[pl]`);
  labels.push('[pl]');
  const n = labels.length;
  const filter = `${parts.join(';')};${labels.join('')}concat=n=${n}:v=0:a=1[out]`;
  execSync(`ffmpeg -hide_banner -i "${inPath}" -filter_complex "${filter}" -map "[out]" -c:a pcm_s16le "${outPath}" -y`, { stdio: 'pipe', maxBuffer: 64 * 1024 * 1024 });
}
