function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

/** Split on paragraph boundaries, then lines, then hard cuts at `limit` (UTF-16 units). */
export function splitChannelText(text: string, limit: number): string[] {
  const normalized = text.replace(/\r\n/g, "\n");
  if (normalized === "") return [];
  if (normalized.length <= limit) return [normalized];

  const chunks: string[] = [];

  const flushHard = (piece: string): void => {
    if (piece === "") return;
    if (piece.length <= limit) {
      chunks.push(piece);
      return;
    }
    const lines = piece.split("\n");
    let acc = "";
    for (const line of lines) {
      const candidate = acc === "" ? line : `${acc}\n${line}`;
      if (candidate.length <= limit) {
        acc = candidate;
        continue;
      }
      if (acc !== "") {
        chunks.push(acc);
        acc = "";
      }
      if (line.length <= limit) {
        acc = line;
        continue;
      }
      let start = 0;
      while (start < line.length) {
        let end = Math.min(start + limit, line.length);
        // Half an emoji is a lone surrogate, which the APIs reject as invalid UTF-8.
        if (end < line.length && isHighSurrogate(line.charCodeAt(end - 1))) end -= 1;
        const slice = line.slice(start, end);
        if (end < line.length) chunks.push(slice);
        else acc = slice;
        start = end;
      }
    }
    if (acc !== "") chunks.push(acc);
  };

  const paragraphs = normalized.split(/\n{2,}/);
  let current = "";
  for (const para of paragraphs) {
    const candidate = current === "" ? para : `${current}\n\n${para}`;
    if (candidate.length <= limit) {
      current = candidate;
      continue;
    }
    if (current !== "") {
      chunks.push(current);
      current = "";
    }
    if (para.length <= limit) current = para;
    else flushHard(para);
  }
  if (current !== "") chunks.push(current);
  return chunks;
}
