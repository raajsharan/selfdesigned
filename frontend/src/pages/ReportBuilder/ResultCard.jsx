import { Alert, Button, Dropdown, Empty, Skeleton, Spin, Switch } from 'antd';
import { DownOutlined, DownloadOutlined, FileExcelOutlined, FileTextOutlined, ReloadOutlined } from '@ant-design/icons';
import dayjs from 'dayjs';
import { fmtNum, isChartViz } from './helpers';
import TableView from './TableView';
import ChartView from './ChartView';
import PivotView from './PivotView';

const SCOPE_WORD = { current: 'current rows', former: 'former rows', all: 'all rows' };
const plural = (n, one, many) => `${fmtNum(n, 0)} ${n === 1 ? one : many}`;

function countText(r) {
  if (r.viz === 'table') return plural(r.total, 'row', 'rows');
  if (r.viz === 'pivot') {
    const rows = (r.rowTotals || []).length;
    return `${plural(rows, 'row group', 'row groups')}${r.columnField ? `, ${plural(new Set((r.colTotals || []).map((c) => c.c)).size, 'column', 'columns')}` : ''}`;
  }
  return plural(Number.isFinite(r.groupCount) ? r.groupCount : (r.rows || []).length, 'group', 'groups');
}
const isEmpty = (r) => (r.viz === 'table' ? !(r.total > 0) : r.viz === 'pivot' ? !(r.cells || []).length && !(r.rowTotals || []).length : !(r.rows || []).length);

/** The result: a toolbar (what was counted, Show data, Export, Refresh) and the table, chart or pivot table under it, with every state in between. */
export default function ResultCard({ cfg, cat, result, loading, error, hint, onRefresh, onExport, exporting, onPage, onSort, onClearFilters, showData, onShowData }) {
  const chart = result && isChartViz(result.viz);
  let body;
  if (error) {
    body = <Alert type="error" showIcon message="The report could not be run" description={error} action={<Button size="small" onClick={onRefresh}>Try again</Button>} />;
  } else if (hint) {
    body = <div className="rb-state"><Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={hint} /></div>;
  } else if (!result) {
    body = loading ? <Skeleton active paragraph={{ rows: 6 }} /> : null;
  } else if (isEmpty(result)) {
    const filtered = cfg.filters.length > 0;
    body = (
      <div className="rb-state">
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={filtered ? 'No rows match these filters' : 'These sources have no rows to report on'}>
          {filtered ? <Button onClick={onClearFilters}>Clear filters</Button> : (cat.hasScope && cfg.scope === 'current' ? <span className="rb-hint">Try "All" under Rows to include.</span> : null)}
        </Empty>
      </div>
    );
  } else {
    body = result.viz === 'table' ? <TableView result={result} table={cfg.table} onPage={onPage} onSort={onSort} />
      : result.viz === 'pivot' ? <PivotView result={result} />
        : <ChartView result={result} cfg={cfg} cat={cat} showData={showData} />;
  }
  const trunc = result && result.viz === 'pivot' && result.truncated ? [result.truncated.rows ? 'Only the 500 largest row groups are shown.' : '', result.truncated.columns ? 'Only the 30 largest columns are shown.' : ''].filter(Boolean).join(' ') : '';
  const canExport = !!result && !error && !hint && !isEmpty(result);

  return (
    <section className="rb-card rb-result" aria-label="Report result">
      <div className="rb-tbar">
        <div className="rb-tinfo" aria-live="polite">
          {result && !error && !hint ? (
            <>
              <b>{countText(result)}</b>
              <span className="rb-muted" title={(result.sources || []).map((s) => s.label).join(', ')}>
                from {(result.sources || []).map((s) => s.label).join(', ')}{cat.hasScope && SCOPE_WORD[result.scope] ? `, ${SCOPE_WORD[result.scope]}` : ''}
              </span>
              {result.generatedAt ? <span className="rb-muted">Generated {dayjs(result.generatedAt).format('D MMM YYYY HH:mm')}</span> : null}
            </>
          ) : <span className="rb-muted">Result</span>}
        </div>
        <div className="rb-tact">
          {chart ? <label className="rb-inline"><Switch size="small" checked={showData} onChange={onShowData} /> Show data</label> : null}
          <Dropdown trigger={['click']} disabled={!canExport} menu={{ items: [
            { key: 'csv', icon: <FileTextOutlined />, label: 'CSV (.csv)' },
            { key: 'xlsx', icon: <FileExcelOutlined />, label: 'Excel (.xlsx)' },
          ], onClick: ({ key }) => onExport(key) }}>
            <Button icon={<DownloadOutlined />} loading={!!exporting} disabled={!canExport}>Export <DownOutlined /></Button>
          </Dropdown>
          <Button icon={<ReloadOutlined />} onClick={onRefresh} loading={loading && !!result} disabled={!!hint}>Refresh</Button>
        </div>
      </div>
      <Spin spinning={loading && !!result && !error} tip="Running the report...">
        <div className="rb-body">{body}</div>
      </Spin>
      {trunc ? <div className="rb-note">{trunc}</div> : null}
    </section>
  );
}
