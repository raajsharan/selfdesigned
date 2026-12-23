import { Tooltip } from 'antd';

/**
 * A table cell for free text such as a business purpose: a long value wraps onto up to three lines and the whole of it appears in a tooltip while the pointer is on it
 * (or the cell has keyboard focus). The text goes in the `text` prop, not as children: a string child would make the table add its own browser tooltip as well.
 */
export const LONG_AT = 40;
export default function LongText({ text, lines = 3 }) {
  return (
    <Tooltip title={<span className="long-text-tip">{text}</span>} placement="topLeft" trigger={['hover', 'focus']} mouseEnterDelay={0.1} overlayStyle={{ maxWidth: 560 }}>
      <span className="long-text" tabIndex={0} style={{ WebkitLineClamp: lines }}>{text}</span>
    </Tooltip>
  );
}
/** What a plain-text cell renders: a short value stays a plain string (the table's own tooltip covers a narrow column), a long one becomes a LongText. */
export const textCell = (v) => { const t = String(v); return t.length > LONG_AT ? <LongText text={t} /> : t; };
