// OpenAlex text (titles, names, abstracts) arrives with HTML entities, some
// double-encoded ("L&amp;#x00E9;vy"); the frontend renders it as plain text.
const NAMED: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
};
const ENTITY = /&(#x[0-9a-f]+|#\d+|[a-z]+);/gi;

function decodeOnce(s: string): string {
  return s.replace(ENTITY, (match, body: string) => {
    if (body[0] !== '#') return NAMED[body.toLowerCase()] ?? match;
    const code =
      body[1] === 'x' || body[1] === 'X'
        ? parseInt(body.slice(2), 16)
        : parseInt(body.slice(1), 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
  });
}

/** Decodes HTML entities, twice at most to undo double encoding. */
export function decodeHtmlEntities(s: string): string {
  if (!s.includes('&')) return s;
  const once = decodeOnce(s);
  return once.includes('&') ? decodeOnce(once) : once;
}
