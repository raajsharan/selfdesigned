import { useMemo } from 'react';
import { Link } from 'react-router-dom';
import { Button, Grid, Table, Tag, Tooltip } from 'antd';
import { DownloadOutlined } from '@ant-design/icons';
import { downloadCsv } from '../../../utils/csv';
import { pager } from '../../../utils/pager';
import { PROBLEM_COLUMNS, STATES, STATE_ORDER, fillText, importable, problemRows } from './helpers';

/** What a row would do, in words. */
function Details({ r, labelOf, canTransfer }) {
  const differ = r.differ?.length ? (
    <div className="ir-diff">Differs from the stored value (kept as it is): {r.differ.map((d) => (
      <Tooltip key={d.field} title={`Stored: ${d.stored}. In the file: ${d.file}`}><span className="ir-diff-item">{labelOf(d.field)} ({d.stored} / {d.file})</span></Tooltip>))}
    </div>) : null;
  const kept = r.kept?.length ? <div className="ir-muted">{r.kept.map(labelOf).join(', ')}: password already set, kept</div> : null;
  if (r.state === 'new') return <><span>New record</span>{r.note && <div className="ir-note">{r.note}</div>}</>;
  if (r.state === 'update') return <><div>Fills: {fillText(r, labelOf)}</div>{differ}{kept}</>;
  if (r.state === 'uptodate') return <><span className="ir-muted">Already there: no empty field to fill</span>{differ}{kept}</>;
  if (r.state === 'elsewhere') {
    return <span>On &quot;{r.elsewhere?.title}&quot;. {canTransfer ? <Link to="/admin/asset-transfer">Move it with Asset Transfer</Link> : 'Move it with Asset Transfer.'}</span>;
  }
  return <span className="ir-bad">{r.error}</span>;
}

/** Summary strip (it filters), the table of rows with a tick box for the ones that can be imported, and the CSV of the problem rows. */
export default function PreviewTable({ rows, summary, filter, onFilter, selected, onSelect, labelOf, canTransfer, disabled }) {
  const wide = Grid.useBreakpoint().md !== false;                 // a narrow window drops the Name column and shows the name under the IP
  const shown = useMemo(() => (filter === 'all' ? rows : rows.filter((r) => r.state === filter)), [rows, filter]);
  const importableShown = useMemo(() => shown.filter(importable).map((r) => r.row), [shown]);
  const problems = (summary.invalid || 0) + (summary.elsewhere || 0);
  const tiles = [{ key: 'all', label: 'All', n: summary.total }, ...STATE_ORDER.map((k) => ({ key: k, label: STATES[k].label, n: summary[k] || 0 }))];

  return (
    <div className="ir-preview">
      <div className="ir-sum" role="group" aria-label="Verification summary: choose a result to filter the rows">
        {tiles.map((t) => (
          <button key={t.key} type="button" className={`ir-sum-tile ${t.key} ${filter === t.key ? 'on' : ''}`} aria-pressed={filter === t.key} onClick={() => onFilter(t.key)} disabled={disabled}>
            <span className="ir-sum-n">{t.n}</span><span className="ir-sum-l">{t.label}</span>
          </button>))}
      </div>
      <div className="ir-preview-bar">
        <span className="ir-muted">{shown.length} row{shown.length === 1 ? '' : 's'} shown, {selected.size} ticked. New and Update rows are ticked for you; the others cannot be ticked.</span>
        <span className="ir-grow" />
        <Button size="small" disabled={disabled || !importableShown.length} onClick={() => onSelect(new Set([...selected, ...importableShown]))}>Tick all shown</Button>
        <Button size="small" disabled={disabled || !selected.size} onClick={() => onSelect(new Set())}>Clear ticks</Button>
        <Button size="small" icon={<DownloadOutlined />} disabled={!problems} onClick={() => downloadCsv(`import-problem-rows-${new Date().toISOString().slice(0, 10)}.csv`, PROBLEM_COLUMNS, problemRows(rows))}>Problem rows (CSV)</Button>
      </div>
      <Table size="small" rowKey="row" dataSource={shown} pagination={pager(25, shown.length)} scroll={{ x: wide ? 760 : 640 }} locale={{ emptyText: 'No rows with this result' }}
        rowSelection={{
          selectedRowKeys: [...selected], preserveSelectedRowKeys: true, columnWidth: 44,
          getCheckboxProps: (r) => ({ disabled: disabled || !importable(r), 'aria-label': `Row ${r.row}` }),
          onChange: (keys, _rows, info) => {
            // preserveSelectedRowKeys keeps ticks on other pages and under other filters; only importable rows can be in the set
            const ok = new Set(rows.filter(importable).map((r) => r.row));
            onSelect(new Set(keys.filter((k) => ok.has(k))));
            return info;
          },
        }}
        columns={[
          { title: 'Row', dataIndex: 'row', width: 64, sorter: (a, b) => a.row - b.row },
          { title: 'IP address', dataIndex: 'ip', width: 150, render: (v, r) => (<>{v ? <span className="mono">{v}</span> : <span className="ir-muted">(none)</span>}{!wide && r.name && <div className="ir-muted ir-name-inline">{r.name}</div>}</>) },
          ...(wide ? [{ title: 'Name', dataIndex: 'name', width: 200, ellipsis: true, render: (v) => v || <span className="ir-muted">-</span> }] : []),
          { title: 'Status', dataIndex: 'state', width: 110, render: (s) => <Tooltip title={STATES[s].hint}><Tag color={STATES[s].color} style={{ marginInlineEnd: 0 }}>{STATES[s].label}</Tag></Tooltip> },
          { title: 'What would change', className: 'ir-details', width: wide ? undefined : 260, render: (_, r) => <Details r={r} labelOf={labelOf} canTransfer={canTransfer} /> },
        ]} />
    </div>
  );
}
