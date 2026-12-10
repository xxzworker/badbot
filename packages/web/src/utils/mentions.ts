/**
 * `@name` mentions inside rendered markdown.
 *
 * The text arrives as sanitized HTML, so a plain string replace would also hit code blocks, inline
 * code and link labels; those must stay verbatim. We only touch text between tags that are not
 * inside `<pre>`, `<code>` or `<a>`, and only for names the group actually knows plus 「所有人」.
 */

/** Tags whose text must never be rewritten: code stays copyable, links stay links. */
const PROTECTED_TAGS = new Set(["pre", "code", "a"]);

/** The broadcast handle every group understands, even though it is nobody's name. */
const EVERYONE = "所有人";

const TAG = /<[^>]*>/g;
const TAG_NAME = /^<\/?([a-zA-Z][a-zA-Z0-9-]*)/;

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Wrap every known `@name` / `@所有人` in `<span class="mention">`, leaving code and links alone.
 * `names` are the room members' names; an unknown `@whatever` stays plain text.
 */
export function highlightMentions(html: string, names: readonly string[]): string {
  const members = names.map((name) => name.trim()).filter((name) => name !== "");
  // No room members = a direct chat: nothing is a mention there.
  if (members.length === 0 || !html.includes("@")) return html;
  const known = [...new Set([EVERYONE, ...members])];
  // Longest first: a member named 「所有」 must not eat the head of 「@所有人」.
  known.sort((a, b) => b.length - a.length);
  const alternatives = known.map((name) => escapeRegExp(escapeHtml(name))).join("|");
  // `foo@bar` is an address, not a mention: an `@` glued to an ASCII address character stays plain.
  const mention = new RegExp(`(^|[^A-Za-z0-9._%+-])@(${alternatives})`, "gu");
  const wrap = (_match: string, lead: string, name: string): string =>
    `${lead}<span class="mention">@${name}</span>`;

  let out = "";
  let cursor = 0;
  let protectedDepth = 0;
  TAG.lastIndex = 0;
  let tag = TAG.exec(html);
  while (tag !== null) {
    const text = html.slice(cursor, tag.index);
    out += protectedDepth > 0 ? text : text.replace(mention, wrap);
    out += tag[0];
    const tagName = TAG_NAME.exec(tag[0])?.[1]?.toLowerCase();
    if (tagName !== undefined && PROTECTED_TAGS.has(tagName)) {
      if (tag[0].startsWith("</")) protectedDepth = Math.max(0, protectedDepth - 1);
      else if (!tag[0].endsWith("/>")) protectedDepth += 1;
    }
    cursor = TAG.lastIndex;
    tag = TAG.exec(html);
  }
  const tail = html.slice(cursor);
  out += protectedDepth > 0 ? tail : tail.replace(mention, wrap);
  return out;
}
