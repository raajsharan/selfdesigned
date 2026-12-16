import { memo, useState } from 'react';
import { Alert, Button, Input, Popover, Switch, Tooltip } from 'antd';
import { ArrowDownOutlined, ArrowUpOutlined, DeleteOutlined, QuestionCircleOutlined, SaveOutlined, UndoOutlined } from '@ant-design/icons';
import Confirm from './Confirm';
import Markup from './Markup';
import { autoLabel, autoNote, conflictText, contentCount, hasProblem, isDirty, sectionProblems, sectionStamp } from './helpers';
import './status.css';   // the tags and the text styles of the report: the preview looks exactly like the report

/** What the small markup can do, with the keys to type. Shown in a popover next to the text. */
const HELP = [
  ['- item   or   * item', 'A bullet'],
  ['1. item   or   1) item', 'A numbered item (the items one after the other form one list)'],
  ['## Heading', 'A bold sub-heading'],
  ['**bold**', 'Bold words'],
  ['https://example.com', 'A link (only http and https addresses become links)'],
  ['an empty line', 'A new paragraph'],
];
function FormattingHelp() {
  const content = (
    <div className="wse-help">
      <table>
        <thead><tr><th scope="col">You type</th><th scope="col">You get</th></tr></thead>
        <tbody>{HELP.map(([k, v]) => <tr key={k}><td><code>{k}</code></td><td>{v}</td></tr>)}</tbody>
      </table>
      <p>Anything else is shown as plain text.</p>
    </div>
  );
  return (
    <Popover trigger="click" placement="bottomLeft" title="Formatting" content={content} overlayStyle={{ maxWidth: 'min(460px, calc(100vw - 32px))' }}>
      <button type="button" className="wse-linkbtn" aria-haspopup="dialog"><QuestionCircleOutlined aria-hidden="true" /> Formatting</button>
    </Popover>
  );
}

/**
 * One section of the report in the editor. It only draws: the typed text (`edit`) and every action live in the editor, so a card is redrawn only when its own props change
 * (the callbacks are stable and take the id).
 */
function SectionCard({ s, index, total, edit, conflict, saving, autoTypes, onEdit, onSave, onDiscard, onMove, onDelete, onKeepMine, onReload }) {
  const [preview, setPreview] = useState(false);
  const auto = s.kind === 'auto';
  const title = edit && edit.title !== undefined ? edit.title : s.title;
  const content = edit && edit.content !== undefined ? edit.content : s.content;
  const dirty = isDirty(s, edit);
  const problems = sectionProblems(edit);
  const bad = hasProblem(problems);
  const shown = title.trim() || s.title;
  const keys = (e) => { if ((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'S')) { e.preventDefault(); if (dirty && !bad && !saving && !conflict) onSave(s.id); } };
  const idTitle = `wse-title-${s.id}`; const idText = `wse-text-${s.id}`;

  return (
    <li className={`wse-sec${dirty ? ' wse-dirty' : ''}${conflict ? ' wse-conflict' : ''}`} id={`wse-sec-${s.id}`}>
      <div className="wse-sec-head">
        <span className="wse-num" aria-hidden="true">{index + 1}</span>
        <div className="wse-title-box">
          <Input id={idTitle} className="wse-title" value={title} onChange={(e) => onEdit(s.id, { title: e.target.value })} onKeyDown={keys} status={problems.title ? 'error' : undefined}
            aria-label={`Title of section ${index + 1}`} aria-invalid={problems.title ? 'true' : undefined} aria-describedby={problems.title ? `${idTitle}-err` : undefined} />
          {problems.title && <div className="wse-err" id={`${idTitle}-err`} role="alert">{problems.title}</div>}
        </div>
        <div className="wse-sec-tools">
          <span className="wse-sec-meta">
            {dirty && <span className="wse-dot" role="img" aria-label="Unsaved changes" title="Unsaved changes" />}
            <span className={`ws-tag ${auto ? 'ws-tag-auto' : 'ws-tag-manual'}`}>{auto ? 'Auto' : 'Manual'}</span>
          </span>
          <span className="wse-btns">
            <Tooltip title="Move up"><Button id={`wse-up-${s.id}`} size="small" icon={<ArrowUpOutlined />} disabled={index === 0} onClick={() => onMove(s.id, -1)} aria-label={`Move "${shown}" up`} /></Tooltip>
            <Tooltip title="Move down"><Button id={`wse-down-${s.id}`} size="small" icon={<ArrowDownOutlined />} disabled={index === total - 1} onClick={() => onMove(s.id, 1)} aria-label={`Move "${shown}" down`} /></Tooltip>
            <Confirm title="Delete this section?" placement="bottomRight" okText="Delete" okButtonProps={{ danger: true }} onConfirm={() => onDelete(s.id)}
              description={<div className="wse-pop">{dirty ? 'Your unsaved changes in it are lost too. ' : ''}It leaves the live report. The weeks already saved keep their own copy.</div>}>
              <Tooltip title="Delete"><Button size="small" danger icon={<DeleteOutlined />} aria-label={`Delete section "${shown}"`} /></Tooltip>
            </Confirm>
          </span>
        </div>
      </div>

      {conflict && (
        <Alert className="wse-conflict-note" type="warning" showIcon message={conflictText(conflict)}
          description={(
            <div>
              <div>Reload this section to use their version (what you typed here is replaced), or keep your text: saving it then replaces their change.</div>
              <details className="wse-theirs">
                <summary>Show their version</summary>
                {conflict.title !== s.title && <div className="wse-theirs-title"><b>Title:</b> {conflict.title}</div>}
                <pre>{conflict.content || '(no text)'}</pre>
              </details>
            </div>
          )}
          action={(
            <div className="wse-conflict-btns">
              <Button size="small" onClick={() => onKeepMine(s.id)}>Keep my text</Button>
              <Confirm title="Replace what you typed with their version?" okText="Reload this section" onConfirm={() => onReload(s.id)}><Button size="small" type="primary">Reload this section</Button></Confirm>
            </div>
          )} />
      )}

      <div className="wse-body">
        {auto && <div className="wse-auto-note"><span>{autoNote(s.auto_type)}</span><span className="wse-faint"> Kind of figures: {autoLabel(autoTypes, s.auto_type)}.</span></div>}
        <div className="wse-text-bar">
          <label htmlFor={idText} className="wse-lbl">{auto ? 'Note under the figures' : 'Content'}</label>
          <span className="wse-text-tools">
            <FormattingHelp />
            <label className="wse-switch"><Switch size="small" checked={preview} onChange={setPreview} aria-label={`Show a preview of the text of section ${index + 1}`} /> Preview</label>
          </span>
        </div>
        <div className={`wse-edit${preview ? ' wse-split' : ''}`}>
          <div className="wse-edit-in">
            <Input.TextArea id={idText} value={content} onChange={(e) => onEdit(s.id, { content: e.target.value })} onKeyDown={keys} spellCheck autoSize={{ minRows: auto ? 2 : 3, maxRows: 22 }}
              status={problems.content ? 'error' : undefined} placeholder={auto ? 'Optional: a note shown under the figures' : 'Nothing here yet. Type the text of this section.'}
              aria-invalid={problems.content ? 'true' : undefined} aria-describedby={`${idText}-hint`} />
            <div className={`wse-hint${problems.content ? ' wse-err' : ''}`} id={`${idText}-hint`}>{problems.content || `${contentCount(content)} characters`}</div>
          </div>
          {preview && (
            <div className="wse-preview" role="region" aria-label={`Preview of section ${index + 1}`}>
              <div className="wse-preview-h">Preview</div>
              <Markup text={content} empty={auto ? 'No note: the figures are shown on their own.' : 'No content yet.'} />
            </div>
          )}
        </div>
      </div>

      <div className="wse-sec-foot">
        <span className="wse-faint">{sectionStamp(s)}</span>
        <span className="wse-foot-btns">
          {dirty && <Button size="small" icon={<UndoOutlined />} onClick={() => onDiscard(s.id)} disabled={saving}>Discard changes</Button>}
          <Tooltip title={conflict ? 'Choose what to do about the other change first' : bad ? 'Fix the problem above first' : dirty ? 'Save this section (Ctrl+S)' : 'Nothing to save'}>
            <Button size="small" type="primary" icon={<SaveOutlined />} disabled={!dirty || bad || !!conflict} loading={saving} onClick={() => onSave(s.id)}>Save</Button>
          </Tooltip>
        </span>
      </div>
    </li>
  );
}

export default memo(SectionCard);
