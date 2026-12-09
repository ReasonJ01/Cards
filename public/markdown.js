// Card text formatting: escape everything, then allow **bold**, *italic*,
// `code`, line breaks, and images written as ![alt text](https://…).
// Only https URLs and same-origin absolute paths (/…) become <img> tags;
// anything else (http:, javascript:, data:, protocol-relative, quotes or
// angle brackets in the URL) stays as literal text. Images are swapped for
// private-use placeholders before escaping/formatting so URLs and alt text
// containing markdown characters cannot break out of the tag.
export const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const safeImageUrl = url => {
  if (!url || /[\s"'<>\\]/.test(url)) return false;
  if (url.startsWith('/')) return !url.startsWith('//');
  try { return new URL(url).protocol === 'https:' } catch { return false }
};

export const md = s => {
  const images = [];
  const text = String(s ?? '').replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (match, alt, url) => {
    if (!safeImageUrl(url)) return match;
    images.push(`<img class="card-img" src="${esc(url)}" alt="${esc(alt)}" loading="lazy" decoding="async" referrerpolicy="no-referrer">`);
    return `\uE000${images.length - 1}\uE001`;
  });
  return esc(text)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
    .replace(/\*(.+?)\*/g, '<i>$1</i>')
    .replace(/\n/g, '<br>')
    .replace(/\uE000(\d+)\uE001/g, (_, i) => images[+i]);
};
