import { useCallback, useEffect, useRef, useState } from 'react';
import { AutoComplete, Button, DatePicker, Input, InputNumber, Select } from 'antd';
import { DeleteOutlined, FilterOutlined, PlusOutlined } from '@ant-design/icons';
import dayjs from 'dayjs';
import api from '../../api/client';
import { MAX_FILTERS, defaultOp, incompleteFilters, newFilter, opKind, opsFor } from './helpers';
import { FIELD_SELECT, fieldOpts } from './fieldUi';

const DATE_FMT = 'YYYY-MM-DD';
const asDay = (s) => (typeof s === 'string' && dayjs(s, DATE_FMT, true).isValid() ? dayjs(s, DATE_FMT) : null);

/** Suggestions for a text filter: the distinct values of a field in the selected sources, looked up as you type (and remembered for a while). */
function useValues(cfg, hasScope) {
  const cache = useRef(new Map());
  const ctx = `${cfg.sources.join('|')}#${hasScope ? cfg.scope : ''}`;
  const last = useRef(ctx);
  if (last.current !== ctx) { cache.current = new Map(); last.current = ctx; }
  const { sources, scope } = cfg;
  return useCallback(async (field, q) => {
    const key = `${ctx}\u0001${field}\u0001${q.toLowerCase()}`;
    const hit = cache.current.get(key); if (hit) return hit;
    const r = await api.post('/report-builder/values', { sources, ...(hasScope ? { scope } : {}), field, q });
    const out = { values: Array.isArray(r.data.values) ? r.data.values : [], truncated: !!r.data.truncated };
    cache.current.set(key, out); return out;
  }, [ctx, sources, scope, hasScope]);
}

/** A text value picked from what the data holds (but anything can be typed). `many` allows several (is any of / is none of). */
function ValueSuggest({ field, many, value, onChange, fetchValues }) {
  const [st, setSt] = useState({ values: [], truncated: false, loading: false, failed: false });
  const timer = useRef(null); const seq = useRef(0);
  useEffect(() => () => clearTimeout(timer.current), []);
  const load = (q) => {
    const my = ++seq.current; setSt((s) => ({ ...s, loading: true, failed: false }));
    fetchValues(field, q).then((r) => { if (my === seq.current) setSt({ values: r.values, truncated: r.truncated, loading: false, failed: false }); })
      .catch(() => { if (my === seq.current) setSt((s) => ({ ...s, loading: false, failed: true })); });
  };
  const search = (q) => { clearTimeout(timer.current); timer.current = setTimeout(() => load(q), 300); };
  const options = st.values.map((v) => ({ value: v, label: v }));
  const empty = st.loading ? 'Looking up values...' : st.failed ? 'The values could not be loaded. You can still type one.' : 'No matching value. Press Enter to use what you typed.';
  if (!many) {
    return <AutoComplete style={{ width: '100%' }} allowClear placeholder="Value" aria-label="Filter value" value={value} options={options} onFocus={() => load('')} onSearch={search} onChange={onChange} notFoundContent={empty} />;
  }
  return (
    <Select style={{ width: '100%' }} mode="tags" allowClear maxCount={200} placeholder="Pick or type values" aria-label="Filter values" value={Array.isArray(value) ? value : []} options={options}
      onFocus={() => load('')} onSearch={search} onChange={(v) => onChange(v.length ? v : undefined)} notFoundContent={empty}
      popupRender={(menu) => <>{menu}{st.truncated ? <div className="rb-opt-more">Showing the first {st.values.length} values. Type to narrow them down.</div> : null}</>} />
  );
}

/** The value box of one filter: which one depends on the field's type and the operator. */
function ValueEditor({ f, onPatch, fetchValues }) {
  const kind = opKind(f.op); const v = f.value;
  if (kind === 'none') return <span className="rb-fnone">No value needed</span>;
  if (f.type === 'number') {
    if (kind === 'range') {
      const pair = Array.isArray(v) ? v : [null, null]; const set = (i, n) => { const x = [pair[0] ?? null, pair[1] ?? null]; x[i] = n; onPatch({ value: x }); };
      return <div className="rb-pair"><InputNumber aria-label="From" placeholder="From" value={pair[0]} onChange={(n) => set(0, n)} style={{ width: '100%' }} /><span>and</span><InputNumber aria-label="To" placeholder="To" value={pair[1]} onChange={(n) => set(1, n)} style={{ width: '100%' }} /></div>;
    }
    return <InputNumber aria-label="Filter value" placeholder="Number" value={typeof v === 'number' ? v : null} onChange={(n) => onPatch({ value: n === null ? undefined : n })} style={{ width: '100%' }} />;
  }
  if (f.type === 'date' || f.type === 'datetime') {
    if (kind === 'days') return <div className="rb-pair"><InputNumber aria-label="Days" min={1} max={36500} precision={0} placeholder="30" value={typeof v === 'number' ? v : null} onChange={(n) => onPatch({ value: n === null ? undefined : n })} style={{ width: '100%' }} /><span>days</span></div>;
    if (kind === 'range') {
      const a = Array.isArray(v) ? asDay(v[0]) : null; const b = Array.isArray(v) ? asDay(v[1]) : null;
      return <DatePicker.RangePicker allowClear format="D MMM YYYY" style={{ width: '100%' }} value={a && b ? [a, b] : null} onChange={(d) => onPatch({ value: d && d[0] && d[1] ? [d[0].format(DATE_FMT), d[1].format(DATE_FMT)] : undefined })} />;
    }
    return <DatePicker allowClear format="D MMM YYYY" placeholder="Pick a date" aria-label="Filter date" style={{ width: '100%' }} value={asDay(v)} onChange={(d) => onPatch({ value: d ? d.format(DATE_FMT) : undefined })} />;
  }
  // text
  if (kind === 'many') return <ValueSuggest many field={f.field} value={v} onChange={(x) => onPatch({ value: x })} fetchValues={fetchValues} />;
  if (f.op === 'eq' || f.op === 'neq') return <ValueSuggest field={f.field} value={typeof v === 'string' ? v : ''} onChange={(x) => onPatch({ value: x === '' ? undefined : x })} fetchValues={fetchValues} />;
  return <Input allowClear maxLength={200} placeholder="Text" aria-label="Filter value" value={typeof v === 'string' ? v : ''} onChange={(e) => onPatch({ value: e.target.value === '' ? undefined : e.target.value })} />;
}

/** What a value becomes when the operator changes: kept when it still fits, a single value turned into a list (or back), else cleared. */
function valueForOp(f, op) {
  const from = opKind(f.op); const to = opKind(op); const v = f.value;
  if (from === to) return v;
  if (from === 'one' && to === 'many') return typeof v === 'string' && v ? [v] : undefined;
  if (from === 'many' && to === 'one') return Array.isArray(v) ? v[0] : undefined;
  return undefined;
}

/** "Filters": rows of [field] [operator] [value]; a row without a value yet is not applied. */
export default function FilterBuilder({ cfg, cat, change }) {
  const fetchValues = useValues(cfg, cat.hasScope);
  const list = cfg.filters; const open = incompleteFilters(list);
  const patch = (id, p) => change((c) => ({ ...c, filters: c.filters.map((f) => (f.id === id ? { ...f, ...p } : f)) }));
  const add = () => change((c) => {
    const first = c.sources.length ? (cat.fields.find((f) => f.key !== '_source') || cat.fields[0]) : null; if (!first) return c;
    return { ...c, filters: [...c.filters, newFilter(first.key, first.type)] };
  });
  const fields = fieldOpts(cat.fields);
  return (
    <div className="rb-filters">
      <div className="rb-fhead">
        <div className="rb-lbl rb-lbl-flat"><FilterOutlined /> Filters{list.length ? <span className="rb-count">{list.length}</span> : null}</div>
        <div className="rb-fbtns">
          <Button size="small" icon={<PlusOutlined />} onClick={add} disabled={list.length >= MAX_FILTERS}>Add filter</Button>
          {list.length ? <Button size="small" type="link" onClick={() => change((c) => ({ ...c, filters: [] }))}>Clear filters</Button> : null}
        </div>
      </div>
      {list.length === 0 ? <div className="rb-hint">No filters: every row of the selected sources is included.</div> : null}
      {list.map((f, i) => (
        <div className="rb-frow" role="group" aria-label={`Filter ${i + 1}`} key={f.id}>
          <div className="rb-ff"><Select {...FIELD_SELECT} aria-label="Filter field" value={f.field} options={fields}
            onChange={(k) => { const t = cat.map[k].type; patch(f.id, t === f.type ? { field: k } : { field: k, type: t, op: defaultOp(t), value: undefined }); }} /></div>
          <div className="rb-fo"><Select aria-label="Filter operator" style={{ width: '100%' }} value={f.op} options={opsFor(f.type)} onChange={(op) => patch(f.id, { op, value: valueForOp(f, op) })} /></div>
          <div className="rb-fv"><ValueEditor f={f} onPatch={(p) => patch(f.id, p)} fetchValues={fetchValues} /></div>
          <Button type="text" danger icon={<DeleteOutlined />} aria-label={`Remove filter ${i + 1}`} onClick={() => change((c) => ({ ...c, filters: c.filters.filter((x) => x.id !== f.id) }))} />
        </div>
      ))}
      {open ? <div className="rb-hint">{open === 1 ? 'One filter has no value yet and is not applied.' : `${open} filters have no value yet and are not applied.`}</div> : null}
    </div>
  );
}
