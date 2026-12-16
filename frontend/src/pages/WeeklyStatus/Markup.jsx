import { useMemo } from 'react';
import { parseMarkup, safeUrl } from './helpers';

// Renders the text of a section (the small markup of helpers.js) as React elements. No HTML is ever injected into the page:
// every piece of the text is a React text node, and a link exists only when the parser found an http(s) address that safeUrl() accepts.

function Tokens({ tokens }) {
  return tokens.map((t, i) => {
    if (t.t === 'bold') return <strong key={i}><Tokens tokens={t.c} /></strong>;
    if (t.t === 'link') {
      const href = safeUrl(t.href);
      return href ? <a key={i} href={href} target="_blank" rel="noopener noreferrer">{t.v}</a> : t.v;   // (the parser only makes links of safe addresses; this is the second check)
    }
    return t.v;
  });
}

function Block({ b }) {
  if (b.type === 'h') return <h4 className="ws-md-h"><Tokens tokens={b.c} /></h4>;
  if (b.type === 'p') return <p><Tokens tokens={b.c} /></p>;
  const items = b.items.map((tokens, i) => <li key={i}><Tokens tokens={tokens} /></li>);
  return b.type === 'ol' ? <ol start={b.start}>{items}</ol> : <ul>{items}</ul>;
}

/**
 * The text of a section. `empty` is what an empty text shows (italic); nothing at all when `empty` is not given (the notes under the figures of an automatic section).
 * `className` is added to the wrapper, so the editor can show a preview that looks the same as the report.
 */
export default function Markup({ text, empty, className }) {
  const blocks = useMemo(() => parseMarkup(text), [text]);   // parsed once for this text (not on every render, and not twice)
  if (!blocks.length) return empty ? <div className={`ws-md ${className || ''}`}><em className="ws-empty">{empty}</em></div> : null;
  return <div className={`ws-md ${className || ''}`}>{blocks.map((b, i) => <Block key={i} b={b} />)}</div>;
}
