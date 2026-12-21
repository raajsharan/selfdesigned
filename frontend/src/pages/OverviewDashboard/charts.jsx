// Thin wrappers around @ant-design/plots so every chart of the Overview Dashboard is set up the same way (no animation delay surprises, theme-aware, one colour rule).
import { Empty } from 'antd';
import { Bar, Column, Pie } from '@ant-design/plots';
import { ELSE_COLOR, ELSE_NAME, int, shortLabel } from './helpers';

const none = <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No data yet" style={{ padding: '24px 0' }} />;
const cleaned = (rows) => (rows || []).filter((r) => Number(r.n) > 0).map((r) => ({ name: String(r.name ?? '—'), n: Number(r.n) }));

/** Vertical bars, one per row: rows are [{ name, n }]. */
export function ColumnChart({ rows, color = '#1677ff', colors, theme, height = 240 }) {
  const data = cleaned(rows);
  if (!data.length) return none;
  return (
    <div role="img" aria-label={data.map((r) => `${r.name}: ${int(r.n)}`).join(', ')}>
      <Column data={data} xField="name" yField="n" height={height} theme={theme} animate={false} legend={false}
        {...(colors ? { colorField: 'name', scale: { color: { range: colors } } } : {})}
        style={{ maxWidth: 48, radiusTopLeft: 4, radiusTopRight: 4, ...(colors ? {} : { fill: color }) }}
        label={{ text: 'n', position: 'top', textBaseline: 'bottom', style: { fontSize: 11, dy: -4 } }}
        axis={{ x: { labelAutoRotate: true, labelAutoEllipsis: true, title: false, labelFormatter: (v) => shortLabel(v) }, y: { title: false, labelFormatter: (v) => int(v) } }}
        tooltip={{ items: [{ channel: 'y', name: 'Records', valueFormatter: (v) => int(v) }] }} />
    </div>
  );
}

/** Horizontal bars, one per row (long names read better on a vertical axis). */
export function BarChart({ rows, color = '#13a8a8', theme, height }) {
  const data = cleaned(rows);
  if (!data.length) return none;
  return (
    <div role="img" aria-label={data.map((r) => `${r.name}: ${int(r.n)}`).join(', ')}>
      <Bar data={data} xField="name" yField="n" height={height || Math.max(180, data.length * 32 + 40)} theme={theme} animate={false} legend={false}
        style={{ fill: color, maxWidth: 22, radiusTopRight: 4, radiusBottomRight: 4 }}
        label={{ text: 'n', position: 'right', textAlign: 'start', style: { fontSize: 11, dx: 4 } }}
        axis={{ x: { title: false, labelAutoEllipsis: true, labelFormatter: (v) => shortLabel(v) }, y: { title: false, labelFormatter: (v) => int(v) } }}
        tooltip={{ items: [{ channel: 'y', name: 'Records', valueFormatter: (v) => int(v) }] }} />
    </div>
  );
}

/** A donut with its total in the middle and a plain legend (every slice with its count) below; G2's own legend pages itself when there are many slices. */
export function DonutChart({ rows, colors, theme, height = 230, centerLabel = 'Total', noun = 'Records' }) {
  const data = cleaned(rows);
  if (!data.length) return none;
  const total = data.reduce((s, r) => s + r.n, 0);
  // one colour per slice: the palette in order, and "Everything else" always the grey one, so no two categories share a colour
  const palette = data.map((r, i) => (r.name === ELSE_NAME ? ELSE_COLOR : colors[i % colors.length]));
  return (
    <div role="img" aria-label={data.map((r) => `${r.name}: ${int(r.n)}`).join(', ')}>
      <div style={{ position: 'relative' }}>
        <Pie data={data} angleField="n" colorField="name" innerRadius={0.62} radius={0.95} height={height} theme={theme} animate={false}
          scale={{ color: { range: palette } }} label={false} legend={false}
          tooltip={{ title: (d) => d.name, items: [(d, i) => ({ name: noun, value: int(d.n), color: palette[i] })] }} />
        <div className="ov-donut-c" style={{ height }}><b>{int(total)}</b><span>{centerLabel}</span></div>
      </div>
      <div className="ov-donut-legend">{data.map((r, i) => <span key={r.name}><i style={{ background: palette[i] }} />{r.name}<b>{int(r.n)}</b></span>)}</div>
    </div>
  );
}
