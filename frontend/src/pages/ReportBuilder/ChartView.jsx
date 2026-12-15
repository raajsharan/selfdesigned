import { useMemo } from 'react';
import { Table } from 'antd';
import { BarChart, LineChart, PieChart, defaultFormat } from '../../components/charts';
import { additiveAgg, fmtNum, topFor } from './helpers';
import { longRows, shapeBars, shapeLines, shapePie } from './shape';
import { pager } from '../../utils/pager';

/** A bar / pie / doughnut / line chart of a /run result, with an optional table of the numbers it draws ("Show data"). */
export default function ChartView({ result, cfg, cat, showData }) {
  const { viz, groupBy: gb, metric } = result;
  const ch = cfg.chart; const topN = topFor(viz, ch); const additive = additiveAgg(metric.agg);
  const seriesType = result.series && cat.map[result.series.key] ? cat.map[result.series.key].type : undefined;
  const pie = viz === 'pie' || viz === 'doughnut';
  const shaped = useMemo(() => {
    const o = { topN, order: ch.sort, seriesType };
    return pie ? shapePie(result, o) : viz === 'line' ? shapeLines(result, o) : shapeBars(result, o);
  }, [result, viz, pie, topN, ch.sort, seriesType]);
  const xTitle = gb.bucket ? `${gb.label} (by ${gb.bucket})` : gb.label;
  const aria = `${viz === 'doughnut' ? 'Doughnut' : viz === 'pie' ? 'Pie' : viz === 'line' ? 'Line' : 'Bar'} chart: ${metric.label} by ${gb.label}`;
  const stacked = ch.stacked && additive && !!result.series;
  const horizontal = ch.horizontal === 'on' ? true : ch.horizontal === 'off' ? false : undefined;

  const data = useMemo(() => (pie
    ? shaped.slices.filter((s) => s.value !== null).map((s, i) => ({ key: i, group: s.label, value: s.value }))
    : longRows(shaped, !!result.series)), [shaped, pie, result.series]);
  const dataCols = [
    { title: gb.label, dataIndex: 'group', key: 'group' },
    ...(result.series && !pie ? [{ title: result.series.label, dataIndex: 'series', key: 'series' }] : []),
    { title: metric.label, dataIndex: 'value', key: 'value', align: 'right', render: (v) => fmtNum(v, 2) },
  ];

  return (
    <div className="rb-chart">
      {pie
        ? <PieChart slices={shaped.slices} doughnut={viz === 'doughnut'} showPercent={additive} centerValue={additive ? undefined : null} height={340} ariaLabel={aria} />
        : viz === 'line'
          ? <LineChart categories={shaped.categories} series={shaped.series} format={defaultFormat} xTitle={xTitle} yTitle={metric.label} height={360} ariaLabel={aria} />
          : <BarChart categories={shaped.categories} series={shaped.series} stacked={stacked} horizontal={horizontal} format={defaultFormat} xTitle={xTitle} yTitle={metric.label} height={360} ariaLabel={aria} />}
      {shaped.note ? <div className="rb-note">{shaped.note}</div> : null}
      {showData ? (
        <div className="rb-data">
          <div className="rb-lbl rb-lbl-flat">The numbers in this chart</div>
          {result.seriesTruncated && !pie ? <div className="rb-note" style={{ marginBottom: 8 }}>Only the {shaped.series.length} largest series are in this table.</div> : null}
          <Table size="small" columns={dataCols} dataSource={data} pagination={pager(25, data.length)} scroll={{ x: 'max-content' }} />
        </div>
      ) : null}
    </div>
  );
}
