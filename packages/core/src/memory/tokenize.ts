/** CJK unified ideographs and common extensions (used as Chinese bigram source). */
function isCjkCodePoint(code: number): boolean {
  return (
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0x20000 && code <= 0x2ceaf)
  );
}

function isAsciiWordChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122)
  );
}

/** Letters and digits outside ASCII and CJK: kana, hangul, cyrillic, accented Latin. */
const OTHER_WORD_CHAR = /[\p{L}\p{N}]/u;

/**
 * Tokenise text for FTS5: overlapping CJK bigrams (isolated CJK unigrams),
 * lowercased ASCII words, and one token per run of other-script letters/digits.
 * Same function is used at index and query time.
 *
 * Text is NFKC-normalised first, so full-width digits/letters in Chinese chat
 * (８０８０) match their half-width form and vice versa.
 *
 * Idea from hermes-agent native/fts5_cjk (MIT); re-implemented in TS.
 */
export function tokenizeForSearch(text: string): string[] {
  const tokens: string[] = [];
  let word = "";
  let wordIsAscii = false;
  let cjk: string[] = [];

  const flushWord = (): void => {
    if (word !== "") {
      tokens.push(word.toLowerCase());
      word = "";
    }
  };

  const flushCjk = (): void => {
    if (cjk.length === 1) {
      const only = cjk[0];
      if (only !== undefined) tokens.push(only);
    } else {
      for (let i = 0; i < cjk.length - 1; i += 1) {
        const left = cjk[i];
        const right = cjk[i + 1];
        if (left !== undefined && right !== undefined) tokens.push(`${left}${right}`);
      }
    }
    cjk = [];
  };

  for (const ch of text.normalize("NFKC")) {
    const code = ch.codePointAt(0) ?? 0;
    if (isCjkCodePoint(code)) {
      flushWord();
      cjk.push(ch);
      continue;
    }
    if (cjk.length > 0) flushCjk();
    const ascii = isAsciiWordChar(ch);
    if (ascii || OTHER_WORD_CHAR.test(ch)) {
      // a switch between scripts is a word boundary (メモ1, v1件)
      if (word !== "" && ascii !== wordIsAscii) flushWord();
      wordIsAscii = ascii;
      word += ch;
      continue;
    }
    flushWord();
  }
  flushWord();
  if (cjk.length > 0) flushCjk();
  return tokens;
}

export function tokensToIndexString(tokens: readonly string[]): string {
  return tokens.join(" ");
}

/** FTS5 MATCH expression: each token quoted, combined with AND (or OR). */
export function ftsQueryFromTokens(
  tokens: readonly string[],
  options: { op?: "AND" | "OR"; prefix?: boolean } = {},
): string {
  const op = options.op ?? "AND";
  return tokens
    .map((token) => {
      const quoted = `"${token.replaceAll('"', '""')}"`;
      // prefix match only for ASCII words ("deploy" finds "deployment"); CJK bigrams stay exact
      const asciiWord = token.length > 0 && isAsciiWordChar(token.charAt(0));
      return options.prefix === true && asciiWord ? `${quoted}*` : quoted;
    })
    .join(` ${op} `);
}

function mergeRanges(ranges: Array<[number, number]>): Array<[number, number]> {
  if (ranges.length === 0) return [];
  const sorted = [...ranges].sort((left, right) => left[0] - right[0] || left[1] - right[1]);
  const merged: Array<[number, number]> = [];
  for (const range of sorted) {
    const last = merged[merged.length - 1];
    if (last === undefined || range[0] > last[1]) {
      merged.push([range[0], range[1]]);
      continue;
    }
    if (range[1] > last[1]) last[1] = range[1];
  }
  return merged;
}

function findAll(haystackLower: string, needleLower: string, needleLength: number): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  if (needleLength === 0) return ranges;
  let from = 0;
  while (from < haystackLower.length) {
    const idx = haystackLower.indexOf(needleLower, from);
    if (idx < 0) break;
    ranges.push([idx, idx + needleLength]);
    from = idx + needleLength;
  }
  return ranges;
}

/** [start, end) ranges in `body` that should be highlighted for `query`. */
export function highlightRanges(body: string, query: string): Array<[number, number]> {
  const trimmed = query.trim();
  if (trimmed === "" || body === "") return [];
  // Normalize complete graphemes so combining marks and Hangul compose together.
  // Every resulting UTF-16 unit points back to the whole original grapheme;
  // expansions (ﬃ, İ) and astral characters therefore keep valid source offsets.
  const offsets: Array<[number, number]> = [];
  let normalized = "";
  for (const { segment, index } of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(body)) {
    const part = segment.normalize("NFKC");
    normalized += part;
    for (let unit = 0; unit < part.toLowerCase().length; unit += 1) {
      offsets.push([index, index + segment.length]);
    }
  }
  const lowerBody = normalized.toLowerCase();
  const sourceRanges = (ranges: Array<[number, number]>): Array<[number, number]> => mergeRanges(
    ranges.flatMap(([start, end]) => {
      const first = offsets[start];
      const last = offsets[end - 1];
      return first === undefined || last === undefined ? [] : [[first[0], last[1]] as [number, number]];
    }),
  );
  const needle = trimmed.normalize("NFKC").toLowerCase();
  const direct = findAll(lowerBody, needle, needle.length);
  if (direct.length > 0) return sourceRanges(direct);
  const ranges: Array<[number, number]> = [];
  for (const token of tokenizeForSearch(trimmed)) {
    ranges.push(...findAll(lowerBody, token.toLowerCase(), token.length));
  }
  return sourceRanges(ranges);
}

export const SEARCH_SNIPPET_CHARS = 120;

/** Never cut a UTF-16 surrogate pair in half: half a pair renders as a broken glyph. */
function snapStart(body: string, start: number): number {
  if (start <= 0) return 0;
  const code = body.charCodeAt(start);
  return code >= 0xdc00 && code <= 0xdfff ? start - 1 : start;
}

function snapEnd(body: string, end: number): number {
  if (end >= body.length) return body.length;
  const code = body.charCodeAt(end);
  return code >= 0xdc00 && code <= 0xdfff ? end + 1 : end;
}

export function makeSnippet(
  body: string,
  ranges: ReadonlyArray<readonly [number, number]>,
  maxChars = SEARCH_SNIPPET_CHARS,
): { snippet: string; highlights: Array<[number, number]> } {
  if (body.length <= maxChars) {
    return { snippet: body, highlights: ranges.map((range) => [range[0], range[1]]) };
  }
  const first = ranges[0];
  const matchStart = first === undefined ? 0 : first[0];
  const matchEnd = first === undefined ? Math.min(body.length, maxChars) : first[1];
  const matchLen = Math.max(0, matchEnd - matchStart);
  const pad = Math.max(0, Math.floor((maxChars - matchLen) / 2));
  let start = Math.max(0, matchStart - pad);
  let end = Math.min(body.length, start + maxChars);
  if (end - start < maxChars) start = Math.max(0, end - maxChars);
  start = snapStart(body, start);
  end = snapEnd(body, end);
  const snippet = body.slice(start, end);
  const highlights: Array<[number, number]> = [];
  for (const range of ranges) {
    const a = Math.max(0, range[0] - start);
    const b = Math.min(snippet.length, range[1] - start);
    if (a < b) highlights.push([a, b]);
  }
  return { snippet, highlights };
}

export function escapeLike(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}
