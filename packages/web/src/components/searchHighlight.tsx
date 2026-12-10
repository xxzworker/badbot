import React from "react";

/**
 * The search panel (⌘K, desktop) and the phone's in-place search share one highlighter, so a hit
 * looks the same in both shells.
 */

/** Every non-overlapping `[start, end)` range where `query` occurs in `text`, case-insensitively. */
export function matchRanges(text: string, query: string): Array<[number, number]> {
  const needle = query.trim().toLowerCase();
  if (needle === "") return [];
  const haystack = text.toLowerCase();
  const ranges: Array<[number, number]> = [];
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) break;
    ranges.push([at, at + needle.length]);
    from = at + needle.length;
  }
  return ranges;
}

/** `snippet` with every `highlights` range wrapped in the search mark; the server sends the ranges. */
export function renderHighlightedSnippet(
  snippet: string,
  highlights: Array<[number, number]>
): React.ReactNode {
  if (!highlights || highlights.length === 0) {
    return snippet;
  }

  const sorted = [...highlights].sort((a, b) => a[0] - b[0]);
  const parts: React.ReactNode[] = [];
  let lastIndex = 0;

  for (let i = 0; i < sorted.length; i++) {
    const [start, end] = sorted[i]!;
    if (start > lastIndex) {
      parts.push(snippet.slice(lastIndex, start));
    }
    parts.push(
      <mark key={i} className="search-match-mark">
        {snippet.slice(start, end)}
      </mark>
    );
    lastIndex = Math.max(lastIndex, end);
  }

  if (lastIndex < snippet.length) {
    parts.push(snippet.slice(lastIndex));
  }

  return parts;
}

/** A chat name with the typed query marked, matching how message snippets highlight their hit. */
export function renderHighlightedText(text: string, query: string): React.ReactNode {
  return renderHighlightedSnippet(text, matchRanges(text, query));
}
