// A line that is only markup has nothing to say. Content can carry such lines (a stray
// `<div class="ig-theme-blush">` wrapper in The Story Behind It All, 2026-11-22; an
// `<!-- @include: Key -->` directive), and before this the narrator read them aloud as text
// ("<div class=…>."). Lines with words keep their words; everything already narrated is unchanged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { preprocessSession } from '../src/preprocess-tts.js';

const V = 'voice';
const spoken = (md) => preprocessSession(md, V).blocks.map(b => b.nodes[0].text).join(' | ');

test('a line that is only an HTML tag is not read aloud', () => {
  const md = '# Session 2\n\n<div class="ig-theme-blush">\n\n## Overview\n\nSome text.\n\n</div>\n';
  const out = spoken(md);
  assert.ok(!out.includes('<div'), out);
  assert.ok(!out.includes('</div'), out);
  assert.equal(preprocessSession(md, V).blocks.filter(b => b.sub_type === 'p').length, 1);
});

test('a line that is only an HTML comment (an include directive) is not read aloud', () => {
  const out = spoken('# S\n\n<!-- @include: SeriesPreface -->\n\nText.\n');
  assert.ok(!out.includes('@include'), out);
  assert.ok(!out.includes('<!--'), out);
});

test('several tags on one line, and self-closing tags, are markup only', () => {
  const out = spoken('# S\n\n<div class="a"><span>\n\n<PracticeSummary label="Lament" />\n\nText.\n');
  for (const tag of ['<div', '<span', 'PracticeSummary']) assert.ok(!out.includes(tag), out);
  assert.equal(preprocessSession('# S\n\n<div class="a"><span>\n\n<PracticeSummary label="Lament" />\n\nText.\n', V)
    .blocks.filter(b => b.sub_type === 'p').length, 1);
});

test('a markup-only line inside a paragraph does not split it or add words', () => {
  const plain = preprocessSession('# S\n\nOne line\nsecond line.\n', V);
  const tagged = preprocessSession('# S\n\nOne line\n<span class="x">\nsecond line.\n', V);
  assert.deepEqual(tagged.blocks, plain.blocks);
});

test('lines with words keep them', () => {
  const out = spoken('# S\n\n<Callout>Satan is the foe of God.</Callout>\n\n<Question id=Q1>1. Why?</Question>\n');
  assert.ok(out.includes('Satan is the foe of God.'), out);
  assert.ok(out.includes('1. Why?') || out.includes('Why?'), out);
});

// <Poem> (Matt's tag, Alas and Did My Savior Bleed, 2026-12-01; Collective-Shared ARCHITECTURE §9h "Poems"):
// the tag lines say nothing; each stanza is ONE block (as every reader counts it), its lines narrated in order,
// indents ignored; a 4-space line is never anything but text.
const POEM = '# S\n\nHerbert wrote:\n\n<Poem>\n\n        Holinesse on the head,\n    Light and perfections on the breast,\nHarmonious bells below, raising the dead\n    To leade them unto life and rest:\n        Thus are true Aarons drest:\n\n        Profanenesse in my head,\n    Defects and darknesse in my breast,\n\n</Poem>\n\nAfter.\n';

test('<Poem>: the tag lines are not read aloud', () => {
  const out = spoken(POEM);
  assert.ok(!out.includes('Poem'), out);
  assert.ok(!/<\/?Poem/.test(out), out);
});

test('<Poem>: one block per stanza, lines in order, indents dropped', () => {
  const ps = preprocessSession(POEM, V).blocks.filter(b => b.sub_type === 'p').map(b => b.nodes[0].text);
  assert.equal(ps.length, 4, ps.join(' | ')); // intro, stanza 1, stanza 2, after
  assert.equal(ps[1], 'Holinesse on the head, Light and perfections on the breast, Harmonious bells below, raising the dead To leade them unto life and rest: Thus are true Aarons drest:');
  assert.match(ps[2], /^Profanenesse in my head, Defects and darknesse in my breast,/); // (a paragraph's usual closing stop may follow)
});
