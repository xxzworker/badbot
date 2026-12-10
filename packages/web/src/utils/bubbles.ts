interface Fence {
  char: "`" | "~";
  length: number;
}

// Any indentation: a fence under a list item sits 3-4+ spaces in, and missing it let a blank line
// inside that code split the fence across bubbles, leaving raw ``` text behind.
const OPEN_FENCE = /^[ \t]*(`{3,}|~{3,})(.*)$/;
const CLOSE_FENCE = /^[ \t]*(`{3,}|~{3,})[ \t]*$/;
const LIST_LINE = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/;
const BLANK_LINE = /\n[ \t]*\n/;

function openFence(line: string): Fence | null {
  const match = OPEN_FENCE.exec(line);
  if (!match) return null;
  const marker = match[1]!;
  // A backtick fence's info string may not contain backticks (CommonMark).
  if (marker[0] === "`" && match[2]!.includes("`")) return null;
  return { char: marker[0] as "`" | "~", length: marker.length };
}

function closesFence(line: string, fence: Fence): boolean {
  const match = CLOSE_FENCE.exec(line);
  if (!match) return false;
  const marker = match[1]!;
  return marker[0] === fence.char && marker.length >= fence.length;
}

function isListChunk(chunk: string): boolean {
  return LIST_LINE.test(chunk);
}

interface Chunk {
  /** leading blank lines and trailing whitespace removed; the first line keeps its indentation */
  text: string;
  /** the first line is indented, so after a list it is that list item's content (code, a paragraph) */
  indented: boolean;
}

/**
 * Splits an assistant reply into chat-sized chunks: blank lines separate
 * bubbles, a fenced code block is a bubble of its own, and a loose list
 * (items separated by blank lines) is merged back into one bubble together
 * with its items' indented content, so code inside a list item stays there.
 */
export function splitBubbles(text: string): string[] {
  if (text.trim() === "") return [];

  const normalized = text.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const hasFence = lines.some((line) => openFence(line) !== null);

  if (!hasFence && !BLANK_LINE.test(normalized)) {
    return [text];
  }

  const chunks: Chunk[] = [];
  let current: string[] = [];
  let fence: Fence | null = null;

  const flush = (): void => {
    const text = current.join("\n").replace(/^(?:[ \t]*\n)+/, "").trimEnd();
    if (text.trim() !== "") chunks.push({ text, indented: /^[ \t]/.test(text) });
    current = [];
  };

  for (const line of lines) {
    if (fence) {
      current.push(line);
      if (closesFence(line, fence)) {
        fence = null;
        flush();
      }
      continue;
    }

    const opening = openFence(line);
    if (opening) {
      flush();
      current.push(line);
      fence = opening;
      continue;
    }

    if (line.trim() === "") {
      flush();
      continue;
    }

    current.push(line);
  }
  flush();

  const merged: string[] = [];
  for (const chunk of chunks) {
    const previous = merged[merged.length - 1];
    if (previous !== undefined && isListChunk(previous) && (chunk.indented || isListChunk(chunk.text))) {
      merged[merged.length - 1] = `${previous}\n${chunk.indented ? chunk.text : chunk.text.trim()}`;
    } else {
      merged.push(chunk.text.trim());
    }
  }
  return merged;
}