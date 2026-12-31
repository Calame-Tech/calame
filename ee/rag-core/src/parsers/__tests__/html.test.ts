// SPDX-License-Identifier: BUSL-1.1
// Copyright (c) 2026 Calame Tech inc. Licensed under the Business Source License 1.1.
// See ee/LICENSE.BUSL at the root of the ee/ directory for terms.

import { readFileSync } from 'node:fs';
import { parse as parseDom } from 'node-html-parser';
import { describe, expect, it } from 'vitest';
import { getParserForMimeType } from '../index.js';

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url));

describe('parseHtml', () => {
  // The expected text was captured with node-html-parser 6.1.13 / domutils 3:
  // a dependency update must not change a single character of what is indexed.
  it('extracts exactly the reference text of a real page', async () => {
    const parsed = await getParserForMimeType('text/html')(fixture('page.html'));
    expect(parsed.format).toBe('markdown');
    expect(parsed.text).toBe(fixture('page.expected.md').toString('utf8').trimEnd());
    expect(parsed.text).not.toContain('INDESIRABLE');
  });

  // The parser relies on css-select (and domutils) behind querySelectorAll.
  it.each([
    ['#contenu > h1.titre + p.intro strong', ['Calame']],
    ['h2 ~ table tr:last-child td', ['Équipe', '49 €']],
    ['td:not(:first-child)', ['0 €', '49 €']],
    ['ol li:has(> ul) li:nth-child(2n)', ['journaux']],
    ['a[href^="https"], a[href="#etapes"]', ['documentation', 'ancre']],
  ])('selects %s', (selector, expected) => {
    const root = parseDom(fixture('page.html').toString('utf8'));
    expect(root.querySelectorAll(selector).map((node) => node.text)).toEqual(expected);
  });
});
