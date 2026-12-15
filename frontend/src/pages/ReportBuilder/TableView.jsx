import { useLayoutEffect, useMemo, useState } from 'react';
import { Table } from 'antd';
import dayjs from 'dayjs';
import { PAGE_SIZES, fmtNum } from './helpers';

const WIDTH = { text: 190, number: 110, date: 130, datetime: 170, boolean: 90 };

/** A cell by the type of its column: numbers with thousands separators, Yes / No, 6 Mar 2026, 6 Mar 2026 14:05; nothing is a quiet dash. */
export function cell(v, type) {
  if (v === null || v === undefined || v === '') return <span className="rb-null">-</span>;
  if (type === 'number') return fmtNum(v);
  if (type === 'boolean') return v === true || v === 'true' ? 'Yes' : v === false || v === 'false' ? 'No' : String(v);
  if (type === 'date' || type === 'datetime') { const d = dayjs(v); return d.isValid() ? d.format(type === 'datetime' ? 'D MMM YYYY HH:mm' : 'D MMM YYYY') : String(v); }
  return String(v);
}

/**
 * How far down the app's own sticky top bar reaches (its height: 56 px in the compact theme, 64 px in the default one; it is set by the theme, so it is read from the page).
 * The sticky column heading of a long table has to stop below that bar, not behind it.
 */
function useTopBarHeight() {
  const [h, setH] = useState(0);
  useLayoutEffect(() => {
    const bar = [...document.querySelectorAll('.ant-layout-header')].find((el) => { const p = getComputedStyle(el).position; return p === 'sticky' || p === 'fixed'; });
    if (!bar) { setH(0); return undefined; }
    const measure = () => setH(Math.ceil(bar.getBoundingClientRect().height + (parseFloat(getComputedStyle(bar).top) || 0)));
    measure();
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;   // the theme (light / dark, compact) can change the height
    if (ro) ro.observe(bar);
    window.addEventListener('resize', measure);
    return () => { if (ro) ro.disconnect(); window.removeEventListener('resize', measure); };
  }, []);
  return h;
}

/** The data table: the server pages and sorts it, so a click on a heading or a page number asks for new rows. */
export default function TableView({ result, table, onPage, onSort }) {
  const sort = table.sort;
  const offsetHeader = useTopBarHeight();
  const columns = useMemo(() => result.columns.map((col) => ({
    key: col.key, dataIndex: col.key, title: col.label, sorter: true, width: WIDTH[col.type] || 160,
    align: col.type === 'number' ? 'right' : 'left', className: col.type === 'number' ? 'rb-num' : undefined, ellipsis: col.type === 'text' ? true : undefined,
    sortOrder: sort && sort.field === col.key ? (sort.order === 'asc' ? 'ascend' : 'descend') : null,
    render: (v) => cell(v, col.type),
  })), [result.columns, sort]);
  const ids = useMemo(() => new WeakMap(result.rows.map((r, i) => [r, `${table.page}-${i}`])), [result.rows, table.page]);   // rows have no id of their own
  const width = result.columns.reduce((a, c) => a + (WIDTH[c.type] || 160), 0);
  return (
    <Table size="small" rowKey={(r) => ids.get(r)} sticky={{ offsetHeader }} columns={columns} dataSource={result.rows} scroll={{ x: width }} showSorterTooltip={false} className="rb-table"
      pagination={{ current: table.page, pageSize: table.pageSize, total: result.total, showSizeChanger: true, pageSizeOptions: PAGE_SIZES, showTotal: (t) => `${fmtNum(t, 0)} rows`, hideOnSinglePage: result.total <= PAGE_SIZES[0] }}
      onChange={(p, _f, s, extra) => {
        if (extra.action === 'sort') { const k = s.columnKey ?? s.field; onSort(k && s.order ? { field: String(k), order: s.order === 'ascend' ? 'asc' : 'desc' } : null); }
        else if (extra.action === 'paginate') onPage(p.current, p.pageSize);
      }} />
  );
}
