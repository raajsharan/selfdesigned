import { useEffect, useRef, useState } from 'react';
import { Alert, Input, Modal, Radio, Select } from 'antd';
import api, { errMsg } from '../../api/client';
import { API, LIMITS, titleProblem } from './helpers';

/** "Add section": a title and the kind (text typed by the team, or figures the tool calculates). The new section is added at the end of the report. `onAdded(section)` gets it as the server made it. */
export default function AddSectionModal({ open, autoTypes, onClose, onAdded }) {
  const types = Array.isArray(autoTypes) ? autoTypes : [];
  const [title, setTitle] = useState('');
  const [kind, setKind] = useState('manual');
  const [autoType, setAutoType] = useState(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [touched, setTouched] = useState(false);
  const input = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    setTitle(''); setKind('manual'); setAutoType(types.length ? types[0].type : null); setError(null); setTouched(false); setSaving(false);
    const t = setTimeout(() => { if (input.current) input.current.focus(); }, 80);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const problem = titleProblem(title);
  const chosen = types.find((t) => t.type === autoType);
  const canAdd = !problem && (kind === 'manual' || !!chosen) && !saving;

  const add = async () => {
    setTouched(true);
    if (!canAdd) return;
    setSaving(true); setError(null);
    try {
      const r = await api.post(`${API}/sections`, { title: title.trim(), kind, ...(kind === 'auto' ? { auto_type: autoType } : {}) });
      onAdded(r.data);
    } catch (e) { setError(errMsg(e)); } finally { setSaving(false); }
  };

  return (
    <Modal open={open} onCancel={onClose} title="Add section" okText="Add section" onOk={add} okButtonProps={{ disabled: !canAdd, loading: saving }} cancelButtonProps={{ disabled: saving }} destroyOnClose maskClosable={!saving} focusTriggerAfterClose={false}>
      <div className="wse-add">
        {error && <Alert type="error" showIcon message="The section was not added" description={error} />}
        <div className="wse-add-field">
          <label className="wse-lbl" htmlFor="wse-add-title">Title</label>
          <Input id="wse-add-title" ref={input} value={title} onChange={(e) => setTitle(e.target.value)} onPressEnter={add} status={touched && problem ? 'error' : undefined}
            placeholder="For example: Backup status" aria-invalid={touched && problem ? 'true' : undefined} aria-describedby="wse-add-title-err" />
          <div className={`wse-hint${touched && problem ? ' wse-err' : ''}`} id="wse-add-title-err">{touched && problem ? problem : `Up to ${LIMITS.title} characters`}</div>
        </div>
        <div className="wse-add-field">
          <div className="wse-lbl" id="wse-add-kind">What goes in it</div>
          <Radio.Group value={kind} onChange={(e) => setKind(e.target.value)} aria-labelledby="wse-add-kind" className="wse-add-kinds">
            <Radio value="manual"><b>Text</b> <span className="wse-faint">typed by the team (bullets, numbered items, links)</span></Radio>
            <Radio value="auto" disabled={!types.length}><b>Figures</b> <span className="wse-faint">calculated by the tool from the inventory</span></Radio>
          </Radio.Group>
        </div>
        {kind === 'auto' && (
          <div className="wse-add-field">
            <label className="wse-lbl" htmlFor="wse-add-type">Which figures</label>
            <Select id="wse-add-type" className="wse-full" value={autoType} onChange={setAutoType} options={types.map((t) => ({ value: t.type, label: t.label }))} />
            {chosen && <div className="wse-hint">{chosen.description}</div>}
            <div className="wse-hint">Anything you type in the section is shown as a note under the figures.</div>
          </div>
        )}
        <p className="wse-faint wse-add-where">The section is added at the end of the report. Use the arrows on it to move it.</p>
      </div>
    </Modal>
  );
}
