# Chunking Strategies & Pause Model

How a chapter is split into ElevenLabs generations, and how pauses are produced. This is the
authoritative reference for the two chunking strategies and the shared pause model introduced in
the 2026-08 pipeline reconciliation (see `plans/2026-08-12-audiobook-pipeline-reconciliation.md`).

---

## Two chunking strategies

Each book selects one via `meta.audiobook.chunking_strategy`:

| | `"linear"` (regular books) | `"section"` (Bible) |
|---|---|---|
| function | `splitLongBlocks` + `chunkText` | `buildNaturalGenerations` |
| target size | `TARGET_CHUNK_SIZE = 800` | one generation per heading-span, capped at `MAX_GENERATION = 2000` |
| generation shape | many small (~200–800) | few large (a heading + its verses) |
| heading levels that split | h1/h2/h3 | h1/h2/h3 (h4–h6 read inline) |
| pauses | `<break>` tags (both sides) + leading-break seams | concat silence before a section + `<break>` after in-generation headings + light seam at cap-splits |
| used by | Oration II, On the Shortness of Life, HomeStead, … | `bibles/bsb` (all 66 books, Eleven v4) |

Every audiobook `meta.json` declares its strategy explicitly. Legacy `natural_mode: true` maps to
`"section"` for back-compat. Default (absent) is `"linear"`.

**Why two:** the section strategy exists because the Bible voice runs at **stability 0.50**, where
`<break>` tags at a generation *edge* are unreliable, and because verse-dense scripture paces best
as a few long, flat generations. Regular prose books at stability ~0.71 work well with the linear
approach and did not need changing. The two strategies share all downstream machinery (TTS call,
concat, timestamps, loudness, upload); only the split logic and a couple of pause toggles differ.

---

## The section strategy (`buildNaturalGenerations`)

1. **Group into heading-spans.** A "section" is a boundary heading (h1/h2/h3) plus the blocks under
   it, up to the next boundary heading. Adjacent headings (chapter title + first section heading)
   stay together. h4–h6 are **not** boundaries — they read inline within their section.
2. **One generation per section**, so the heading is read INLINE at verse pace. Do NOT isolate a
   heading into its own generation: at stability 0.50 a lone short heading reads slow/drawn-out
   (the chapter title came out ~7.7s).
3. **Cap at `MAX_GENERATION = 2000`.** A section over the cap is packed into sub-generations of
   ≤ 2000 chars at verse boundaries (a single block over the cap is sentence-split via
   `splitLongBlocks`). Chosen from a dry-run: 2 Timothy splits 0 sections; Proverbs' long tail
   ~31%. Every generation stays inside the ~2,200-char range verified to pace flat, and nothing
   approaches the ElevenLabs per-request limit (~10k).

Returns `{ texts[], gaps[], continuations[] }`: `gaps[i]` = silence before generation *i*;
`continuations[i]` = true if *i* is a mid-section cap-split (flows continuously from the previous
generation).

---

## The pause model

The one fact that drives everything: **a `<break>` tag renders reliably INSIDE a generation, but is
trimmed/unreliable AT a generation edge** (ElevenLabs trims edge silence — trailing breaks vanish,
leading breaks render only ~85% and variably). So:

| pause position | mechanism | why |
|---|---|---|
| **after** an in-generation heading (title → greeting → verse 1) | `<break time="Xs"/>` in the text | mid-generation, so it renders reliably |
| **before** a section heading (generation boundary) | real **concat silence** (`gaps[]`) | at an edge, a break can't be trusted → deterministic silence |
| **at a cap-split** (mid-section, no heading) | **light 0.4s concat silence** | continuous content; a breath, not a section pause |

Heading durations (`HEADING_GAP`): h1 = 2.0s, h2 = 1.5s, h3–h6 = 1.0s.

**Pauses are named by kind (`src/pauses.js`, 2026-10-15).** Code asks for `title`, `section`,
`subsection`, `transition`, `seam`, `midSeam`, `breath` or `chapterEnd`; the table holds each
kind's seconds and its v4 tag. How a kind is written depends on the model (`pauseStyleForModel`,
override `meta.pause_style`):

| style | model | in-text pause | notes |
|---|---|---|---|
| `ssml` | `eleven_multilingual_v2` | `<break time="Xs"/>` | byte-identical to the pre-2026-10 markup |
| `tags` | `eleven_v4` (the Bible) | `[long pause]` ≈ 1.8 s / `[short pause]` ≈ 0.7 s | no duration control; SSML is ignored by v4 |

**Linear on v4: silence before headings (`src/heading-silence.js`, 2026-12-02).** v4 mostly
ignores the tag just *before* a heading (it honours the one after): Come, Let Us Adore Him, the
first series book on v4, had a median 0.17 s before a section heading against 1.5 s on v2.
Linear chunks start at headings, so this is a generation-edge pause that v4 drops. When the
chunks are joined (`pause_style` `tags` + `linear` only), each heading whose block asks for a
pause is topped up to its v2 length (h1 2 s, h2 1.5 s, h3+ 1 s) with real silence:

- **Heading starts its chunk** (698 of 699 in that book): silence goes at **0 s, before any of the
  chunk's audio**. Never mid-gap: at a chunk's start the alignment's first times are unreliable
  (speech at 0.06 s, alignment 0.23 s), and the first version's mid-gap cuts landed in
  "P|oetical" and in breaths, 8 of 699.
- **Heading mid-chunk:** silence goes at the quietest 10 ms of its gap, measured in the audio
  (`refineCuts`), and none if no point there is below −60 dB.
- The chunk's alignment shifts by the silence, so timestamps stay exact. Only local copies
  change; stored chunks are untouched. Existing books: `generate.yml` `reassemble=true` (0 credits).
- Check a re-assembled book with `verify-assembly.yml` (read-only). It re-derives every cut and
  measures the original audio there. At each heading it measures the unbroken silence against
  the target, and speech onset against the timestamp, so any drift shows. It also transcribes
  clips with Whisper. `diag=true` exports before/after clips of any flagged cut.
- Stacked headings keep the existing dedupe (one pause between them): a heading whose leading
  pause was dropped gets no silence.

**Tempo on v4 (`src/tempo.js`).** v4 has no speed setting, so `voice_settings.speed` is held back
from the request and applied to the finished chapter (ffmpeg `atempo`, pitch-preserving) after
loudness levelling. Timestamps are multiplied by 1/tempo, and the manifest session records
`tempo`. `rebuild-timestamps` skips tempo sessions.

Concat silence (section boundaries `gaps[]`, cap-split `breath` 0.4 s, `chapterEnd` 2 s) is exact
on every model. **`chapterEnd`** (opt-in `meta.chapter_end_pause`, on for the BSB): 2 s appended
after the chapter's last word in the same encode — ElevenLabs trims a generation's trailing
silence to ~0.1 s, so without it auto-advance starts the next chapter immediately. It's after
the last segment, so no timestamp moves. Existing chapters can be padded from their stored
chunks at 0 credits: `pad-chapter-tail.yml` (dry-run first).

**Sync safety.** Both mechanisms are safe for the web highlighter:
- `<break>` silence is captured by ElevenLabs' returned alignment, so timestamps built from that
  alignment include it automatically.
- concat silence is inserted by `concatenateChunks`, which **returns the actual gap durations**;
  those exact numbers are fed to `buildTimestampsFromAlignments`.
- **Never** put a gap only in the timestamps. A prior bug (`CHUNK_GAP_SECONDS`) added a gap the
  timestamps used but the audio didn't → the web highlight drifted +gap per boundary. The code
  carries a prominent warning about this; `concatenateChunks` returning `actualGaps` is the guard.

**The `previous_text`/`next_text` rule.** These condition a generation's edges on neighboring text
to smooth a *continuous* seam. They are supplied only where audio actually flows:
- linear chunks: always (leading-break seams are continuous);
- section generations: **only across a cap-split** (`continuations[i]`), NOT across a deliberate
  section pause — there, `next_text` made a generation anticipate the next section's first word and
  bled a faint fricative into its tail (an audible "f" from a following "Faithfulness" heading, just
  before the pause). Request stitching (`previous_request_ids`, audio-based tempo continuity) is
  kept regardless; it does not bleed words.

---

## Concatenation

`concatenateChunks` joins generations via the ffmpeg **concat filter (re-encode once)**, inserting
sample-exact `anullsrc` silence for each gap. It does **not** byte-concat (`-c copy`): libmp3lame
silence files carry a Xing/LAME header, and a header frame landing mid-stream made players mis-read
duration and stop early (audio played fast and cut off after the first chunk). The filter produces a
single clean stream, and the inserted silence is sample-exact, so the returned gaps are exact.

---

## Version stamp & staleness

Each manifest session records `pipelineVersion` (bumped when generation LOGIC changes) and
`chunkingStrategy`. This makes staleness queryable — which shipped books would change on re-render.

**Caveat:** for `eleven_multilingual_v2` the chunk cache is keyed on chunk **text** only
(`hashChunk = sha256(text)`); for any other model the key also folds in model + voice + voice
settings (`chunkKey`, stamped on the manifest — see ELEVENLABS-MODELS.md §1). A **text** edit
correctly re-renders the affected generation(s). A **logic** change that alters audio but not
chunk text (concat method, loudness, a v2 settings change) does **not** invalidate the cache —
those need `force_regenerate`. The chapter-end pause is applied at concat, not in a chunk, so
it never needs a re-render.

---

## Incremental re-render granularity

Generation reuse is keyed on exact chunk text; only changed hashes hit ElevenLabs. A chunk is
reused if the manifest lists it **or** a file with its hash is already in storage
(`reuseStoredChunks`, 2026-11-26). The manifest is only written when a whole book finishes, so
without the storage check a run that failed part-way re-paid for everything it had rendered
(Come, Let Us Adore Him: ~197K credits).

- **Linear:** a typo fix usually re-renders **1 small chunk**. If the edit shifts a size boundary,
  the cascade of downstream chunks is bounded by the next h1/h2/h3 (the walker resets at headings).
- **Section:** a fix re-renders the **whole heading-span generation** (~1,300–2,000 chars) — coarser
  per edit, but more robust to partial re-renders: a reused generation resets the request-stitch
  chain, and the deliberate silence between sections hides any prosody mismatch that a linear
  continuous seam would expose.
