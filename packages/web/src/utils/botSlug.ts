/**
 * Derives a valid bot ID (^[a-z0-9-]{1,32}$) from a bot name.
 * Falls back to "bot-<n>" when the name yields an empty slug (e.g. Chinese characters).
 * Guarantees uniqueness against existingIds.
 */
export function deriveBotId(name: string, existingIds: Iterable<string>): string {
  const existing = new Set(existingIds);

  // 1. Lowercase, replace non-alphanumeric ASCII with dashes, collapse dashes, trim dashes
  let slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

  if (slug.length > 32) {
    slug = slug.slice(0, 32).replace(/-+$/, "");
  }

  // 2. Fallback if slug is empty
  if (slug === "") {
    let counter = 1;
    while (existing.has(`bot-${counter}`)) {
      counter += 1;
    }
    return `bot-${counter}`;
  }

  // 3. If slug is unique, return it
  if (!existing.has(slug)) {
    return slug;
  }

  // 4. Resolve collision with unique suffix "-<counter>"
  let counter = 2;
  while (true) {
    const suffix = `-${counter}`;
    const baseLen = Math.max(1, 32 - suffix.length);
    const candidate = `${slug.slice(0, baseLen).replace(/-+$/, "")}${suffix}`;
    if (!existing.has(candidate)) {
      return candidate;
    }
    counter += 1;
  }
}
