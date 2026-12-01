function wrapWithOuterWhitespace(
  raw: string,
  marker: string
): string {
  const leading = raw.match(/^\s*/)?.[0] ?? '';
  const trailing = raw.match(/\s*$/)?.[0] ?? '';
  const inner = raw.trim();
  if (!inner) return raw.replace(/\S+/g, '');
  return `${leading}${marker}${inner}${marker}${trailing}`;
}

/**
 * Converts Telegram HTML tags and Markdown double-asterisks into clean native WhatsApp formatting
 * without leaking raw HTML tags or encoded HTML entities.
 */
export function formatReplyForWhatsApp(text: string): string {
  if (!text) return '';

  let out = text.replace(/\r\n/g, '\n');

  // Line breaks & links
  out = out.replace(/<br\s*\/?>/gi, '\n');
  out = out.replace(
    /<a\s+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi,
    (_match, href: string, label: string) => {
      const cleanLabel = label.trim();
      const cleanHref = href.trim();
      if (!cleanLabel || cleanLabel === cleanHref) return cleanHref;
      return `${cleanLabel} (${cleanHref})`;
    }
  );

  // Code blocks and inline code
  out = out.replace(/<pre>([\s\S]*?)<\/pre>/gi, (_match, inner: string) => {
    const cleaned = inner.replace(/^\n+|\n+$/g, '');
    return cleaned ? `\`\`\`\n${cleaned}\n\`\`\`` : '';
  });
  out = out.replace(/<code>([\s\S]*?)<\/code>/gi, (_match, inner: string) => {
    const cleaned = inner.trim();
    return cleaned ? `\`${cleaned}\`` : '';
  });

  // Bold & italic HTML tags -> native WhatsApp *bold* / _italic_
  out = out.replace(
    /<(?:b|strong)>([\s\S]*?)<\/(?:b|strong)>/gi,
    (_match, inner: string) => wrapWithOuterWhitespace(inner, '*')
  );
  out = out.replace(
    /<(?:i|em)>([\s\S]*?)<\/(?:i|em)>/gi,
    (_match, inner: string) => wrapWithOuterWhitespace(inner, '_')
  );

  // Markdown **bold** -> WhatsApp *bold*
  out = out.replace(/\*\*([^*\n]+?)\*\*/g, (_match, inner: string) =>
    wrapWithOuterWhitespace(inner, '*')
  );

  // Remove only known stray HTML tags BEFORE decoding HTML entities (preserves plain <nama> / <Rp50.000>)
  out = out.replace(
    /<\/?(?:b|strong|i|em|u|s|del|code|pre|a|br|p|div|span|ul|ol|li|h[1-6]|script|style|hr|img|table|thead|tbody|tr|td|th)\b[^>]*>/gi,
    ''
  );

  // Decode standard HTML entities (decode &amp; last to avoid double-unescaping)
  out = out
    .replace(/&nbsp;/gi, ' ')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&');

  return out.replace(/\n{3,}/g, '\n\n').trim();
}
