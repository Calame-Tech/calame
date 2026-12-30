// SPDX-License-Identifier: BUSL-1.1
// Copyright (c) 2026 Calame Tech inc. Licensed under the Business Source License 1.1.
// See ee/LICENSE.BUSL at the root of the ee/ directory for terms.

// Regression: a document that merely MENTIONS a model special token (e.g. a
// note about tokenizers) made every chunker throw "Disallowed special token
// found". Document content is data: these sequences are ordinary text.

import { describe, expect, it } from 'vitest';
import { chunkCode } from '../code-chunker.js';
import { chunkCsv } from '../csv-chunker.js';
import { chunkMarkdown } from '../markdown-chunker.js';
import { chunkPlainText } from '../plain-chunker.js';
import { countTokens, decodeTokens, encodeTokens } from '../tokenizer.js';
import type { Chunk } from '../types.js';

const SPECIALS = [
  '<|endoftext|>',
  '<|fim_prefix|>',
  '<|fim_middle|>',
  '<|fim_suffix|>',
  '<|im_start|>',
  '<|im_end|>',
  '<|im_sep|>',
  '<|endofprompt|>',
];
/** One unbroken run of sequences, far longer than the budgets used below. */
const LONG_RUN = SPECIALS.join('').repeat(20);

function expectConsistentCounts(chunks: Chunk[]): void {
  for (const c of chunks) {
    expect(c.tokenCount).toBe(countTokens(c.text));
    expect(c.tokenCount).toBe(encodeTokens(c.text).length);
  }
}

/** True when at least one cut between consecutive slices falls inside `<|…|>`. */
function cutsInsideASequence(slices: string[]): boolean {
  return slices.slice(0, -1).some((s) => s.lastIndexOf('<|') > s.lastIndexOf('|>'));
}

describe('tokenizer — special tokens are ordinary text', () => {
  it.each(SPECIALS)('round-trips %s as several ordinary tokens', (special) => {
    const text = `avant ${special} après`;
    const tokens = encodeTokens(text);
    expect(decodeTokens(tokens)).toBe(text);
    expect(countTokens(text)).toBe(tokens.length);
    // Interpreted as a special token it would be a single id.
    expect(encodeTokens(special).length).toBeGreaterThan(1);
  });
});

describe('chunkers — special tokens are ordinary text', () => {
  it('plain: exact text, including across chunk boundaries', () => {
    const text = `Notes ${SPECIALS.join(' ')}\n${LONG_RUN}\nfin`;
    const chunks = chunkPlainText(text, { maxTokens: 16, overlap: 0 });
    const slices = chunks.map((c) => c.text);
    expect(slices.join('')).toBe(text);
    expect(cutsInsideASequence(slices)).toBe(true);
    expectConsistentCounts(chunkPlainText(text));
    expect(chunks.reduce((n, c) => n + c.tokenCount, 0)).toBe(countTokens(text));
  });

  it('markdown: exact text in prose and in a fenced code block', () => {
    const text = `Texte ${SPECIALS.join(' ')}\n\n\`\`\`text\n${SPECIALS.join('\n')}\n\`\`\``;
    const chunks = chunkMarkdown(text);
    expect(chunks.map((c) => c.text)).toEqual([text]);
    expectConsistentCounts(chunks);
  });

  it('markdown: exact text when an oversized code block is cut inside a sequence', () => {
    const text = `\`\`\`text\n${LONG_RUN}\n\`\`\``;
    const chunks = chunkMarkdown(text, { maxTokens: 100 });
    const slices = chunks.map((c) => c.text);
    expect(slices.length).toBeGreaterThan(1);
    expect(slices.join('')).toBe(text);
    expect(cutsInsideASequence(slices)).toBe(true);
    expectConsistentCounts(chunks);
  });

  it('code: exact text in a function, and when it is cut inside a sequence', () => {
    const opts = { language: 'typescript' as const, filename: 'tokens.ts' };
    const small = `export function stops() {\n  return ${JSON.stringify(SPECIALS)};\n}`;
    const smallChunks = chunkCode(small, opts);
    expect(smallChunks).toHaveLength(1);
    expect(smallChunks[0]!.text).toContain(small);
    expectConsistentCounts(smallChunks);

    const big = `export function run() {\n  return '${LONG_RUN}';\n}`;
    const chunks = chunkCode(big, { ...opts, maxTokens: 120 });
    expect(chunks.length).toBeGreaterThan(1);
    // Each slice is prefixed by a one-line-per-item context preamble.
    const slices = chunks.map((c) => c.text.slice(c.text.indexOf('\n\n') + 2));
    expect(slices.join('')).toBe(big);
    expect(cutsInsideASequence(slices)).toBe(true);
    expectConsistentCounts(chunks);
  });

  it('csv: exact rows on both sides of chunk boundaries', () => {
    const header = 'id,token,note';
    const rows = Array.from(
      { length: 40 },
      (_, i) =>
        `${i},${SPECIALS[i % SPECIALS.length]},"fin ${SPECIALS[(i + 1) % SPECIALS.length]}"`,
    );
    const chunks = chunkCsv([header, ...rows].join('\n'), { maxTokens: 80 });
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((c) => c.text.startsWith(`${header}\n`))).toBe(true);
    expect(chunks.flatMap((c) => c.text.split('\n').slice(1))).toEqual(rows);
    expectConsistentCounts(chunks);
  });
});
