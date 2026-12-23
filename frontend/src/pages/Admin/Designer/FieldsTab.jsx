import { useEffect, useState } from 'react';
import { Alert, App, AutoComplete, Button, Checkbox, Input, Modal, Popconfirm, Radio, Select, Switch, Table, Tag } from 'antd';
import { DeleteOutlined, PlusOutlined, DatabaseOutlined } from '@ant-design/icons';
import { Link } from 'react-router-dom';
import api, { errMsg } from '../../../api/client';
import { useAuth } from '../../../context/AuthContext';
import { Draggable, DropZone, move } from '../../../components/dnd';
import { dropdownFields, keyFrom, parentCategory, placeOnForm, rewriteKey, uid } from './util';

export const TYPE_LABEL = { hostname_suggest: 'Suggested hostname (computed, not stored)', mac: 'MAC address (AA:BB:CC:DD:EE:FF)', text: 'Text', textarea: 'Long text', number: 'Number', boolean: 'Yes / No', date: 'Date', select: 'Choice list', ip: 'IP address (x.x.x.x)', password: 'Password (encrypted)' };

/**
 * condFields: the fields "Only show this field when another field has a value" can be tied to (the page's other fields by default;
 * the Field Library passes its other library fields). dropdowns: Dropdown Master values, to offer the values of a list field.
 */
export function FieldBody({ f, i, config, set, meta, categories, locked, rename, condFields, dropdowns }) {
  const others = config.fields.filter((x) => x.key !== f.key);
  const usedRoles = new Set(others.filter((x) => x.role).map((x) => x.role));
  const pool = (condFields || others).filter((x) => x.key !== f.key && x.type !== 'hostname_suggest');
  const cond = pool.find((x) => x.key === f.showIf?.key);
  const condValues = cond && cond.type === 'select' ? (cond.options?.length ? cond.options : (dropdowns && dropdowns[cond.optionsCategory]) || []) : [];
  const startCond = (x) => ({ key: x.key, value: x.type === 'boolean' ? true : '' });
  const upd = (patch) => set((c) => { const fields = [...c.fields]; fields[i] = { ...fields[i], ...patch }; return { ...c, fields }; });
  const row = { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12, marginBottom: 12 };
  if (f.system) return (   // a system field: only its label and help text can be changed
    <div className="field-card-body">
      <Alert type="info" showIcon style={{ marginBottom: 12 }} message="Filled in automatically, read-only"
        description="The ManageEngine agent state of the record: the same state ME Status shows, kept up to date by the server. It cannot be edited, imported or changed in bulk. Place it on the form and the table like any field. Removing it from this page keeps it off this page." />
      <div style={row}>
        <label>Label<Input value={f.label} onChange={(e) => upd({ label: e.target.value })} /></label>
        <label>Key <span style={{ color: 'var(--muted-2)' }}>(fixed)</span><Input className="mono" value={f.key} disabled /></label>
      </div>
      <label style={{ display: 'block', marginBottom: 12 }}>Help text (shown under the field)<Input value={f.hint || ''} maxLength={200} onChange={(e) => upd({ hint: e.target.value })} /></label>
    </div>);
  return (
    <div className="field-card-body">
      <div style={row}>
        <label>Label<Input value={f.label} onChange={(e) => { const label = e.target.value; upd({ label }); if (f._auto) rename(f.key, keyFrom(label, new Set(others.map((x) => x.key)))); }} /></label>
        <label>Key <span style={{ color: 'var(--muted-2)' }}>{locked ? '(fixed: records already use it)' : '(used in imports and the API)'}</span>
          <Input className="mono" value={f.key} disabled={locked} onChange={(e) => { upd({ _auto: false }); rename(f.key, e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '')); }} /></label>
      </div>
      <div style={row}>
        <label>Type<Select style={{ width: '100%' }} value={f.type} onChange={(type) => upd({ type, ...(type === 'password' || type === 'hostname_suggest' ? { role: undefined, unique: false } : {}), ...(type === 'hostname_suggest' ? { required: false } : {}) })} options={meta.types.map((t) => ({ value: t, label: TYPE_LABEL[t] || t }))} /></label>
        <label>Meaning <span style={{ color: 'var(--muted-2)' }}>(lets reports, uniqueness and decommission find this field)</span>
          <Select style={{ width: '100%' }} allowClear placeholder="None" disabled={f.type === 'password' || f.type === 'hostname_suggest'} value={f.role} onChange={(role) => upd({ role })}
            options={meta.roles.map((r) => ({ value: r.key, label: r.label, disabled: usedRoles.has(r.key) }))} /></label>
      </div>
      <div style={{ display: 'flex', gap: 24, marginBottom: 12, flexWrap: 'wrap' }}>
        <Checkbox checked={!!f.required} disabled={f.type === 'hostname_suggest'} onChange={(e) => upd({ required: e.target.checked })}>Required</Checkbox>
        <Checkbox checked={!!f.unique} disabled={f.type === 'password' || f.type === 'boolean' || f.type === 'hostname_suggest'} onChange={(e) => upd({ unique: e.target.checked })}>Must be unique on this page</Checkbox>
      </div>
      {f.type === 'hostname_suggest' && <Alert type="info" showIcon style={{ marginBottom: 12 }} message="Shows the suggested hostname on the form" description="Place it anywhere on the form. It builds the name from Site, OS, Department (Team), Tier and Asset Tag as set in Administration > Hostname Naming, and offers a button that fills the Hostname field. Nothing is stored in this field." />}
      <label style={{ display: 'block', marginBottom: 12 }}>Help text (shown under the field)<Input value={f.hint || ''} maxLength={200} onChange={(e) => upd({ hint: e.target.value })} /></label>
      {f.type === 'select' && (
        <div style={{ marginBottom: 12 }}>
          <Radio.Group value={f.optionsCategory !== undefined ? 'category' : 'custom'} style={{ marginBottom: 8 }}
            onChange={(e) => (e.target.value === 'category' ? upd({ optionsCategory: categories[0] || '', options: undefined }) : upd({ optionsCategory: undefined, options: [] }))}>
            <Radio value="custom">Custom list</Radio><Radio value="category">Dropdown Master list (shared, editable by admins)</Radio></Radio.Group>
          {f.optionsCategory !== undefined
            ? <AutoComplete style={{ width: '100%' }} placeholder="Pick an existing category or type a new one" value={f.optionsCategory || ''} onChange={(v) => upd({ optionsCategory: String(v).toLowerCase().replace(/[^a-z_]/g, '') })}
                options={categories.map((c) => ({ value: c }))} />
            : <Select mode="tags" style={{ width: '100%' }} placeholder="Type an option and press Enter" value={f.options || []} onChange={(options) => upd({ options })} tokenSeparators={[',']} />}
          {f.optionsCategory !== undefined && (
            <label style={{ display: 'block', marginTop: 8 }}>Depends on <span style={{ color: 'var(--muted-2)' }}>(only list values linked to the choice in another field, e.g. OS Version by OS Type; set each value's “Parent value” in Dropdown Master)</span>
              <Select allowClear style={{ width: '100%' }} placeholder="No (show the whole list)" value={f.dependsOn}
                options={others.filter((x) => x.type === 'select').map((x) => ({ value: x.key, label: x.label }))} onChange={(dependsOn) => upd({ dependsOn })} /></label>)}
        </div>)}
      <div>
        <Switch size="small" checked={!!f.showIf} disabled={!pool.length} onChange={(on) => upd({ showIf: on ? startCond(pool[0]) : undefined })} /> <span style={{ marginLeft: 6 }}>Only show this field when another field has a value</span>
        {!pool.length && <span style={{ marginLeft: 8, color: 'var(--muted)', fontSize: 12 }}>(there is no other field to choose from yet)</span>}
        {f.showIf && (
          <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
            <Select showSearch optionFilterProp="label" style={{ minWidth: 240 }} placeholder="Choose the field" value={cond ? f.showIf.key : undefined}
              options={pool.map((x) => ({ value: x.key, label: x.label }))} onChange={(key) => upd({ showIf: startCond(pool.find((x) => x.key === key)) })} />
            {cond?.type === 'boolean'
              ? <Select style={{ width: 140 }} value={f.showIf.value === true ? 'on' : 'off'} onChange={(v) => upd({ showIf: { ...f.showIf, value: v === 'on' } })} options={[{ value: 'on', label: 'is on' }, { value: 'off', label: 'is off' }]} />
              : condValues.length
                ? <Select showSearch allowClear style={{ width: 220 }} placeholder="equals…" value={f.showIf.value === '' ? undefined : String(f.showIf.value)} options={condValues.map((v) => ({ value: v, label: v }))} onChange={(v) => upd({ showIf: { ...f.showIf, value: v ?? '' } })} />
                : <Input style={{ width: 200 }} placeholder="equals…" value={String(f.showIf.value ?? '')} onChange={(e) => upd({ showIf: { ...f.showIf, value: e.target.value } })} />}
          </div>)}
      </div>
    </div>
  );
}

/** Pick fields from the Field Library; each is copied into the page (a new key if the library key is taken, no role if the page already uses it). */
function LibraryPicker({ open, onClose, config, setConfig, meta }) {
  const { message } = App.useApp(); const { has } = useAuth();
  const [rows, setRows] = useState(null); const [sel, setSel] = useState([]); const [dd, setDd] = useState({});
  useEffect(() => { if (open) { setSel([]); Promise.all([api.get('/field-library'), api.get('/dropdowns')]).then(([l, d]) => { setDd(d.data); setDd(d.data); setRows([...l.data.fields, ...dropdownFields(Object.keys(d.data).filter((k) => !k.startsWith('$')), l.data.fields)]); }).catch((e) => { message.error(errMsg(e)); setRows([]); }); } }, [open, message]);
  const have = new Set(config.fields.map((f) => f.key));
  const add = () => {
    const c = config;
    const taken = new Set(c.fields.map((f) => f.key)); const roles = new Set(c.fields.filter((f) => f.role).map((f) => f.role)); const added = []; const extra = []; const dropped = [];
    const queue = [...sel]; const done = new Set();
    while (queue.length) {
      const id = queue.shift(); if (done.has(id)) continue; done.add(id);
      const row = rows.find((r) => r.id === id); if (!row) continue;
      const { id: _i, key, fromDropdown: _d, ...def } = row;   // eslint-disable-line no-unused-vars
      const k = taken.has(key) ? keyFrom(key, taken) : key; taken.add(k);
      if (def.role && roles.has(def.role)) delete def.role; else if (def.role) roles.add(def.role);
      // A list linked to another list (OS version -> OS type) follows the page's field for that list, when it has one.
      if (def.optionsCategory && !def.dependsOn) { const pc = parentCategory(def.optionsCategory, dd); const pf = pc && c.fields.find((x) => x.optionsCategory === pc); if (pf) def.dependsOn = pf.key; }
      // "Only show when another field has a value": the field it waits on must be on the page too, so it is added as well.
      if (def.showIf) {
        const on = def.showIf.key; const wanted = queue.some((q) => rows.find((r) => r.id === q)?.key === on);
        if (!taken.has(on) && !wanted) {
          const trig = rows.find((r) => r.key === on && !done.has(r.id));
          if (trig) { queue.push(trig.id); extra.push(trig.label); } else { delete def.showIf; dropped.push(def.label); }
        }
      }
      added.push({ ...def, key: k, _id: uid() });
    }
    setConfig(() => placeOnForm({ ...c, fields: [...c.fields, ...added] }, added));
    message.success(`Added ${added.length} field(s) and placed them at the end of the form. Adjust them on the Form tab.${extra.length ? ` Also added ${extra.join(', ')}, which the new field is shown depending on.` : ''}`);
    if (dropped.length) message.warning(`${dropped.join(', ')}: its "only show when" field is no longer in the Field Library, so the condition was left out.`);
    onClose();
  };
  return (
    <Modal open={open} title="Add fields from the Field Library" onCancel={onClose} onOk={add} okText={`Add ${sel.length || ''} field(s)`} okButtonProps={{ disabled: !sel.length }} width={680}>
      <Table size="small" rowKey="id" loading={rows === null} dataSource={rows || []} pagination={false} scroll={{ y: 360 }}
        locale={{ emptyText: has('admin-field-library') ? <span>No library fields yet. <Link to="/admin/field-library">Create some</Link>.</span> : 'No library fields yet.' }}
        rowSelection={{ selectedRowKeys: sel, onChange: setSel }}
        columns={[{ title: 'Field', render: (_, r) => <><b>{r.label}</b> <span className="mono" style={{ color: 'var(--muted-2)' }}>{r.key}</span></> },
          { title: 'Type', dataIndex: 'type', render: (t) => TYPE_LABEL[t] || t },
          { title: '', render: (_, r) => <>{r.role && <Tag color="blue">{meta.roles.find((x) => x.key === r.role)?.label}</Tag>}{r.fromDropdown && <Tag color="green">Dropdown Master list</Tag>}{r.required && <Tag color="red">required</Tag>}{have.has(r.key) && <Tag>key already on page</Tag>}</> }]} />
      <div style={{ marginTop: 8, color: 'var(--muted)', fontSize: 12 }}>Fields are copied: changing the library later does not change this page.</div>
    </Modal>
  );
}

export default function FieldsTab({ config, setConfig, meta, categories, lockedKeys }) {
  const [open, setOpen] = useState(null); const [lib, setLib] = useState(false);
  const fields = config.fields;
  const add = () => setConfig((c) => { const key = keyFrom('New field', new Set(c.fields.map((f) => f.key))); setOpen(key); const nf = { key, label: 'New field', type: 'text', _auto: true, _id: uid() }; return placeOnForm({ ...c, fields: [...c.fields, nf] }, [nf]); });
  const rename = (oldKey, newKey) => { if (!newKey || newKey === oldKey) return; setConfig((c) => rewriteKey(c, oldKey, newKey)); setOpen((o) => (o === oldKey ? newKey : o)); };
  const remove = (key) => setConfig((c) => rewriteKey(c, key, null));
  const reorder = (from, to) => setConfig((c) => ({ ...c, fields: move(c.fields, from, to > from ? to - 1 : to) }));
  return (
    <div style={{ maxWidth: 860 }}>
      <Alert type="info" showIcon style={{ marginBottom: 12 }} message="Define what each record holds" description="Add the fields first, then arrange them on the Form and Table tabs. Give a field a meaning (for example IP address or Asset tag) if you want it to take part in duplicate checks, decommissioning, reports and reconcile." />
      {fields.map((f, i) => (
        <div key={f._id || f.key}>
          <DropZone accept={(d) => d.kind === 'field-order'} onDrop={(d) => reorder(d.index, i)} style={{ height: 6 }} />
          <div className="field-card">
            <Draggable payload={{ kind: 'field-order', index: i }} className="field-card-head" style={{ cursor: 'grab' }}>
              <span style={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', cursor: 'pointer' }} onClick={() => setOpen(open === f.key ? null : f.key)}>
                <b>{f.label}</b><span className="mono" style={{ color: 'var(--muted-2)' }}>{f.key}</span><Tag>{f.system ? 'Automatic (read-only)' : TYPE_LABEL[f.type]}</Tag>
                {f.role && <Tag color="blue">{meta.roles.find((r) => r.key === f.role)?.label}</Tag>}{f.required && <Tag color="red">required</Tag>}{f.unique && <Tag>unique</Tag>}{f.showIf && <Tag>conditional</Tag>}
              </span>
              <Popconfirm title={`Remove “${f.label}”?`} description={f.system ? 'It is removed from this page and is not added back automatically. Records keep the stored value.' : lockedKeys.has(f.key) ? 'Existing records keep the stored value, but it will no longer be shown anywhere.' : 'It will also be removed from the form and table.'} okButtonProps={{ danger: true }} onConfirm={() => remove(f.key)}>
                <Button size="small" type="text" danger icon={<DeleteOutlined />} aria-label={`Remove ${f.label}`} /></Popconfirm>
            </Draggable>
            {open === f.key && <FieldBody f={f} i={i} config={config} set={setConfig} meta={meta} categories={categories} locked={lockedKeys.has(f.key)} rename={rename} />}
          </div>
        </div>))}
      <DropZone accept={(d) => d.kind === 'field-order'} onDrop={(d) => reorder(d.index, fields.length)} style={{ height: 14 }} />
      <Button icon={<PlusOutlined />} onClick={add}>Add field</Button> <Button icon={<DatabaseOutlined />} onClick={() => setLib(true)}>Add from Field Library</Button>
      <LibraryPicker open={lib} onClose={() => setLib(false)} config={config} setConfig={setConfig} meta={meta} />
    </div>
  );
}
