import { useEffect, useRef, useState } from 'react';
import { Button, Select, Spin } from 'antd';
import { CloseOutlined } from '@ant-design/icons';
import api, { errMsg } from '../../api/client';
import { API, BLANK, fmtInt } from './helpers';

const SEARCH_WAIT = 250;   // ms to wait after the last key before the list is asked for

/**
 * One filter: a field and the values of it that stay (a record stays when its value is ANY of the picked ones; separate filters all have to hold).
 * The values are read from the server for the chosen inventories and the "include decommissioned" setting, when the list is opened, and again as you type.
 */
export default function FilterRow({ filter, label, inventories, includeDecommissioned, onChange, onRemove, disabled }) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [data, setData] = useState({ values: [], truncated: false, loading: false, error: null });
  const seq = useRef(0);
  const invKey = inventories.join('|');

  useEffect(() => {
    if (!open) return undefined;
    const my = ++seq.current; const ctl = new AbortController();
    setData((d) => ({ ...d, loading: true, error: null }));
    const t = setTimeout(() => {
      api.post(`${API}/values`, { inventories, field: filter.field, includeDecommissioned, q: search }, { signal: ctl.signal })
        .then((r) => { if (my === seq.current) setData({ values: r.data.values || [], truncated: !!r.data.truncated, loading: false, error: null }); })
        .catch((e) => { if (ctl.signal.aborted || my !== seq.current || (e && e.code === 'ERR_CANCELED')) return; setData({ values: [], truncated: false, loading: false, error: errMsg(e) }); });
    }, search ? SEARCH_WAIT : 0);
    return () => { clearTimeout(t); ctl.abort(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, search, invKey, includeDecommissioned, filter.field]);

  const options = data.values.map((v) => ({ value: v.value, label: v.value, count: v.count }));
  return (
    <div className="wp-filter" role="group" aria-label={`Filter on ${label}`}>
      <span className="wp-filter-field" title={label}>{label}</span>
      <Select
        className="wp-filter-values" mode="multiple" allowClear showSearch filterOption={false} maxTagCount="responsive" disabled={disabled}
        placeholder="All values" aria-label={`Values of ${label}`} value={filter.values} options={options}
        open={open} onOpenChange={(o) => { setOpen(o); if (!o) setSearch(''); }} onSearch={setSearch}
        onChange={(values) => { onChange(values); setSearch(''); }}
        loading={data.loading}
        notFoundContent={data.loading ? <Spin size="small" /> : data.error ? <span className="wp-err">{data.error}</span> : <span className="wp-muted">{search ? 'No value matches' : 'No values'}</span>}
        optionRender={(o) => <span className="wp-opt"><span className="wp-opt-v">{o.label === BLANK ? <i>{BLANK}</i> : o.label}</span><span className="wp-opt-n">{fmtInt(o.data.count)}</span></span>}
        popupRender={(menu) => (<>{menu}{data.truncated ? <div className="wp-opt-more">Showing the first {options.length} values. Type to narrow the list.</div> : null}</>)}
      />
      <Button type="text" icon={<CloseOutlined />} aria-label={`Remove the filter on ${label}`} title="Remove this filter" onClick={onRemove} disabled={disabled} />
    </div>
  );
}
