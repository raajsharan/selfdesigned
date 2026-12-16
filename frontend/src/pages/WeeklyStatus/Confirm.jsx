import { useRef, useState } from 'react';
import { Popconfirm } from 'antd';

/**
 * antd's Popconfirm that the keyboard can answer. antd opens the question in a layer at the end of the page: the focus stays on the button that asked, Tab does not reach the answer
 * and Escape does nothing. Here the focus moves to the confirm button when the question opens (Enter confirms, Shift+Tab reaches Cancel), Escape closes it, and the focus goes back to
 * the button that asked. Every prop is antd's (title, description, okText, onConfirm, ...); `children` is the one button.
 */
export default function Confirm({ children, okButtonProps, onConfirm, onCancel, ...rest }) {
  const [open, setOpen] = useState(false);
  const box = useRef(null);
  const back = () => setTimeout(() => { const b = box.current && box.current.querySelector('button'); if (b && b.isConnected && !b.disabled) b.focus(); }, 0);   // (gone after "Delete": nothing to focus)
  return (
    <span ref={box} className="wse-confirm" onKeyDown={(e) => { if (e.key === 'Escape' && open) { e.stopPropagation(); setOpen(false); back(); } }}>
      {/* the question is built again every time it opens, so its confirm button takes the focus every time */}
      <Popconfirm {...rest} open={open} onOpenChange={setOpen} destroyOnHidden okButtonProps={{ autoFocus: true, ...okButtonProps }}
        onConfirm={(e) => { back(); return onConfirm ? onConfirm(e) : undefined; }} onCancel={(e) => { back(); if (onCancel) onCancel(e); }}>
        {children}
      </Popconfirm>
    </span>
  );
}
