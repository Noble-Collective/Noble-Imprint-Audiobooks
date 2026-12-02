/**
 * generate.js — Generate audiobook audio via ElevenLabs standard TTS API.
 *
 * Uses chunk-level change detection: each chapter is split into ~4,500-char
 * chunks at paragraph boundaries. Only chunks whose content hash changed
 * are regenerated. Unchanged chunks are downloaded from GCS. All chunks
 * are then concatenated into the final chapter MP3.
 *
 * Environment:
 *   ELEVENLABS_API_KEY - ElevenLabs API key
 *   GCS_BUCKET - GCS bucket name
 *   RESOURCES_PATH - path to checked-out Resources repo
 *   RESOURCES_TOKEN - GitHub PAT for committing back
 *   WORK_FILE - path to changed_sessions.json from detect-changes.js
 *
 * Accent re-render (plans/2026-10-26-accent-drift.md, src/accent.js, src/accent-redo.js):
 *   ACCENT_REDO_FILE - JSON list of stored chunk files to render again with the accent tag;
 *                      every other chunk must come from storage (else the run stops: no
 *                      unplanned spend) unless ACCENT_REDO_STRICT=false
 *   DRY_RUN=true     - (with ACCENT_REDO_FILE) print what would be rendered + its cost; no TTS,
 *                      no writes
 *   ACCENT_QC=true   - score every new take (scripts/accent-check/score.py); a take that still
 *                      sounds American is rendered again, up to ACCENT_QC_MAX_TAKES
 *   ACCENT_BACKUP_PREFIX - copy each replaced chunk here before it is deleted
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync, copyFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { Storage } from '@google-cloud/storage';
import { pause, stripPauses, pauseMarkupLengthAt, pauseStyleForModel, PAUSES, HEADING_PAUSE } from './pauses.js';
import { accentTagFor, pickChunk, reuseStoredChunks } from './accent.js';
import { narrationTempo, apiVoiceSettings, scaleTimestamps } from './tempo.js';
import { headingTargets, headingSilences, shiftAlignment, applySilences, refineCuts } from './heading-silence.js';
import { loadRedo, startScorer, ACCENT_QC_MAX_TAKES, isAmerican } from './accent-redo.js';

const API_BASE = 'https://api.elevenlabs.io/v1';
const API_KEY = process.env.ELEVENLABS_API_KEY;
const GCS_BUCKET = process.env.GCS_BUCKET || 'noble-imprint-audiobooks';
const CHUNK_SIZE = 4500;

const storage = new Storage();
const bucket = storage.bucket(GCS_BUCKET);

/**
 * Query ElevenLabs subscription for credit usage.
 * Returns { character_count, character_limit } or null on failure.
 */
export async function getCredits() {
  try {
    const res = await fetch(`${API_BASE}/user/subscription`, {
      headers: { 'xi-api-key': API_KEY },
    });
    if (!res.ok) return null;
    const data = await res.json();
    return {
      used: data.character_count || 0,
      limit: data.character_limit || 0,
      remaining: (data.character_limit || 0) - (data.character_count || 0),
    };
  } catch { return null; }
}

/**
 * Split text into chunks by walking through blocks linearly.
 *
 * Accumulates blocks into a chunk until one of two flush triggers:
 *   1. An H1/H2/H3 heading is reached — structural break
 *   2. Adding the next block would exceed TARGET_CHUNK_SIZE — size break
 *
 * Minimum size guard: never flush a chunk under MIN_CHUNK_SIZE chars,
 * even at a heading boundary — keeps chunks long enough for natural TTS.
 *
 * Uses block sub_type metadata (h1, h2, h3, p) from preprocessing.
 */
// LINEAR strategy (regular books): the validated ~800 target from the original design
// (a5311be). This session briefly dropped it to 400 as a Bible deceleration fix (5ceba5a),
// but the Bible now uses the SECTION strategy + MAX_GENERATION, so the linear path is
// restored to its shipped-library value.
const TARGET_CHUNK_SIZE = 800;
const MIN_CHUNK_SIZE = 250;
const FORCE_SPLIT_TYPES = new Set(['h1', 'h2', 'h3']); // structural heading levels — section
                                                       // BOUNDARIES (both strategies); h4–h6
                                                       // stay inline within their generation.

// SECTION strategy (Bible): a heading-span is one generation, but capped — a section over
// MAX_GENERATION is packed into sub-generations at verse/sentence boundaries, separated by a
// LIGHT seam (a breath, not a section pause). See plans/2026-08-12-audiobook-pipeline-
// reconciliation.md for the dry-run that fixed 2000 (2 Timothy splits 0; Proverbs tail ~31%).
const MAX_GENERATION = 2000;   // cap-split silence = PAUSES.breath (0.4s, pauses.js)

// Bumped when generation LOGIC changes in a way that would alter re-render output. Stamped
// into each book's manifest so staleness (shipped audio vs current logic) is queryable.
// 2026-10-15: pause kinds (pauses.js), opt-in text fixes, model-aware chunk key.
const PIPELINE_VERSION = '2026-10-15-pause-kinds-v1';

export function chunkText(plainText, maxChars = CHUNK_SIZE, blocks = null) {
  // If no blocks provided, fall back to paragraph splitting
  if (!blocks || blocks.length === 0) {
    return splitAtParagraphs(plainText, maxChars);
  }

  const chunks = [];
  let currentTexts = [];
  let currentLen = 0;
  let lastWasHeading = false;

  function flush() {
    if (currentTexts.length > 0) {
      chunks.push(currentTexts.join('\n\n'));
      currentTexts = [];
      currentLen = 0;
    }
  }

  for (const block of blocks) {
    const text = block.nodes[0].text;
    const addedLen = currentLen > 0 ? text.length + 2 : text.length; // +2 for \n\n separator

    const isHeading = FORCE_SPLIT_TYPES.has(block.sub_type);

    // Flush trigger 1: a heading ALWAYS starts a new chunk when the current chunk holds
    // real (non-heading) content — ignoring MIN. This keeps the heading's trailing break
    // MID-generation so the after-heading pause renders fully; without it, a short block
    // before the heading (e.g. 2 Tim 1:12, 185 chars < MIN) would tack the heading on and
    // push its trailing break to a trimmed generation edge → near-zero pause after it.
    // `!lastWasHeading` keeps ADJACENT headings together (e.g. chapter title + first
    // section heading) so we don't strand the title alone and weaken the pause between.
    if (isHeading && currentLen > 0 && !lastWasHeading) {
      flush();
    }

    // Flush trigger 2: adding this block would exceed target (if chunk is large enough)
    if (currentLen + addedLen > TARGET_CHUNK_SIZE && currentLen >= MIN_CHUNK_SIZE) {
      flush();
    }

    currentTexts.push(text);
    currentLen += currentLen > 0 ? text.length + 2 : text.length;
    lastWasHeading = isHeading;
  }
  flush();

  // If the last chunk is tiny, merge it into the previous one
  if (chunks.length > 1 && chunks[chunks.length - 1].length < MIN_CHUNK_SIZE) {
    const last = chunks.pop();
    chunks[chunks.length - 1] += '\n\n' + last;
  }

  return chunks.filter(c => c.trim());
}

/**
 * Split text at paragraph boundaries (greedy packing).
 */
function splitAtParagraphs(text, maxChars) {
  const paragraphs = text.split('\n\n').filter(p => p.trim());
  const chunks = [];
  let current = '';
  for (const para of paragraphs) {
    if (current.length + para.length + 2 > maxChars && current) {
      chunks.push(current.trim());
      current = para;
    } else {
      current += (current ? '\n\n' : '') + para;
    }
  }
  if (current.trim()) chunks.push(current.trim());
  return chunks;
}

// Split a paragraph's text into sentences at terminal punctuation (+ optional closing
// quote/bracket) followed by whitespace. NON-LOSSY: slices the input at each boundary so
// the concatenation of the parts always reconstructs the original text. (The previous
// `.match`-based version SILENTLY DROPPED any text that didn't fit the pattern — e.g. a
// decimal like "CC BY-SA 4.0" made it discard the whole sentence before it, which then
// vanished from the audio AND broke timestamp matching. See tests/split-sentences.test.mjs.)
export function splitSentences(text) {
  const parts = [];
  let last = 0;
  const boundary = /[.!?]+["'”’)\]]*\s+/g;
  let m;
  while ((m = boundary.exec(text)) !== null) {
    const end = m.index + m[0].length;
    const piece = text.slice(last, end).trim();
    if (piece) parts.push(piece);
    last = end;
  }
  const tail = text.slice(last).trim();
  if (tail) parts.push(tail);
  return parts.length ? parts : [text];
}

// Prevent any single generation from running long enough to "run out of battery":
// split content blocks whose text exceeds `target` into sentence-boundary pieces,
// greedily packed to ~target. Only splits at sentence boundaries (never mid-sentence),
// so prosody + timestamp/highlight matching stay intact. Headings/short blocks pass through.
export function splitLongBlocks(blocks, target) {
  const out = [];
  for (const b of blocks) {
    const text = b.nodes[0].text;
    if (b.sub_type !== 'p' || text.length <= target) { out.push(b); continue; }
    let cur = '';
    let piece = 0;
    // _splitCont marks the 2nd+ pieces of a split paragraph: a chunk that STARTS on one
    // was originally mid-paragraph continuous text, so its seam gets a lighter pause.
    const push = t => { out.push({ ...b, nodes: [{ ...b.nodes[0], text: t }], _splitCont: piece > 0 }); piece++; };
    for (const s of splitSentences(text)) {
      if (cur && cur.length + 1 + s.length > target) { push(cur); cur = s; }
      else { cur = cur ? cur + ' ' + s : s; }
    }
    if (cur) push(cur);
  }
  return out;
}

// Heading pause durations (seconds), MATCHING the standard pipeline's original break tags
// (preprocess-tts: h1=2s, h2=1.5s, h3-h6=1s). In the section strategy these are delivered as a
// mix of real concat silence (before a section) + <break> tags (after an in-generation heading),
// so they're reliable at any stability. Tunable "pause around headings, at will" knobs.
const HEADING_GAP = Object.fromEntries(
  Object.entries(HEADING_PAUSE).map(([h, kind]) => [h, PAUSES[kind].seconds]));   // pauses.js

// SECTION-strategy generations + per-boundary silence (Bible). A "section" is a heading-SPAN:
// a boundary heading (h1/h2/h3) + the blocks under it, up to the next boundary heading. Each
// section is ONE generation so the heading reads INLINE at verse pace (never the drawn-out
// isolated read). A section longer than `maxGeneration` is packed into sub-generations at
// verse/sentence boundaries. Pauses:
//   • before a section's first sub-gen    → concat silence = the section heading's duration
//   • before a later (cap-forced) sub-gen → a LIGHT seam (mid-section, continuous content)
//   • after ANY heading (incl. inline h4–h6) → a <break> tag inside the generation
// Both break and concat silence are sync-safe (alignment + concatenateChunks feed the
// timestamps; never a timestamp-only gap — see the CHUNK_GAP warning). Returns per generation:
//   texts[], gaps[] (silence before it), continuations[] (true = mid-section cap split, so it
//   flows continuously from the previous generation → keep prev/next_text there).
export function buildNaturalGenerations(blocks, maxGeneration = MAX_GENERATION, pauseStyle = 'ssml') {
  const isHeading = b => HEADING_GAP[b.sub_type] !== undefined;   // any heading h1–h6 (break-after)
  const isBoundary = b => FORCE_SPLIT_TYPES.has(b.sub_type);      // section boundary h1–h3 only

  // Group into sections at BOUNDARY headings (h1–h3). h4–h6 are NOT boundaries: they stay
  // inline in their section and just get a break-after like any in-generation heading.
  const sections = [];
  let cur = [];
  let lastWasBoundary = false;
  for (const b of blocks) {
    const boundary = isBoundary(b);
    if (boundary && cur.length > 0 && !lastWasBoundary) { sections.push(cur); cur = []; }
    cur.push(b);
    lastWasBoundary = boundary;
  }
  if (cur.length) sections.push(cur);

  const renderBlocks = group => group.map(b => {
    let t = stripPauses(b.nodes[0].text).trim();
    if (!t) return '';
    if (isHeading(b)) {
      if (!/[.!?:…—]$/.test(t)) t += '.';                       // period → clean read
      t += pause(HEADING_PAUSE[b.sub_type], pauseStyle);         // after-heading pause, in-generation
    }
    return t;
  }).filter(Boolean).join('\n\n');

  const texts = [];
  const gaps = [];
  const continuations = [];
  sections.forEach((sec, si) => {
    const firstBoundary = sec.find(isBoundary);
    const sectionGap = si === 0 ? 0 : (firstBoundary ? HEADING_GAP[firstBoundary.sub_type] : 0);

    // Cap: sentence-split any single block over the cap, then greedily pack whole blocks
    // (verses) into sub-generations of ≤ maxGeneration.
    const secBlocks = splitLongBlocks(sec, maxGeneration);
    const subs = [];
    let group = [];
    let len = 0;
    for (const b of secBlocks) {
      const bl = b.nodes[0].text.length;
      if (group.length && len + bl + 2 > maxGeneration) { subs.push(group); group = []; len = 0; }
      len += group.length ? bl + 2 : bl;
      group.push(b);
    }
    if (group.length) subs.push(group);

    subs.forEach((sub, subi) => {
      const txt = renderBlocks(sub);
      if (!txt) return;
      texts.push(txt);
      gaps.push(subi === 0 ? sectionGap : PAUSES.breath.seconds);
      continuations.push(subi > 0);   // later sub-gens flow from the previous generation
    });
  });

  return { texts, gaps, continuations };
}

// The TTS chunks (generations) for a session, exactly as main() sends them to ElevenLabs:
// texts + real silence before each + which ones continue mid-section. Pure — shared with
// the timestamps-only rebuild (src/rebuild-timestamps.js), which re-derives the chunks from a
// stored .tts.json and checks their hashes against the manifest before trusting them.
export function buildChunks(ttsBlocks, plainText, strategy, maxGeneration = MAX_GENERATION, pauseStyle = 'ssml') {
  let chunks, chunkGaps, continuations;
  if (strategy === 'section') {
    const gen = buildNaturalGenerations(ttsBlocks, maxGeneration, pauseStyle);
    chunks = gen.texts;
    chunkGaps = gen.gaps;
    continuations = gen.continuations;
  } else {
    // LINEAR strategy: chunk the plain text using stable heading-based boundaries.
    const splitBlocks = splitLongBlocks(ttsBlocks, TARGET_CHUNK_SIZE);
    // Texts of mid-paragraph continuation pieces — a chunk starting on one is an
    // artificial split inside a once-continuous paragraph, so it gets a lighter seam.
    const contTexts = new Set(splitBlocks.filter(b => b._splitCont).map(b => b.nodes[0].text));
    chunks = chunkText(plainText, CHUNK_SIZE, splitBlocks);
    // Seam pause: PREPEND a LEADING break to each non-first chunk so the model renders
    // the pause INSIDE that chunk's generation (captured in its audio + alignment +
    // ffprobe duration → timestamps stay consistent with CHUNK_GAP_SECONDS = 0; do NOT
    // use CHUNK_GAP — see its warning). Trailing breaks get trimmed at a generation's
    // end; leading breaks render. Skip heading-led chunks (already have a break).
    // Differentiated: 0.5s at real paragraph/section seams, 0.3s at mid-paragraph splits.
    const SEAM_BREAK = pause('seam', pauseStyle);
    const MID_SEAM_BREAK = pause('midSeam', pauseStyle);
    for (let i = 1; i < chunks.length; i++) {
      if (pauseMarkupLengthAt(chunks[i], 0)) continue; // heading-led chunk already has its break
      const firstBlock = chunks[i].split('\n\n')[0];
      chunks[i] = (contTexts.has(firstBlock) ? MID_SEAM_BREAK : SEAM_BREAK) + chunks[i];
    }
    chunkGaps = chunks.map(() => 0); // linear path uses in-audio leading breaks, no concat silence
    continuations = chunks.map(() => false);
  }
  return { chunks, chunkGaps, continuations };
}

// Chunk cache key. Historically the text alone — which silently reused audio across a model/
// voice/settings change whenever a chunk's text was identical (ELEVENLABS-MODELS.md §1). Any
// model OTHER than multilingual_v2 now folds model + voice + settings into the key, so its
// chunks can never collide with v2 audio; v2 keeps the text-only key, so every shipped hash
// (and so every cached v2 chunk) is unchanged. The key is stamped on the manifest session
// (`chunkKey`) so the timestamps-only rebuild can recompute the same hashes.
const LEGACY_MODEL = 'eleven_multilingual_v2';
export function chunkKey(meta, voiceId) {
  const model = meta?.model_id || LEGACY_MODEL;
  if (model === LEGACY_MODEL) return '';
  return `${model}|${voiceId}|${JSON.stringify(meta.voice_settings || {})}\n`;
}

export function hashChunk(text, key = '') {
  // A non-string key (e.g. the array index from `chunks.map(hashChunk)`) must never change
  // the hash — that idiom predates the key and would silently re-key every chunk.
  if (typeof key !== 'string') key = '';
  return createHash('sha256').update(key + text).digest('hex').slice(0, 16);
}

/**
 * Call ElevenLabs TTS with timestamps for a single text chunk.
 * Uses previous_text/next_text (text context) AND previous_request_ids (request
 * stitching — conditions on the actual audio of prior chunks) for prosody/pacing
 * continuity across chunk boundaries. See ElevenLabs "request stitching" docs.
 * Returns { audio: Buffer, alignment: {...}, requestId: string|null }
 */
async function generateChunk(text, voiceId, modelId, voiceSettings, outputFormat, previousText, nextText, previousRequestIds) {
  const body = {
    text,
    model_id: modelId || 'eleven_multilingual_v2',
    voice_settings: voiceSettings || { stability: 0.71, similarity_boost: 0.5, style: 0.0 },
  };
  if (previousText) body.previous_text = previousText;
  if (nextText) body.next_text = nextText;
  // Request stitching: condition on up to 3 most recent prior-chunk generations
  // (max allowed by the API) so tempo/prosody carries across the seam.
  if (previousRequestIds && previousRequestIds.length) {
    body.previous_request_ids = previousRequestIds.slice(-3);
  }

  const res = await fetch(
    `${API_BASE}/text-to-speech/${voiceId}/with-timestamps?output_format=${outputFormat || 'mp3_44100_128'}`,
    {
      method: 'POST',
      headers: { 'xi-api-key': API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }
  );
  if (!res.ok) {
    const body = await res.text();
    const isQuota = body.includes('quota_exceeded');
    const err = new Error(`TTS failed (status=${res.status}, statusText=${res.statusText}): ${body || '(empty response)'}`);
    err.status = isQuota ? 'quota' : res.status;
    throw err;
  }
  const requestId = res.headers.get('request-id') || null;
  const data = await res.json();
  return {
    audio: Buffer.from(data.audio_base64, 'base64'),
    alignment: data.alignment || null,
    requestId,
  };
}

export async function generateWithRetry(text, voiceId, modelId, voiceSettings, outputFormat, previousText, nextText, previousRequestIds, retries = 5) {
  const RETRYABLE_STATUS = new Set([429, 500, 502, 503]);
  for (let i = 0; i < retries; i++) {
    try {
      return await generateChunk(text, voiceId, modelId, voiceSettings, outputFormat, previousText, nextText, previousRequestIds);
    } catch (err) {
      const status = err.status;
      const isRetryable = RETRYABLE_STATUS.has(status) || status === 'quota';
      if (isRetryable && i < retries - 1) {
        // Quota errors get longer backoff (60s, 120s, 180s, 240s) to allow auto top-up
        // Server/rate errors get shorter backoff (3s, 9s, 27s, 81s)
        const wait = status === 'quota'
          ? (i + 1) * 60 * 1000
          : Math.pow(3, i + 1) * 1000;
        const label = status === 'quota' ? 'Quota exceeded (waiting for auto top-up)'
          : status === 429 ? 'Rate limited'
          : 'Server error (' + status + ')';
        console.log(`    ${label}, retrying in ${wait / 1000}s... (attempt ${i + 2}/${retries})`);
        await new Promise(r => setTimeout(r, wait));
      } else throw err;
    }
  }
}

/**
 * Build sentence-level timestamps from per-chunk character alignments.
 * Each chunk's alignment has character-level start/end times relative to chunk start.
 * We offset by cumulative chunk durations + silence gaps to get chapter-level times.
 */
// Leftover markdown in a sentence's DISPLAY text (the narrator never said it): a
// blockquote `>` with no space after it (">Disciples of Christ: >earnestly…"), a closing
// `###`, a leading list `- `. Only applied to the segment text the readers match against —
// the TTS text (and so every chunk hash) is untouched. A ` - ` inside a sentence is often
// real punctuation ("Fondations - L'Appel du Christ"), so only a LEADING marker goes.
export function cleanSegmentText(text) {
  const s = text
    .replace(/^>\s*/, '')
    .replace(/(\s)>(?=\S)/g, '$1')
    .replace(/^#{1,6}\s+/, '')
    .replace(/\s+#{1,6}\s*$/, '')
    .replace(/^-\s+/, '')
    .trim();
  return s || text;
}

const round2 = t => Math.round(t * 100) / 100;

// One segment per line, compact inside: readable diffs without per-word arrays exploding
// into thousands of pretty-printed lines. Any JSON reader is indifferent to the layout.
export function serializeTimestamps(timestamps) {
  const lines = timestamps.segments.map(s => '  ' + JSON.stringify(s));
  return '{"segments": [\n' + lines.join(',\n') + '\n]}\n';
}

// `opts.words` (Bible): also emit per-word times on each segment —
// `words: [[start, end, "word"], …]`, the app's optional contract (Noble-Imprint-App
// docs/AUDIOBOOKS.md §6d) that lets its A–B loop start a verse that begins mid-sentence
// exactly. Only where every character has a REAL alignment time and the spoken words are
// the segment's own words (not a heading read differently).
export function buildTimestampsFromAlignments(chunkAlignments, chunkTexts, chunkDurations, sentences, gaps, opts = {}) {
  // `gaps[c]` = seconds of REAL silence inserted before chunk c in the audio (gaps[0]=0).
  // Must be the ACTUAL durations returned by concatenateChunks so the timeline matches.
  gaps = gaps || chunkTexts.map(() => 0);
  // Build a chapter-level character timeline: for each character position in the
  // concatenated plain text, what's its absolute time in the chapter?
  const charTimes = []; // [{start, end}] for each character in plain text
  const charExact = []; // true = from an ElevenLabs alignment (not a proportional estimate)
  const charChunk = []; // chunk index of each character (opts.trace only)

  // The plain text is blocks joined by \n\n. Chunks are the plain text split at
  // paragraph boundaries. We need to map chunk characters back to plain text positions.
  let chapterOffset = 0; // cumulative time offset for current chunk

  const chunkBase = [];
  for (let c = 0; c < chunkAlignments.length; c++) {
    chunkBase.push(charTimes.length);
    chapterOffset += gaps[c] || 0; // inter-chunk silence sits BEFORE this chunk's audio
    const alignment = chunkAlignments[c];
    if (!alignment || !alignment.character_start_times_seconds) {
      // No alignment data — estimate proportionally for this chunk
      const chunkChars = chunkTexts[c].length;
      const duration = chunkDurations[c];
      for (let i = 0; i < chunkChars; i++) {
        charTimes.push({
          start: chapterOffset + (i / chunkChars) * duration,
          end: chapterOffset + ((i + 1) / chunkChars) * duration,
        });
        charExact.push(false);
        if (opts.trace) charChunk.push(-1);
      }
    } else {
      const starts = alignment.character_start_times_seconds;
      const ends = alignment.character_end_times_seconds;
      for (let i = 0; i < starts.length; i++) {
        charTimes.push({
          start: chapterOffset + starts[i],
          end: chapterOffset + ends[i],
        });
        charExact.push(true);
        if (opts.trace) charChunk.push(c);
      }
    }

    chapterOffset += chunkDurations[c];
  }

  // Now map sentences to character positions.
  // charTimes is a flat array of per-character timestamps across all chunks
  // (no separators). The plain text joins blocks with \n\n, and chunks are
  // joined with \n\n too. We need to find sentence positions in the chunk
  // text and convert to charTimes indices, skipping the \n\n separators.

  // Build two versions of the flat text:
  // 1. flatText: includes SSML break tags — matches charTimes indexing from ElevenLabs
  //    (ElevenLabs includes break tag characters in its alignment output)
  // 2. flatTextClean/flatCleanLower: stripped of break tags — used for matching
  //    sentence text which doesn't contain SSML tags
  const flatText = chunkTexts.join('');
  const flatTextClean = stripPauses(flatText);
  const flatCleanLower = flatTextClean.toLowerCase();

  // Build a mapping from clean text positions back to original flatText positions
  // so we can look up charTimes at the right index after matching in clean text
  const cleanToOriginal = [];
  let origIdx = 0;
  for (let ci = 0; ci < flatTextClean.length; ci++) {
    // Skip past any pause markup (<break …/> or [long pause]) in the original
    let skip;
    while (origIdx < flatText.length && (skip = pauseMarkupLengthAt(flatText, origIdx))) origIdx += skip;
    cleanToOriginal.push(origIdx);
    origIdx++;
  }

  const alignmentConsistent = charTimes.length === flatText.length;
  if (!alignmentConsistent) {
    console.log(`    Warning: charTimes (${charTimes.length}) != flatText (${flatText.length}) — using proportional fallback for mismatched chars`);
  }

  // Word times for the clean-text range [from, to): whitespace-separated words, each from
  // its first character's start to its last character's end. null = not exact enough.
  function wordsFor(from, to, text) {
    if (!alignmentConsistent) return null;
    const words = [];
    const re = /\S+/g;
    const slice = flatTextClean.slice(from, to);
    let m;
    while ((m = re.exec(slice)) !== null) {
      const a = cleanToOriginal[from + m.index];
      const b = cleanToOriginal[from + m.index + m[0].length - 1];
      if (a === undefined || b === undefined || !charExact[a] || !charExact[b]) return null;
      words.push([round2(charTimes[a].start), round2(charTimes[b].end), m[0]]);
    }
    // Word strings are the segment's own words (the needle matched case-insensitively).
    const own = text.split(/\s+/).filter(Boolean);
    if (own.length !== words.length) return null;
    own.forEach((w, i) => { words[i][2] = w; });
    return words;
  }

  // Last-resort matching IGNORING WHITESPACE: a long paragraph split between two chunks can
  // lose the space at the seam ("mandrakes.”When Jacob", Come, Let Us Adore Him 2026-11-25)
  // while the sentence index keeps it as one sentence. Used only when the exact search finds
  // nothing anywhere, so every sentence that matched before is timed exactly as before.
  let noWs = null, noWsToClean = null;
  function findIgnoringWhitespace(needle, from) {
    if (!noWs) {
      const out = []; noWsToClean = [];
      for (let i = 0; i < flatCleanLower.length; i++) if (!/\s/.test(flatCleanLower[i])) { out.push(flatCleanLower[i]); noWsToClean.push(i); }
      noWs = out.join('');
    }
    const n = needle.replace(/\s+/g, '');
    if (!n) return null;
    let k = 0; while (k < noWsToClean.length && noWsToClean[k] < from) k++;
    let at = noWs.indexOf(n, k);
    if (at < 0) at = noWs.indexOf(n);
    if (at < 0) return null;
    const start = noWsToClean[at], end = noWsToClean[at + n.length - 1];
    return { idx: start, len: end - start + 1 };
  }

  const segments = [];
  let searchFrom = 0;

  for (const sent of sentences) {
    // Search in the clean (tag-stripped) text, case-insensitive, for what the narrator
    // SAID (`matchText` — a heading read differently from its display text), falling back
    // to the display text. Defense-in-depth: strip any SSML break tags from the needle too,
    // so a leaked tag can never break matching even if upstream sentence-cleaning regresses.
    const spokenText = stripPauses(sent.matchText || sent.text);
    const needle = spokenText.toLowerCase();
    let cleanIdx = flatCleanLower.indexOf(needle, searchFrom);
    let matchLen = needle.length;

    // If not found forward, try from the beginning
    if (cleanIdx < 0 && searchFrom > 0) {
      cleanIdx = flatCleanLower.indexOf(needle);
    }

    // If found but jumped far ahead, check if there's a closer match
    // (handles duplicates like "Personal Testimony" appearing multiple times)
    if (cleanIdx > searchFrom + 500) {
      const earlier = flatCleanLower.indexOf(needle, Math.max(0, searchFrom - 50));
      if (earlier >= 0 && earlier < cleanIdx) cleanIdx = earlier;
    }

    let loose = false;
    if (cleanIdx < 0) {
      const m = findIgnoringWhitespace(needle, searchFrom);
      if (m) { cleanIdx = m.idx; matchLen = m.len; loose = true; }
    }

    if (opts.stats) opts.stats[cleanIdx < 0 ? 'estimated' : 'matched']++;
    if (cleanIdx < 0) {
      // Sentence not found — use proportional estimate
      const proportion = segments.length / Math.max(sentences.length, 1);
      const totalDuration = chapterOffset; // per-chunk gaps already fold into chapterOffset
      segments.push({
        start: Math.round(proportion * totalDuration * 100) / 100,
        end: Math.round(((segments.length + 1) / sentences.length) * totalDuration * 100) / 100,
        blockIndex: sent.blockIndex,
        sentenceIndex: sent.sentenceIndex,
        text: cleanSegmentText(sent.text),
      });
      searchFrom = cleanIdx >= 0 ? cleanIdx + needle.length : searchFrom;
      continue;
    }

    // Map clean text positions back to original positions for charTimes lookup
    const startChar = cleanToOriginal[cleanIdx] || 0;
    const endCleanIdx = cleanIdx + matchLen - 1;
    const endChar = endCleanIdx < cleanToOriginal.length ? cleanToOriginal[endCleanIdx] : startChar + matchLen;
    searchFrom = cleanIdx + matchLen;

    // Look up times from charTimes array
    const startTime = startChar < charTimes.length ? charTimes[startChar].start : 0;
    const endTime = endChar < charTimes.length ? charTimes[endChar].end : startTime + 1;

    const text = cleanSegmentText(sent.text);
    const seg = {
      start: round2(startTime),
      end: round2(endTime),
      blockIndex: sent.blockIndex,
      sentenceIndex: sent.sentenceIndex,
      text,
    };
    // opts.trace (rebuild calibration): which chunk the segment starts/ends in and its
    // chunk-relative times, so the rebuild can solve chunk offsets from a published file.
    if (opts.trace && startChar < charTimes.length && endChar < charTimes.length &&
        charChunk[startChar] >= 0 && charChunk[startChar] === charChunk[endChar]) {
      const c = charChunk[startChar];
      Object.defineProperty(seg, 'trace', { enumerable: false, value: {
        chunk: c, relStart: chunkAlignments[c].character_start_times_seconds[startChar - chunkBase[c]],
        relEnd: chunkAlignments[c].character_end_times_seconds[endChar - chunkBase[c]] } });
    }
    if (opts.words && !loose && needle === sent.text.toLowerCase() && text === sent.text) {
      const words = wordsFor(cleanIdx, cleanIdx + needle.length, sent.text);
      if (words) seg.words = words;
    }
    segments.push(seg);
  }

  // Validation guard — HARD-FAIL on the failure modes that caused the Seneca/L'Appel
  // highlighting bug so they can never ship silently again. This throws BEFORE the
  // caller uploads the timestamps, so corrupt data is never published; the error
  // propagates to main().catch → process.exit(1), turning the CI run red.
  //   1. leftover SSML / custom tags in a sentence (must have been stripped upstream)
  //   2. non-monotonic / overlapping segment start times
  // A bare '<' that is NOT one of our tags (e.g. a literal "<https://…>" URL in
  // front-matter) is a non-fatal warning, not a failure.
  const LEFTOVER_TAG = /<\s*\/?\s*(break|sup|br|Question|Callout|ChapterNum)\b|\[(?:short |long )?pause\]/i;
  const fatal = [];
  for (let i = 0; i < segments.length; i++) {
    const t = segments[i].text || '';
    if (LEFTOVER_TAG.test(t)) {
      fatal.push(`segment ${i}: leftover markup ${JSON.stringify(t.slice(0, 60))}`);
    } else if (/</.test(t)) {
      console.warn(`    [validate] note: segment ${i} contains '<' (non-tag, allowed): ${JSON.stringify(t.slice(0, 60))}`);
    }
    if (i > 0 && segments[i].start < segments[i - 1].start - 0.5) {
      fatal.push(`segment ${i}: OUT-OF-ORDER start ${segments[i].start} < prev ${segments[i - 1].start} — ${JSON.stringify(t.slice(0, 50))}`);
    }
  }
  if (fatal.length > 0) {
    for (const f of fatal) console.error(`    [validate] FATAL ${f}`);
    throw new Error(`Timestamp validation failed: ${fatal.length} issue(s). Aborting before upload so corrupt timestamps are not published.`);
  }

  return { segments };
}

// Inter-chunk pauses are done via REAL silence: concatenateChunks() interleaves matched
// silence MP3s into the `-c copy` byte-concat and RETURNS the actual probed durations, which
// are then handed to buildTimestampsFromAlignments — so the gap lives in BOTH the audio and
// the timestamps, from the same numbers. ⚠️ HISTORY: an earlier version had a lone
// CHUNK_GAP_SECONDS constant that ONLY the timestamp math used while concat added no silence
// — the timestamps drifted +gap per boundary and the web highlight desynced. Never split the
// two again: whatever silence goes in the audio MUST be the same value the timestamps use
// (that's why concatenateChunks returns actualGaps).

// Loudness normalization (EBU R128). Target matches the existing library (~-20 LUFS), so
// books line up in volume regardless of how quiet/hot a given voice renders (e.g. the "Ali"
// Bible voice rendered ~-37 LUFS — far too soft). Only files OUTSIDE the ±tolerance band are
// re-encoded; in-band audio is left byte-for-byte untouched, so this never needlessly
// re-encodes the already-correct library and can't drift a book's level on a partial regen.
const TARGET_LUFS = -20;
const TARGET_TP = -1.5;
const TARGET_LRA = 11;
const LOUDNESS_TOLERANCE = 2; // LUFS

// Concatenate chunks, optionally inserting real silence BEFORE a chunk. `gaps[i]` =
// desired seconds of silence before chunk i (gaps[0] ignored). Silence is a matched-format
// silence via the concat FILTER (re-encode once) rather than interleaving silence MP3s into a
// -c copy byte-concat: libmp3lame silence files carry a Xing/LAME info header, and a header
// frame landing MID-stream makes players mis-read duration and stop early ("only got to verse
// one, everything fast"). The filter decodes everything → inserts sample-exact silence →
// encodes ONE clean stream. Returns the (exact) gap per chunk so timestamps use the same
// numbers as the audio. gaps[i] = seconds of silence before chunk i (gaps[0] ignored).
// `tailSeconds` = silence appended after the last chunk (PAUSES.chapterEnd), in the same
// single encode. Timestamps are unaffected (measured from the start).
export function concatenateChunks(chunkPaths, outputPath, tmpDir, gaps, tailSeconds = 0) {
  gaps = gaps || chunkPaths.map(() => 0);
  if (chunkPaths.length === 1 && !(tailSeconds > 0) && chunkPaths[0].endsWith('.mp3')) { copyFileSync(chunkPaths[0], outputPath); return chunkPaths.map(() => 0); }
  // Match the chunk audio format so the concat filter's silence lines up.
  let sr = 44100, chn = 1;
  try {
    const pr = execSync(`ffprobe -v quiet -select_streams a:0 -show_entries stream=sample_rate,channels -of csv=p=0 "${chunkPaths[0]}"`, { encoding: 'utf-8' }).trim().split(',');
    if (pr[0]) sr = parseInt(pr[0], 10);
    if (pr[1]) chn = parseInt(pr[1], 10);
  } catch { /* defaults */ }
  const cl = chn === 1 ? 'mono' : 'stereo';
  const inputs = [];   // ffmpeg -i args, in order
  const labels = [];   // [k:a] stream labels, in concat order
  const actualGaps = chunkPaths.map(() => 0);
  let idx = 0;
  for (let i = 0; i < chunkPaths.length; i++) {
    const g = i > 0 ? (gaps[i] || 0) : 0;
    if (g > 0) {
      inputs.push(`-f lavfi -t ${g} -i anullsrc=r=${sr}:cl=${cl}`);
      labels.push(`[${idx}:a]`); idx++;
      actualGaps[i] = g; // sample-exact from the filter
    }
    inputs.push(`-i "${chunkPaths[i]}"`);
    labels.push(`[${idx}:a]`); idx++;
  }
  if (tailSeconds > 0) {
    inputs.push(`-f lavfi -t ${tailSeconds} -i anullsrc=r=${sr}:cl=${cl}`);
    labels.push(`[${idx}:a]`); idx++;
  }
  const filter = `${labels.join('')}concat=n=${labels.length}:v=0:a=1[out]`;
  execSync(`ffmpeg ${inputs.join(' ')} -filter_complex "${filter}" -map "[out]" -c:a libmp3lame -b:a 128k "${outputPath}" -y`, { stdio: 'pipe' });
  return actualGaps;
}

// Measure a file's integrated loudness (LUFS) + true peak via loudnorm's analysis pass.
function measureLoudness(path) {
  try {
    const out = execSync(
      `ffmpeg -hide_banner -i "${path}" -af loudnorm=I=${TARGET_LUFS}:TP=${TARGET_TP}:LRA=${TARGET_LRA}:print_format=json -f null - 2>&1`,
      { encoding: 'utf-8', maxBuffer: 32 * 1024 * 1024 }
    );
    const j = JSON.parse(out.slice(out.lastIndexOf('{'), out.lastIndexOf('}') + 1));
    return {
      input_i: parseFloat(j.input_i), input_tp: parseFloat(j.input_tp),
      input_lra: parseFloat(j.input_lra), input_thresh: parseFloat(j.input_thresh),
      target_offset: parseFloat(j.target_offset),
    };
  } catch (e) {
    console.warn(`    [loudness] measurement failed: ${e.message}`);
    return null;
  }
}

// Normalize a chapter MP3 to TARGET_LUFS in place — but ONLY if it's outside the ±tolerance
// band. Gain-only (two-pass linear loudnorm) so duration is preserved and the sentence
// timestamps (built from per-chunk alignments, not this file) stay valid.
export function normalizeLoudness(path) {
  const m = measureLoudness(path);
  if (!m || !isFinite(m.input_i)) {
    console.log(`    Loudness: unmeasured — left as-is`);
    return;
  }
  if (Math.abs(m.input_i - TARGET_LUFS) <= LOUDNESS_TOLERANCE) {
    console.log(`    Loudness: ${m.input_i.toFixed(1)} LUFS (within ±${LOUDNESS_TOLERANCE} of ${TARGET_LUFS}) — no normalization`);
    return;
  }
  const tmp = path + '.norm.mp3';
  const filter = `loudnorm=I=${TARGET_LUFS}:TP=${TARGET_TP}:LRA=${TARGET_LRA}` +
    `:measured_I=${m.input_i}:measured_TP=${m.input_tp}:measured_LRA=${m.input_lra}` +
    `:measured_thresh=${m.input_thresh}:offset=${m.target_offset}:linear=true`;
  execSync(`ffmpeg -hide_banner -i "${path}" -af "${filter}" -ar 44100 -b:a 128k "${tmp}" -y`, { stdio: 'pipe' });
  renameSync(tmp, path);
  console.log(`    Loudness: ${m.input_i.toFixed(1)} → ${TARGET_LUFS} LUFS (normalized)`);
}

// Slow (or speed) a chapter MP3 in place — v4 has no speed setting, so a book's
// voice_settings.speed is applied here instead (tempo.js). Pitch-preserving; the caller
// stretches the timestamps by 1/tempo.
export function applyTempo(path, tempo) {
  if (!tempo || tempo === 1) return;
  const tmp = path + '.tempo.mp3';
  execSync(`ffmpeg -hide_banner -i "${path}" -af atempo=${tempo} -b:a 128k "${tmp}" -y`, { stdio: 'pipe' });
  renameSync(tmp, path);
  console.log(`    Tempo: ${tempo} (after rendering; v4 has no speed setting)`);
}

/**
 * Publish one chapter: timestamps are built (and validated — buildTimestampsFromAlignments
 * throws) BEFORE anything is uploaded, so a failure leaves the live chapter exactly as it was.
 * Before 2026-12-02 the MP3 went up first: Come, Let Us Adore Him run 45628944512 failed
 * Part Two's validation with the new audio already live beside the old timestamps.
 * `buildTimestamps` = () => timestamps (or null: a chapter with no sentences).
 */
export async function publishChapter({ files, dest, tts, buildTimestamps, upload }) {
  const timestamps = buildTimestamps ? buildTimestamps() : null;   // may throw: nothing uploaded
  if (timestamps) writeFileSync(files.timestamps, serializeTimestamps(timestamps));
  writeFileSync(files.tts, JSON.stringify(tts, null, 2));
  await upload(files.audio, dest.audio);
  if (timestamps) await upload(files.timestamps, dest.timestamps);
  await upload(files.tts, dest.tts);
  return { segments: timestamps ? timestamps.segments.length : 0 };
}

async function gcsRetry(fn, label, retries = 3) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const status = err.code || err.response?.status || err.status || 'unknown';
      const msg = err.message || '';
      console.error(`    GCS ${label} failed (attempt ${attempt}/${retries}): status=${status} ${msg.slice(0, 200)}`);
      if (attempt === retries) throw err;
      const delay = 2000 * Math.pow(2, attempt - 1);
      console.warn(`    Retrying in ${delay}ms...`);
      await new Promise(r => setTimeout(r, delay));
    }
  }
}

async function uploadToGCS(localPath, gcsPath) {
  await gcsRetry(() => bucket.upload(localPath, { destination: gcsPath }), 'upload');
  console.log(`    Uploaded: gs://${GCS_BUCKET}/${gcsPath}`);
}

async function downloadFromGCS(gcsPath, localPath) {
  await gcsRetry(() => bucket.file(gcsPath).download({ destination: localPath }), 'download');
}

/**
 * Build a hash→GCS filename map from the manifest for a session.
 * Supports both old format (chunkHashes: {"0":"abc"}) and new format (hashToFile: {"abc":"abc.mp3"}).
 */
function getExistingHashMap(manifest, sessionFile) {
  if (!manifest) return {};
  const session = manifest.sessions.find(s => s.sessionFile === sessionFile);
  if (!session) return {};
  // New format: hash → GCS filename
  if (session.hashToFile) return session.hashToFile;
  // Old format: index → hash — convert to hash → old index-based filename
  if (session.chunkHashes) {
    const map = {};
    for (const [idx, hash] of Object.entries(session.chunkHashes)) {
      map[hash] = `${String(idx).padStart(3, '0')}`;
    }
    return map;
  }
  return {};
}

async function updateManifest(bookSlugPath, bookRepoPath, sessions) {
  const manifestPath = `audio/${bookSlugPath}/manifest.json`;
  let manifest;
  try {
    const [contents] = await bucket.file(manifestPath).download();
    manifest = JSON.parse(contents.toString());
  } catch {
    manifest = { bookPath: bookRepoPath, sessions: [], totalDurationSeconds: 0 };
  }

  for (const s of sessions) {
    const idx = manifest.sessions.findIndex(e => e.sessionFile === s.sessionFile);
    if (idx >= 0) manifest.sessions[idx] = s;
    else manifest.sessions.push(s);
  }

  manifest.sessions.sort((a, b) => a.sessionFile.localeCompare(b.sessionFile));
  manifest.totalDurationSeconds = manifest.sessions.reduce((sum, s) => sum + (s.durationSeconds || 0), 0);

  const tmpPath = join('/tmp', 'manifest.json');
  writeFileSync(tmpPath, JSON.stringify(manifest, null, 2));
  await uploadToGCS(tmpPath, manifestPath);
  return manifest;
}

async function main() {
  const workFile = process.env.WORK_FILE || join(process.env.RUNNER_TEMP || '/tmp', 'changed_sessions.json');
  const workItems = JSON.parse(readFileSync(workFile, 'utf-8'));

  // Log trigger source
  const triggerEvent = process.env.GITHUB_EVENT_NAME || 'unknown';
  const bookFilter = process.env.BOOK_PATH_FILTER || '(all books)';
  const forceRegen = process.env.FORCE_REGENERATE === 'true';
  console.log(`[AUDIT] Trigger: ${triggerEvent} | Book filter: ${bookFilter} | Force: ${forceRegen}`);

  if (workItems.length === 0) {
    console.log('No work to do.');
    return;
  }

  // Snapshot credits before generation
  const creditsBefore = await getCredits();
  if (creditsBefore) {
    console.log(`[AUDIT] Credits before: ${creditsBefore.remaining.toLocaleString()} remaining (${creditsBefore.used.toLocaleString()} / ${creditsBefore.limit.toLocaleString()})`);
  }

  const bookGroups = {};
  for (const item of workItems) {
    if (!bookGroups[item.bookRepoPath]) bookGroups[item.bookRepoPath] = [];
    bookGroups[item.bookRepoPath].push(item);
  }

  let grandTotalChars = 0, grandTotalDuration = 0, grandTotalRegen = 0, grandTotalReused = 0, grandTotalSessions = 0;

  // Accent re-render: which stored chunks to render again; dry run; the drift check.
  const REDO = loadRedo();
  const dryRun = !!REDO && process.env.DRY_RUN === 'true';
  const strictRedo = process.env.ACCENT_REDO_STRICT !== 'false';
  const scorer = !dryRun && process.env.ACCENT_QC === 'true' ? startScorer() : null;
  const backupPrefix = process.env.ACCENT_BACKUP_PREFIX || '';
  const qcReport = [];
  const dry = { chunks: 0, chars: 0, unexpected: 0, unmatched: 0 };
  if (REDO) console.log(`[REDO] ${REDO.count} stored chunk(s) listed for re-render${dryRun ? ' — DRY RUN (no TTS, no writes)' : ''}${scorer ? ', drift check ON' : ''}`);

  for (const [bookRepoPath, items] of Object.entries(bookGroups)) {
    const bookSlugPath = items[0].bookSlugPath;
    const meta = items[0].meta;
    const tmpDir = join('/tmp', 'audiobook', bookSlugPath);
    mkdirSync(tmpDir, { recursive: true });

    console.log(`\nProcessing book: ${bookRepoPath}`);
    console.log(`  Voice: ${meta.voice_id}`);
    console.log(`  Model: ${meta.model_id || 'eleven_multilingual_v2'}`);
    console.log(`  ${items.length} session(s) to generate`);

    // Load existing manifest for chunk-level comparison
    let existingManifest = null;
    try {
      const [contents] = await bucket.file(`audio/${bookSlugPath}/manifest.json`).download();
      existingManifest = JSON.parse(contents.toString());
    } catch { /* no manifest yet */ }

    const sessionResults = [];

    for (const item of items) {
      const slug = item.sessionFile.replace('.md', '').toLowerCase().replace(/['']/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      const voiceId = (meta.voice_test_map && meta.voice_test_map[item.sessionFile]) || meta.voice_id;
      console.log(`\n  Chapter: ${item.chapterName} (${item.sessionFile})`);
      console.log(`    Voice: ${voiceId}`);

      // CHUNKING STRATEGY (meta.chunking_strategy): "section" (Bible) groups each heading-span
      // into a generation read INLINE, capped at MAX_GENERATION with sub-generations at verse
      // boundaries; pauses are concat silence before a section + <break> after in-generation
      // headings + a light seam at cap splits. "linear" (regular books) packs blocks to
      // ~TARGET_CHUNK_SIZE with heading-led chunks + in-audio leading-break seams. Back-compat:
      // legacy `natural_mode: true` maps to "section". Both feed the same concat + timestamp core.
      const strategy = meta.chunking_strategy || (meta.natural_mode === true ? 'section' : 'linear');
      // Pause markup the model understands (pauses.js): <break> for v2, [long pause] tags for v4.
      const pauseStyle = meta.pause_style || pauseStyleForModel(meta.model_id);
      const { chunks, chunkGaps, continuations } = buildChunks(
        item.ttsBlocks, item.plainText, strategy, meta.max_generation || MAX_GENERATION, pauseStyle);
      if (strategy === 'section') {
        const capSplits = continuations.filter(Boolean).length;
        console.log(`    SECTION strategy: ${chunks.length} generation(s)${capSplits ? `, ${capSplits} cap-split` : ''}, silences ${chunkGaps.filter(g => g > 0).map(g => g + 's').join('/')}`);
      }
      const key = chunkKey(meta, voiceId);

      // Build hash→file map from existing manifest (supports old and new format)
      const existingHashMap = getExistingHashMap(existingManifest, item.sessionFile);

      // Per chunk: reuse the stored take (tagged preferred), or render — with the accent tag
      // where the voice needs one (accent.js). chunks[] becomes the NARRATED text (tag
      // included) because the alignment, the hash and the timestamps all index by it.
      const accentTag = accentTagFor(meta, voiceId);
      const redoSet = REDO ? REDO.forSession(bookSlugPath, item.sessionFile) : new Set();
      const baseChunks = chunks.slice();
      const picks = baseChunks.map(text => pickChunk({ text, key, tag: accentTag, existing: existingHashMap, redo: redoSet, force: forceRegen }));
      picks.forEach((p, c) => { chunks[c] = p.text; });
      const chunkHashes = picks.map(p => p.hash);
      const gcsChunksDir = `audio/${bookSlugPath}/chunks/${slug}`;
      // Chunks a failed earlier run stored but never put in the manifest (accent.js).
      const foundStored = await reuseStoredChunks(picks,
        async h => (await bucket.file(`${gcsChunksDir}/${h}.mp3`).exists())[0],
        { force: forceRegen, redo: !!REDO });
      if (foundStored) console.log(`    ${foundStored} chunk(s) already in storage from an earlier run — reused`);
      // Re-assemble only (detect-changes REASSEMBLE): never spend — stop if any chunk would render.
      if (process.env.REASSEMBLE === 'true') {
        const missing = picks.filter(p => !p.reuse).length;
        if (missing) throw new Error(`REASSEMBLE: ${missing} chunk(s) of ${item.sessionFile} are not stored and would be rendered — stopping before any spend`);
      }
      if (REDO) {
        const listedHere = new Set();
        picks.forEach((p, c) => {
          const f0 = existingHashMap[hashChunk(baseChunks[c], key)], f1 = existingHashMap[p.hash];
          if (redoSet.has(f0)) listedHere.add(f0);
          if (redoSet.has(f1)) listedHere.add(f1);
          if (p.reuse) return;
          const planned = redoSet.has(f0) || redoSet.has(f1);
          const spoken = stripPauses(p.text).length;
          console.log(`    [REDO] chunk ${c + 1}/${chunks.length} ${planned ? 're-render' : 'NOT LISTED, not in storage'} (${spoken} spoken chars)${accentTag ? ' tagged' : ''}`);
          if (!planned) {
            dry.unexpected++;
            if (strictRedo && !dryRun) throw new Error(`${bookSlugPath} ${item.sessionFile} chunk ${c + 1} is not on the re-render list and not in storage — stopping before unplanned spend (ACCENT_REDO_STRICT=false to allow)`);
          }
          dry.chunks++; dry.chars += spoken;
        });
        for (const f of redoSet) if (!listedHere.has(f)) {
          dry.unmatched++;
          console.log(`    [REDO] listed file ${f} is not a chunk of this chapter any more (content changed?) — skipped`);
        }
        if (dryRun) continue;
      }

      let regeneratedCount = 0;
      let reusedCount = 0;
      const chunkPaths = [];
      const chunkAlignments = [];
      const newHashToFile = {};
      // Request-stitching chain: request_ids of chunks GENERATED this run, in order.
      // Reset when a chunk is reused from cache (we have no live request_id for it,
      // and IDs expire ~2h) so we never stitch across a cached gap.
      const generatedRequestIds = [];

      for (let c = 0; c < chunks.length; c++) {
        const hash = chunkHashes[c];
        const gcsName = hash; // use content hash as filename for stability
        const chunkPath = join(tmpDir, `${slug}_chunk_${hash}.mp3`);
        const chunkAlignPath = join(tmpDir, `${slug}_chunk_${hash}.align.json`);
        chunkPaths.push(chunkPath);

        // Check if this chunk's content hash exists in any previous chunk (regardless of index).
        // force_regenerate bypasses chunk-level reuse too, so a forced run truly re-does TTS
        // even when the chunk text is unchanged (e.g. after a generation-code change).
        const existingFile = picks[c].reuse;
        if (existingFile) {
          try {
            await downloadFromGCS(`${gcsChunksDir}/${existingFile}.mp3`, chunkPath);
            try {
              await downloadFromGCS(`${gcsChunksDir}/${existingFile}.align.json`, chunkAlignPath);
              chunkAlignments.push(JSON.parse(readFileSync(chunkAlignPath, 'utf-8')));
            } catch {
              chunkAlignments.push(null);
            }
            // Re-upload under new hash-based name if it was stored under old index-based name
            if (existingFile !== gcsName) {
              await uploadToGCS(chunkPath, `${gcsChunksDir}/${gcsName}.mp3`);
              if (chunkAlignments[chunkAlignments.length - 1]) {
                await uploadToGCS(chunkAlignPath, `${gcsChunksDir}/${gcsName}.align.json`);
              }
            }
            newHashToFile[hash] = gcsName;
            reusedCount++;
            generatedRequestIds.length = 0; // cached gap breaks the stitch chain
            continue;
          } catch {
            // Chunk file missing in GCS — regenerate
          }
        }

        // Generate this chunk with timestamps, providing surrounding text for prosody
        // plus request stitching to the prior chunks generated in this run.
        // Stitching is on by default; set audiobook.request_stitching:false to disable.
        const stitchEnabled = meta.request_stitching !== false;
        const prevIds = stitchEnabled ? generatedRequestIds : [];
        // previous_text/next_text condition a chunk's edges on the neighboring text to smooth a
        // CONTINUOUS seam. Only supply them where the audio actually flows: LINEAR chunks always
        // flow (leading-break seams); SECTION generations flow ONLY across a cap-forced light seam
        // (continuations[]), NOT across a deliberate section pause — there, next_text made a
        // generation ANTICIPATE the next section's first word and bled a fricative onset into its
        // tail (an "f" from the following "Faithfulness" heading, just before the pause). Request
        // stitching (previous_request_ids, audio-based tempo continuity) is kept regardless and
        // doesn't bleed words.
        const flowsFromPrev = strategy === 'section' ? !!continuations[c] : c > 0;
        const flowsIntoNext = strategy === 'section' ? !!continuations[c + 1] : c < chunks.length - 1;
        // Context text without the accent tag (it isn't narration).
        const prevText = (flowsFromPrev && c > 0) ? baseChunks[c - 1].slice(-200) : undefined;
        const nextChunkText = (flowsIntoNext && c < chunks.length - 1) ? baseChunks[c + 1].slice(0, 200) : undefined;
        console.log(`    Chunk ${c + 1}/${chunks.length} (${chunks[c].length} chars)${chunks[c] !== baseChunks[c] ? ' [accent tag]' : ''}${prevIds.length ? ` — stitched to ${Math.min(3, prevIds.length)} prior` : ''} — generating...`);
        const render = () => generateWithRetry(
          chunks[c], voiceId, meta.model_id, apiVoiceSettings(meta.model_id, meta.voice_settings),
          meta.output_format || 'mp3_44100_128', prevText, nextChunkText, prevIds
        );
        let result = await render();
        // Drift check: score the take; one that still sounds American is rendered again
        // (kept: the least American take). Tagged takes drifted ~1 in 43 in the experiments.
        if (scorer && accentTag) {
          const takes = [];
          for (let t = 1; ; t++) {
            writeFileSync(chunkPath, result.audio);
            const s = await scorer.score(chunkPath);
            takes.push({ take: t, result, score: s });
            console.log(`      drift check take ${t}: american ${Math.round(s.americanShare * 100)}%, match ${s.meanSim} → ${isAmerican(s) ? 'AMERICAN' : 'ok'}`);
            if (!isAmerican(s) || t >= ACCENT_QC_MAX_TAKES) break;
            result = await render();
          }
          const best = takes.reduce((a, b) => (b.score.americanShare < a.score.americanShare
            || (b.score.americanShare === a.score.americanShare && b.score.meanSim > a.score.meanSim) ? b : a));
          result = best.result;
          qcReport.push({ book: bookSlugPath, session: item.sessionFile, chunk: c + 1, of: chunks.length, file: gcsName,
            chars: stripPauses(chunks[c]).length, kept: best.take, stillAmerican: isAmerican(best.score),
            takes: takes.map(x => ({ take: x.take, americanShare: x.score.americanShare, lowShare: x.score.lowShare, meanSim: x.score.meanSim, pieces: x.score.pieces })) });
        }
        if (result.requestId) generatedRequestIds.push(result.requestId);
        writeFileSync(chunkPath, result.audio);
        chunkAlignments.push(result.alignment);
        regeneratedCount++;

        // Upload with hash-based filename
        await uploadToGCS(chunkPath, `${gcsChunksDir}/${gcsName}.mp3`);
        if (result.alignment) {
          writeFileSync(chunkAlignPath, JSON.stringify(result.alignment));
          await uploadToGCS(chunkAlignPath, `${gcsChunksDir}/${gcsName}.align.json`);
        }
        newHashToFile[hash] = gcsName;

        if (c < chunks.length - 1) await new Promise(r => setTimeout(r, 500));
      }

      console.log(`    ${chunks.length} chunks: ${regeneratedCount} generated, ${reusedCount} reused`);

      // v4 linear: real silence before headings (the model skips the pause tag there —
      // heading-silence.js). On local copies only; stored chunks are untouched.
      if (pauseStyle === 'tags' && strategy === 'linear' && meta.heading_silence !== false) {
        const targets = headingTargets(item.ttsBlocks);
        const st = { next: 0 };
        let n = 0, added = 0, skipped = 0;
        for (let c = 0; c < chunks.length; c++) {
          const found = headingSilences(chunks[c], chunkAlignments[c], targets, st).cuts;
          if (!found.length) continue;
          const { cuts, dropped } = refineCuts(chunkPaths[c], found);
          for (const d of dropped) console.log(`    Heading pause skipped in chunk ${c + 1}: no silence in the gap (quietest ${d.db} dB)`);
          skipped += dropped.length;
          if (!cuts.length) continue;
          const out = chunkPaths[c].replace(/\.mp3$/, '.sil.wav');
          applySilences(chunkPaths[c], out, cuts);
          chunkPaths[c] = out;
          chunkAlignments[c] = shiftAlignment(chunkAlignments[c], cuts);
          n += cuts.length; added += cuts.reduce((a, x) => a + x.add, 0);
        }
        console.log(`    Heading pauses: ${n} topped up (+${added.toFixed(1)}s), ${skipped} skipped; ${st.next}/${targets.length} headings found`);
      }

      // Clean up stale chunks in GCS — remove hashes no longer in use
      const activeHashes = new Set(Object.values(newHashToFile));
      for (const [oldHash, oldFile] of Object.entries(existingHashMap)) {
        if (!activeHashes.has(oldFile)) {
          if (backupPrefix) {
            for (const ext of ['mp3', 'align.json']) {
              try { await bucket.file(`${gcsChunksDir}/${oldFile}.${ext}`).copy(bucket.file(`${backupPrefix}/${bookSlugPath}/chunks/${slug}/${oldFile}.${ext}`)); } catch { /* none */ }
            }
          }
          try { await bucket.file(`${gcsChunksDir}/${oldFile}.mp3`).delete(); } catch { /* already gone */ }
          try { await bucket.file(`${gcsChunksDir}/${oldFile}.align.json`).delete(); } catch { /* already gone */ }
        }
      }

      // Concatenate all chunks into final chapter MP3. actualGaps = real silence (probed)
      // placed before each chunk — fed to the timestamp builder so audio + timestamps agree.
      const outputPath = join(tmpDir, `${slug}.mp3`);
      // Chapter-end silence (opt-in, pauses.js chapterEnd) so auto-advance doesn't start the
      // next chapter on the heels of this one. Appended in the same encode; no timestamp moves.
      const tailSeconds = meta.chapter_end_pause === true ? PAUSES.chapterEnd.seconds : 0;
      let actualGaps = chunkPaths.map(() => 0);
      if (chunkPaths.length === 1 && !tailSeconds && chunkPaths[0].endsWith('.mp3')) {
        copyFileSync(chunkPaths[0], outputPath);
      } else {
        const totalGap = chunkGaps.reduce((a, b) => a + b, 0);
        console.log(`    Concatenating ${chunkPaths.length} chunks (${totalGap.toFixed(1)}s total silence at boundaries${tailSeconds ? `, ${tailSeconds}s after the last word` : ''})...`);
        actualGaps = concatenateChunks(chunkPaths, outputPath, tmpDir, chunkGaps, tailSeconds);
      }

      // Level the final MP3 to the library loudness (only if out of band). Gain-only, so
      // duration + timestamps are unaffected.
      normalizeLoudness(outputPath);
      // v4: the book's speed, applied after rendering (tempo.js) — timestamps follow below.
      const tempo = narrationTempo(meta.model_id, meta.voice_settings);
      applyTempo(outputPath, tempo);

      // Get duration
      let duration = 0;
      try {
        const probe = execSync(
          `ffprobe -v quiet -show_entries format=duration -of csv=p=0 "${outputPath}"`,
          { encoding: 'utf-8' }
        );
        duration = Math.round(parseFloat(probe.trim()));
      } catch { /* fallback to 0 */ }
      console.log(`    Duration: ${Math.floor(duration / 60)}m ${duration % 60}s`);

      // Sentence-level timestamps from ElevenLabs character alignments — built and validated
      // before anything of this chapter is uploaded (publishChapter).
      const sentences = item.sentences || [];
      const buildTimestamps = sentences.length === 0 ? null : () => {
        // Get per-chunk durations via ffprobe
        const chunkDurations = [];
        for (const cp of chunkPaths) {
          try {
            const probe = execSync(
              `ffprobe -v quiet -show_entries format=duration -of csv=p=0 "${cp}"`,
              { encoding: 'utf-8' }
            );
            chunkDurations.push(parseFloat(probe.trim()));
          } catch {
            // Estimate from total duration proportionally
            chunkDurations.push(duration / chunks.length);
          }
        }

        // Bible: per-word times too (the app's A–B loop starts verses that begin mid-sentence).
        return scaleTimestamps(buildTimestampsFromAlignments(
          chunkAlignments, chunks, chunkDurations, sentences, actualGaps,
          { words: bookSlugPath.startsWith('bible/') }
        ), tempo);
      };
      const published = await publishChapter({
        files: { audio: outputPath, timestamps: join(tmpDir, `${slug}.timestamps.json`), tts: join(tmpDir, `${slug}.tts.json`) },
        dest: { audio: `audio/${bookSlugPath}/${slug}.mp3`, timestamps: `audio/${bookSlugPath}/${slug}.timestamps.json`, tts: `audio/${bookSlugPath}/${slug}.tts.json` },
        tts: { name: item.chapterName, blocks: item.ttsBlocks, plainText: item.plainText, chunks: chunks.length },
        buildTimestamps,
        upload: uploadToGCS,
      });
      if (buildTimestamps) console.log(`    Timestamps: ${published.segments} segments (from ElevenLabs alignment)`);

      sessionResults.push({
        sessionFile: item.sessionFile,
        audioFile: `${slug}.mp3`,
        ttsFile: `${slug}.tts.json`,
        timestampsFile: `${slug}.timestamps.json`,
        contentHash: item.contentHash,
        hashToFile: newHashToFile,
        chunkCount: chunks.length,
        chunksRegenerated: regeneratedCount,
        chunksReused: reusedCount,
        durationSeconds: duration,
        characterCount: item.plainText.length,
        generatedAt: new Date().toISOString(),
        pipelineVersion: PIPELINE_VERSION,   // which generation LOGIC rendered this session
        chunkingStrategy: strategy,
        modelId: meta.model_id || LEGACY_MODEL,   // which ElevenLabs model narrated it
        pauseStyle,                               // pause markup in its chunks (pauses.js)
        ...(key ? { chunkKey: key } : {}),        // cache-key prefix (non-v2 models)
        ...(accentTag ? { accentTag } : {}),      // tag on new/re-rendered chunks (accent.js)
        ...(tailSeconds ? { tailSilenceSeconds: tailSeconds } : {}),   // chapter-end silence
        ...(tempo !== 1 ? { tempo } : {}),        // slowed after rendering (tempo.js)
        ...(pauseStyle === 'tags' && strategy === 'linear' && meta.heading_silence !== false ? { headingSilence: true } : {}),   // heading-silence.js
      });
    }

    if (dryRun) continue;
    await updateManifest(bookSlugPath, bookRepoPath, sessionResults);

    const totalDuration = sessionResults.reduce((s, r) => s + r.durationSeconds, 0);
    const totalChars = sessionResults.reduce((s, r) => s + r.characterCount, 0);
    const totalRegen = sessionResults.reduce((s, r) => s + r.chunksRegenerated, 0);
    const totalReused = sessionResults.reduce((s, r) => s + r.chunksReused, 0);
    console.log(`\n  Done: ${sessionResults.length} sessions, ${totalChars.toLocaleString()} chars, ${Math.floor(totalDuration / 60)}m ${totalDuration % 60}s total`);
    console.log(`  Chunks: ${totalRegen} generated, ${totalReused} reused`);

    grandTotalChars += totalChars;
    grandTotalDuration += totalDuration;
    grandTotalRegen += totalRegen;
    grandTotalReused += totalReused;
    grandTotalSessions += sessionResults.length;
  }

  // Snapshot credits after generation
  const creditsAfter = await getCredits();
  const creditsUsed = (creditsBefore && creditsAfter)
    ? creditsBefore.remaining - creditsAfter.remaining
    : null;

  console.log('\n[AUDIT] ═══════════════════════════════════════════');
  console.log(`[AUDIT] Trigger: ${triggerEvent} | Book filter: ${bookFilter} | Force: ${forceRegen}`);
  if (creditsBefore && creditsAfter) {
    console.log(`[AUDIT] Credits: ${creditsBefore.remaining.toLocaleString()} → ${creditsAfter.remaining.toLocaleString()} (${creditsUsed.toLocaleString()} used)`);
  } else {
    console.log(`[AUDIT] Credits: unable to query (API key may lack permission)`);
  }
  console.log(`[AUDIT] Sessions: ${grandTotalSessions} | Characters: ${grandTotalChars.toLocaleString()} | Audio: ${Math.floor(grandTotalDuration / 60)}m ${grandTotalDuration % 60}s`);
  console.log(`[AUDIT] Chunks: ${grandTotalRegen} generated, ${grandTotalReused} reused`);
  console.log('[AUDIT] ═══════════════════════════════════════════');

  if (REDO) {
    // v4 bills ~0.475 credits per spoken character (docs/ELEVENLABS-MODELS.md).
    console.log(`[REDO] ${dry.chunks} chunk(s) to render, ${dry.chars.toLocaleString()} spoken chars ≈ ${Math.round(dry.chars * 0.475).toLocaleString()} credits before drift-check retries`
      + `${dry.unexpected ? ` | ${dry.unexpected} NOT LISTED (not in storage)` : ''}${dry.unmatched ? ` | ${dry.unmatched} listed file(s) no longer in their chapter` : ''}`);
    if (dryRun) {
      writeFileSync(process.env.ACCENT_REDO_PLAN || 'accent-redo-plan.json', JSON.stringify(dry, null, 2));
      if (dry.unexpected && strictRedo) { console.error('[REDO] dry run found chunks that would be rendered without being listed'); process.exitCode = 1; }
    }
  }
  if (scorer) {
    await scorer.close();
    const reportPath = process.env.ACCENT_QC_REPORT || 'accent-qc-report.json';
    writeFileSync(reportPath, JSON.stringify(qcReport, null, 1));
    const retaken = qcReport.filter(r => r.takes.length > 1).length, still = qcReport.filter(r => r.stillAmerican).length;
    console.log(`[QC] ${qcReport.length} new take(s) checked; ${retaken} needed another take; ${still} still American after ${ACCENT_QC_MAX_TAKES} takes → ${reportPath}`);
  }

  console.log('\nGeneration complete!');
}

// Only run generation when executed directly (`node src/generate.js`), NOT when
// imported by a test/repro that just wants the pure helpers below.
import { pathToFileURL } from 'node:url';
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(err => {
    console.error('Generation failed:', err);
    process.exit(1);
  });
}
