/**
 * diag.mjs — READ-ONLY close look at the cuts verify.mjs flagged (sound at the cut point).
 * For each: the 10 ms level trace of the original chunk's first 0.6 s, and two short MP3s —
 * the chunk's opening as stored (before) and with the silence inserted (after) — to listen to.
 * Usage: node diag.mjs OUT_DIR   (needs OUT_DIR/report.json from verify.mjs)
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { execSync } from 'node:child_process';
import { Storage } from '@google-cloud/storage';
import { buildChunks } from '../../src/generate.js';
import { resolveChunkHashes } from '../../src/accent.js';
import { headingTargets, headingSilences, applySilences } from '../../src/heading-silence.js';

const OUT = process.argv[2] || 'verify-out';
const report = JSON.parse(readFileSync(join(OUT, 'report.json'), 'utf-8'));
const dir = join(OUT, 'diag'); mkdirSync(dir, { recursive: true });
const bucket = new Storage().bucket(process.env.GCS_BUCKET || 'noble-imprint-audiobooks');
const base = `audio/${report.book}`;
const readJson = async p => JSON.parse((await bucket.file(p).download())[0].toString());
const manifest = await readJson(`${base}/manifest.json`);
const out = [];

for (const [n, f] of report.flagged.entries()) {
  const s = manifest.sessions.find(x => x.sessionFile === f.session);
  const slug = s.audioFile.replace(/\.mp3$/, '');
  const tts = await readJson(`${base}/${s.ttsFile}`);
  const b = buildChunks(tts.blocks, tts.plainText, s.chunkingStrategy, undefined, s.pauseStyle);
  const r = resolveChunkHashes(b.chunks, s.chunkKey || '', new Set(Object.keys(s.hashToFile)), s.accentTag || '');
  // Cuts for this chunk, exactly as assembled (heading order carried from chunk 0).
  const targets = headingTargets(tts.blocks), st = { next: 0 };
  let cuts = [];
  for (let c = 0; c <= f.chunk; c++) {
    const file = s.hashToFile[r.hashes[c]];
    const align = await readJson(`${base}/chunks/${slug}/${file}.align.json`).catch(() => null);
    const res = headingSilences(r.chunks[c], align, targets, st);
    if (c === f.chunk) cuts = res.cuts;
  }
  const file = s.hashToFile[r.hashes[f.chunk]];
  const orig = join(dir, `${n + 1}-orig.mp3`);
  await bucket.file(`${base}/chunks/${slug}/${file}.mp3`).download({ destination: orig });
  const align = await readJson(`${base}/chunks/${slug}/${file}.align.json`);
  // Level trace, first 0.6 s, 10 ms windows.
  const buf = execSync(`ffmpeg -v quiet -i "${orig}" -t 0.6 -ac 1 -ar 16000 -f f32le -`);
  const y = new Float32Array(buf.buffer, buf.byteOffset, buf.length / 4);
  const trace = [];
  for (let k = 0; k + 160 <= y.length; k += 160) { let e = 0; for (let j = 0; j < 160; j++) e += y[k + j] ** 2; trace.push(Math.round(10 * Math.log10(e / 160 + 1e-12))); }
  // First characters the alignment reports, with times.
  const chars = align.characters.slice(0, 45).map((ch, i) => `${ch}@${align.character_start_times_seconds[i].toFixed(2)}`).join(' ');
  const after = join(dir, `${n + 1}-after.wav`);
  applySilences(orig, after, cuts);
  // Listenable clips: first 3 s before, first 3 s + silence after.
  const name = `${n + 1}-${f.heading.replace(/[^A-Za-z0-9]+/g, '-').slice(0, 30)}`;
  execSync(`ffmpeg -v quiet -i "${orig}" -t 3 -b:a 128k "${join(dir, name + '-BEFORE.mp3')}" -y`);
  execSync(`ffmpeg -v quiet -i "${after}" -t ${(3 + cuts.reduce((a, c) => a + c.add, 0)).toFixed(2)} -b:a 128k "${join(dir, name + '-AFTER.mp3')}" -y`);
  execSync(`rm -f "${orig}" "${after}"`);
  out.push({ n: n + 1, session: f.session, chunk: f.chunk, heading: f.heading, cut: f.at, add: f.add, headingStartsPerAlignment: f.headingStarts,
    levelTrace10ms: trace, alignmentStart: chars });
  console.log(`${n + 1}. ${f.heading} — cut at ${f.at}s; trace: ${trace.slice(0, 40).join(' ')}`);
}
writeFileSync(join(dir, 'diag.json'), JSON.stringify(out, null, 1));
