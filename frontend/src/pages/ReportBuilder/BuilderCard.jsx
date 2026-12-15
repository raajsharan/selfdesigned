import { useMemo, useRef } from 'react';
import { Alert, Button, Select } from 'antd';
import Icon, { BarChartOutlined, BuildOutlined, DatabaseOutlined, LineChartOutlined, PieChartOutlined, TableOutlined } from '@ant-design/icons';
import { MAX_SOURCES, VIZ } from './helpers';

/** A doughnut (a ring cut in three slices): antd has no icon for it. */
const DonutSvg = () => (
  <svg viewBox="0 0 24 24" width="1em" height="1em" fill="none" stroke="currentColor" strokeWidth="4.2" aria-hidden="true" focusable="false">
    <circle cx="12" cy="12" r="7.6" strokeDasharray="14.6 1.8" transform="rotate(-90 12 12)" />
  </svg>
);
const DonutIcon = (props) => <Icon component={DonutSvg} {...props} />;
const VIZ_ICON = { table: TableOutlined, bar: BarChartOutlined, pie: PieChartOutlined, doughnut: DonutIcon, line: LineChartOutlined, pivot: BuildOutlined };

/** The data sources, grouped the way the server groups them (the first group seen comes first). */
const groupOptions = (available) => {
  const groups = new Map();
  for (const s of available) {
    const g = s.group || 'Other';
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push({ value: s.key, label: s.label, description: s.description });
  }
  return [...groups].map(([label, options]) => ({ label, options }));
};

/**
 * The builder card: DATA SOURCE (a multi-select with a tag per source) on the left and VISUALIZATION TYPE (a row of buttons that wraps) on the right.
 * `available` comes from the server, so a new page shows up here without any change to this file.
 */
export default function BuilderCard({ available, loading, error, onRetry, sources, onSources, viz, onViz }) {
  const options = useMemo(() => groupOptions(available), [available]);
  const btns = useRef({});
  const move = (e, i) => {   // arrow keys move along the buttons and select, like a radio group
    const d = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (!d) return;
    e.preventDefault();
    const n = (i + d + VIZ.length) % VIZ.length;
    onViz(VIZ[n].key);
    const el = btns.current[VIZ[n].key]; if (el) el.focus();
  };
  return (
    <section className="rb-card rb-builder" aria-label="Report setup">
      <div className="rb-col">
        <label className="rb-lbl" htmlFor="rb-source"><DatabaseOutlined /> Data source</label>
        <Select id="rb-source" mode="multiple" style={{ width: '100%' }} placeholder="Select one or more data sources" value={sources} onChange={onSources}
          options={options} showSearch optionFilterProp="label" maxTagCount="responsive" allowClear loading={loading} maxCount={MAX_SOURCES}
          notFoundContent={loading ? 'Loading...' : 'No data source matches'}
          optionRender={(o) => <div className="rb-opt"><div>{o.label}</div>{o.data.description ? <div className="rb-opt-d">{o.data.description}</div> : null}</div>} />
        {error ? <Alert className="rb-gap" type="error" showIcon message="The data sources could not be loaded" description={error} action={<Button size="small" onClick={onRetry}>Try again</Button>} /> : null}
        {!error && !loading && available.length === 0 ? <div className="rb-hint">No data source is available to your account. Ask an administrator for access to an inventory or discovery page.</div> : null}
        {sources.length > 1 ? <div className="rb-hint">Rows of the {sources.length} sources are combined. Fields with the same name line up; the others are blank for the sources that do not have them.</div> : null}
      </div>
      <div className="rb-col">
        <div className="rb-lbl" id="rb-viz-lbl">Visualization type</div>
        <div className="rb-vizrow" role="radiogroup" aria-labelledby="rb-viz-lbl">
          {VIZ.map((v, i) => {
            const I = VIZ_ICON[v.key]; const on = viz === v.key;
            return (
              <Button key={v.key} ref={(el) => { btns.current[v.key] = el; }} type={on ? 'primary' : 'default'} role="radio" aria-checked={on} icon={<I />}
                onClick={() => onViz(v.key)} onKeyDown={(e) => move(e, i)}>{v.label}</Button>
            );
          })}
        </div>
      </div>
    </section>
  );
}
