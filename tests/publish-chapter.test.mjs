// A chapter's MP3 used to be uploaded BEFORE its timestamps were built and validated, so a
// validation failure (Come, Let Us Adore Him Part Two, run 45628944512) left the new audio
// live beside the old timestamps. Nothing of a chapter is uploaded until its timestamps pass.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { publishChapter } from '../src/generate.js';

const dir = mkdtempSync(join(tmpdir(), 'pub-'));
const files = { audio: join(dir, 'a.mp3'), timestamps: join(dir, 'a.timestamps.json'), tts: join(dir, 'a.tts.json') };
writeFileSync(files.audio, 'x');
const dest = { audio: 'audio/b/a.mp3', timestamps: 'audio/b/a.timestamps.json', tts: 'audio/b/a.tts.json' };

test('timestamps that fail validation: nothing is uploaded', async () => {
  const uploaded = [];
  await assert.rejects(publishChapter({
    files, dest, tts: { name: 'a' },
    buildTimestamps: () => { throw new Error('Timestamp validation failed: 17 issue(s)'); },
    upload: async (_local, remote) => { uploaded.push(remote); },
  }), /validation failed/);
  assert.deepEqual(uploaded, []);
});

test('timestamps that pass: audio, then timestamps, then tts', async () => {
  const uploaded = [];
  const r = await publishChapter({
    files, dest, tts: { name: 'a' },
    buildTimestamps: () => ({ segments: [{ start: 0, end: 1, text: 'a' }] }),
    upload: async (_local, remote) => { uploaded.push(remote); },
  });
  assert.deepEqual(uploaded, [dest.audio, dest.timestamps, dest.tts]);
  assert.equal(r.segments, 1);
});

test('a chapter with no sentences: audio and tts only', async () => {
  const uploaded = [];
  await publishChapter({ files, dest, tts: { name: 'a' }, buildTimestamps: null,
    upload: async (_local, remote) => { uploaded.push(remote); } });
  assert.deepEqual(uploaded, [dest.audio, dest.tts]);
});
