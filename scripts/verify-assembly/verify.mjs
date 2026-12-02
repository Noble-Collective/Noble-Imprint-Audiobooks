/**
 * verify.mjs — READ-ONLY check of a book re-assembled with heading silences (heading-silence.js).
 * Writes nothing to storage. Usage: BOOK=liturgies/come-let-us-adore-him node verify.mjs OUT_DIR
 *
 * 1. CUTS: re-derives every silence cut exactly as generate.js made it (same chunks, same
 *    stored audio + alignment, same headingSilences()) and measures the ORIGINAL chunk audio
 *    around each cut: the loudest 10 ms window within ±40 ms must be near silence. Also
 *    records the text just before/after the cut (to show no cut sits inside a sentence).
 * 2. PUBLISHED: per chapter — published MP3 duration vs manifest vs last timestamp; segments
 *    in order; silence before each heading (gap = start − previous end) vs the v2 targets.
 * 3. CLIPS: a spread of headings for the Whisper spot-check (transcribe.py).
 */
import { writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { execSync } from 'node:child_process';
import { Storage } from '@google-cloud/storage';
import { buildChunks } from '../../src/generate.js';
import { resolveChunkHashes } from '../../src/accent.js';
import { headingTargets, headingSilences, refineCuts } from '../../src/heading-silence.js';
import { PAUSES, HEADING_PAUSE, pauseMarkupLengthAt } from '../../src/pauses.js';

const BOOK = process.env.BOOK;
const OUT = process.argv[2] || 'verify-out';
const CLIPS_PER_CHAPTER = +(process.env.CLIPS_PER_CHAPTER || 4);
const SILENT_DB = -45;      // loudest 10 ms window near a cut must be below this
mkdirSync(OUT, { recursive: true });
const tmp = join(OUT, 'tmp'); mkdirSync(tmp, { recursive: true });
const bucket = new Storage().bucket(process.env.GCS_BUCKET || 'noble-imprint-audiobooks');
const base = `audio/${BOOK}`;
const readJson = async p => JSON.parse((await bucket.file(p).download())[0].toString());
const dl = async (p, l) => { await bucket.file(p).download({ destination: l }); return l; };
const probe = f => parseFloat(execSync(`ffprobe -v quiet -show_entries format=duration -of csv=p=0 "${f}"`, { encoding: 'utf-8' }));

// Mono float samples of a file (16 kHz is plenty for a level check).
const SR = 16000;
function samples(file) {
  const buf = execSync(`ffmpeg -v quiet -i "${file}" -ac 1 -ar ${SR} -f f32le -`, { maxBuffer: 1 << 30 });
  return new Float32Array(buf.buffer, buf.byteOffset, buf.length / 4);
}
// Loudest 10 ms RMS (dBFS) in [t0, t1].
function loudest(x, t0, t1) {
  const w = SR / 100; let best = -120;
  for (let s = Math.max(0, Math.floor(t0 * SR)); s + w <= Math.min(x.length, Math.ceil(t1 * SR)); s += w / 2) {
    let e = 0; for (let k = 0; k < w; k++) e += x[s + k] * x[s + k];
    best = Math.max(best, 10 * Math.log10(e / w + 1e-12));
  }
  return +best.toFixed(1);
}
const spokenTail = (t, i) => t.slice(Math.max(0, i - 40), i).replace(/\[[^\]]*\]|<[^>]*>/g, '').replace(/\s+/g, ' ');

const manifest = await readJson(`${base}/manifest.json`);
const report = { book: BOOK, chapters: [], cuts: [], flagged: [], clips: [] };

for (const s of manifest.sessions) {
  const slug = s.audioFile.replace(/\.mp3$/, '');
  const tts = await readJson(`${base}/${s.ttsFile}`);
  const ts = (await readJson(`${base}/${s.timestampsFile}`)).segments;
  const ch = { session: s.sessionFile, headingSilence: !!s.headingSilence, generatedAt: s.generatedAt, tempo: s.tempo || 1 };

  // ── 1. cuts, re-derived ──
  const want = new Set(Object.keys(s.hashToFile));
  const b = buildChunks(tts.blocks, tts.plainText, s.chunkingStrategy, undefined, s.pauseStyle || 'ssml');
  const r = resolveChunkHashes(b.chunks, s.chunkKey || '', want, s.accentTag || '');
  if (!r) { ch.error = 'chunks do not hash to the manifest'; report.chapters.push(ch); continue; }
  const targets = headingTargets(tts.blocks);
  const st = { next: 0 };
  let cutCount = 0;
  for (let c = 0; c < r.chunks.length; c++) {
    const file = s.hashToFile[r.hashes[c]];
    const align = await readJson(`${base}/chunks/${slug}/${file}.align.json`).catch(() => null);
    const found = headingSilences(r.chunks[c], align, targets, st).cuts;
    if (!found.length) continue;
    const mp3 = await dl(`${base}/chunks/${slug}/${file}.mp3`, join(tmp, `${file}.mp3`));
    const { cuts, dropped } = refineCuts(mp3, found);   // exactly as generate.js
    report.skipped = (report.skipped || 0) + dropped.length;
    const x = samples(mp3);
    // Text position of each cut: the first spoken char whose start is after the cut.
    const starts = align.character_start_times_seconds, ends = align.character_end_times_seconds;
    const text = r.chunks[c];
    const spoken = new Array(text.length).fill(true);
    for (let j = 0; j < text.length;) {
      const m = pauseMarkupLengthAt(text, j);
      if (m) { for (let k = j; k < j + m; k++) spoken[k] = false; j += m; continue; }
      if (/\s/.test(text[j])) spoken[j] = false;
      j++;
    }
    for (const cut of cuts) {
      // The heading's first SPOKEN character after the cut, and the last spoken one before it.
      let i = 0; while (i < text.length && !(spoken[i] && starts[i] >= cut.at)) i++;
      if (cut.at === 0) { i = 0; while (i < text.length && !spoken[i]) i++; }
      let p = i - 1; while (p >= 0 && !spoken[p]) p--;
      const rec = {
        session: s.sessionFile, chunk: c, at: +cut.at.toFixed(3), add: +cut.add.toFixed(3),
        // the 10 ms the cut sits in; a cut at 0 is before all audio (nothing to cut into)
        levelAtCut: cut.at === 0 ? -120 : loudest(x, cut.at - 0.005, cut.at + 0.005),
        levelNear: loudest(x, cut.at - 0.04, cut.at + 0.04),      // ±40 ms (context only)
        before: spokenTail(text, p + 1),
        heading: text.slice(i, i + 40).split('\n')[0].replace(/\[[^\]]*\]/g, ''),
        lastWordEnds: p >= 0 ? +ends[p].toFixed(3) : null, headingStarts: +starts[i].toFixed(3),
      };
      rec.endsSentence = /[.!?:;”"’)\]]\s*$/.test(rec.before.trim()) || rec.before.trim() === '';
      rec.inGap = (p < 0 || cut.at >= ends[p]) && cut.at <= starts[i];
      report.cuts.push(rec); cutCount++;
      if (rec.levelAtCut > SILENT_DB || !rec.inGap) report.flagged.push(rec);
      if (!rec.endsSentence) (report.notSentenceEnd = report.notSentenceEnd || []).push(rec);
    }
    rmSync(mp3, { force: true });
  }
  ch.cuts = cutCount; ch.headingsFound = `${st.next}/${targets.length}`;

  // ── 2. published ──
  const pub = await dl(`${base}/${s.audioFile}`, join(tmp, s.audioFile));
  ch.mp3Duration = +probe(pub).toFixed(2);
  // Where speech really starts at each heading vs its timestamp (drift check), and the quiet
  // run before it. Read [start − 2.5 s, start + 1 s] of the published file.
  const onsets = [];
  for (let i = 1; i < ts.length; i++) {
    const x = ts[i], blk = tts.blocks[x.blockIndex];
    if (x.sentenceIndex !== 0 || !HEADING_PAUSE[blk.sub_type]) continue;
    const from = Math.max(0, x.start - 2.5);
    const buf = execSync(`ffmpeg -v quiet -ss ${from.toFixed(3)} -t 3.5 -i "${pub}" -ac 1 -ar ${SR} -f f32le -`, { maxBuffer: 1 << 26 });
    const y = new Float32Array(buf.buffer, buf.byteOffset, buf.length / 4);
    const w = SR / 100, lv = [];
    for (let s0 = 0; s0 + w <= y.length; s0 += w) { let e = 0; for (let k = 0; k < w; k++) e += y[s0 + k] * y[s0 + k]; lv.push(10 * Math.log10(e / w + 1e-12)); }
    // Speech onset = first 10 ms window above -40 dB after the longest quiet run ending near the timestamp.
    const rel = x.start - from; let best = null;
    for (let k = 0; k < lv.length; k++) {
      if (lv[k] <= -40) continue;
      let q = k - 1; while (q >= 0 && lv[q] <= -40) q--;
      const quiet = (k - 1 - q) / 100, t = k / 100;
      if (Math.abs(t - rel) < 0.6 && (!best || quiet > best.quiet)) best = { t, quiet };
    }
    const target = pauseMarkupLengthAt(blk.nodes[0].text, 0) ? PAUSES[HEADING_PAUSE[blk.sub_type]].seconds : 0;
    if (best) onsets.push({ off: +(best.t - rel).toFixed(2), quiet: +best.quiet.toFixed(2), target, at: x.start, text: x.text.slice(0, 40), sub: blk.sub_type });
  }
  rmSync(pub, { force: true });
  const offs = onsets.map(o => o.off).sort((a, b) => a - b);
  ch.headingOnset = offs.length ? { n: offs.length, min: offs[0], median: offs[offs.length >> 1], max: offs[offs.length - 1],
    over150ms: onsets.filter(o => Math.abs(o.off) > 0.15).length } : null;
  // Unbroken silence before each heading that asked for a pause must reach its target.
  const short = onsets.filter(o => o.target && o.quiet < o.target - 0.05);
  ch.quietBelowTarget = short.length;
  report.quietShort = (report.quietShort || []).concat(short.map(o => ({ session: s.sessionFile, ...o })));
  // Drift: onset offset early vs late in the chapter.
  const half = Math.floor(onsets.length / 2);
  const med = a => { const v = a.map(o => o.off).sort((p, q) => p - q); return v.length ? v[v.length >> 1] : null; };
  ch.onsetFirstHalf = med(onsets.slice(0, half)); ch.onsetSecondHalf = med(onsets.slice(half));
  report.onsetOutliers = (report.onsetOutliers || []).concat(onsets.filter(o => Math.abs(o.off) > 0.15).map(o => ({ session: s.sessionFile, ...o })));
  ch.manifestDuration = s.durationSeconds;
  ch.lastTimestampEnd = ts[ts.length - 1].end;
  ch.endGap = +(ch.mp3Duration - ch.lastTimestampEnd).toFixed(2);   // should be small, ≥ 0
  ch.segments = ts.length;
  ch.outOfOrder = ts.filter((x, i) => i && x.start < ts[i - 1].start - 0.5).length;
  ch.beyondEnd = ts.filter(x => x.end > ch.mp3Duration + 0.05).length;
  const gaps = {};
  ts.forEach((x, i) => {
    const blk = tts.blocks[x.blockIndex];
    if (!i || x.sentenceIndex !== 0 || !HEADING_PAUSE[blk.sub_type]) return;
    if (!pauseMarkupLengthAt(blk.nodes[0].text, 0)) return;            // no pause asked for
    const target = PAUSES[HEADING_PAUSE[blk.sub_type]].seconds;
    (gaps[blk.sub_type] = gaps[blk.sub_type] || { target, g: [] }).g.push(+(x.start - ts[i - 1].end).toFixed(2));
  });
  ch.gapsBeforeHeadings = Object.fromEntries(Object.entries(gaps).map(([k, { target, g }]) => {
    g.sort((a, b) => a - b);
    return [k, { target, n: g.length, min: g[0], median: g[g.length >> 1], underHalfTarget: g.filter(v => v < target / 2).length }];
  }));

  // ── 3. clips for the transcription spot-check ──
  const heads = ts.map((x, i) => ({ x, i })).filter(({ x, i }) => i && x.sentenceIndex === 0 && HEADING_PAUSE[tts.blocks[x.blockIndex].sub_type]);
  for (let k = 0; k < Math.min(CLIPS_PER_CHAPTER, heads.length); k++) {
    const { x, i } = heads[Math.floor((k + 0.5) * heads.length / Math.min(CLIPS_PER_CHAPTER, heads.length))];
    report.clips.push({ audio: `${base}/${s.audioFile}`, session: s.sessionFile,
      prev: { start: ts[i - 1].start, end: ts[i - 1].end, text: ts[i - 1].text },
      head: { start: x.start, end: x.end, text: x.text } });
  }
  report.chapters.push(ch);
  console.log(`${s.sessionFile}: ${cutCount} cuts, headings ${ch.headingsFound}, mp3 ${ch.mp3Duration}s, last ts ${ch.lastTimestampEnd}, out-of-order ${ch.outOfOrder}`);
}

const lv = report.cuts.map(c => c.levelAtCut).sort((a, b) => a - b);
report.summary = {
  cuts: report.cuts.length, flagged: report.flagged.length,
  levelAtCut: lv.length ? { quietest: lv[0], median: lv[lv.length >> 1], loudest: lv[lv.length - 1] } : null,
  addedSeconds: +report.cuts.reduce((a, c) => a + c.add, 0).toFixed(1),
};
writeFileSync(join(OUT, 'report.json'), JSON.stringify(report, null, 1));
writeFileSync(join(OUT, 'clips.json'), JSON.stringify(report.clips, null, 1));
console.log(JSON.stringify(report.summary));
rmSync(tmp, { recursive: true, force: true });
