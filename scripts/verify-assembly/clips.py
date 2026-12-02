"""clips.py — Whisper spot-check that highlighting lines up with the re-assembled audio.

For each clip from verify.mjs: the audio from 2.5 s before the previous sentence's end
timestamp, and the first 4 s from the heading's start timestamp. The previous sentence's last
words must be heard at the end of the first clip and the heading's first words at the start
of the second. READ-ONLY. Usage: python clips.py OUT_DIR
"""
import json, os, re, subprocess, sys
from faster_whisper import WhisperModel
from google.cloud import storage

out = sys.argv[1]
clips = json.load(open(os.path.join(out, 'clips.json'), encoding='utf-8'))
bucket = storage.Client().bucket(os.environ.get('GCS_BUCKET', 'noble-imprint-audiobooks'))
model = WhisperModel('small.en', device='cpu', compute_type='int8')
norm = lambda s: re.sub(r'[^a-z0-9 ]', '', re.sub(r'\[[^\]]*\]', ' ', s.lower()).replace('-', ' ')).split()

def hear(src, start, dur):
    wav = os.path.join(out, 'clip.wav')
    subprocess.run(['ffmpeg', '-v', 'quiet', '-ss', f'{max(0, start):.2f}', '-t', f'{dur:.2f}', '-i', src,
                    '-ac', '1', '-ar', '16000', wav, '-y'], check=True)
    segs, _ = model.transcribe(wav, language='en', beam_size=5, vad_filter=False)
    return ' '.join(s.text for s in segs)

def has(words, want, n=2):
    want = [w for w in want if w][:n]
    return all(w in words for w in want) if want else True

cache, results = {}, []
for c in clips:
    if c['audio'] not in cache:
        local = os.path.join(out, os.path.basename(c['audio']))
        bucket.blob(c['audio']).download_to_filename(local)
        cache[c['audio']] = local
    src = cache[c['audio']]
    end_heard = hear(src, c['prev']['end'] - 2.5, 2.7)
    head_heard = hear(src, c['head']['start'] - 0.15, 4.0)
    prev_last = norm(c['prev']['text'])[-2:]
    head_first = norm(c['head']['text'])[:2]
    ok_end = has(norm(end_heard)[-8:], prev_last)
    ok_head = has(norm(head_heard)[:8], head_first)
    results.append({'session': c['session'], 'heading': c['head']['text'][:60], 'at': c['head']['start'],
                    'prevEndsWith': ' '.join(prev_last), 'heardBeforeHeading': end_heard.strip()[-60:],
                    'headingStartsWith': ' '.join(head_first), 'heardAtHeading': head_heard.strip()[:60],
                    'prevOk': ok_end, 'headingOk': ok_head})
    print(('OK  ' if ok_end and ok_head else 'MISS') + f" {c['session']} @{c['head']['start']}: {c['head']['text'][:50]!r} heard {head_heard.strip()[:50]!r}", flush=True)

json.dump(results, open(os.path.join(out, 'clips-result.json'), 'w', encoding='utf-8'), indent=1)
bad = [r for r in results if not (r['prevOk'] and r['headingOk'])]
print(f"{len(results) - len(bad)}/{len(results)} clips line up")
