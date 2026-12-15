import { Button, InputNumber, Segmented, Select, Switch } from 'antd';
import { AGGS, BUCKETS, MAX_COLUMNS, SORTS, additiveAgg, aggFieldOk, effectiveColumns, fixMetric, isDate, pivotHasDate, topFor } from './helpers';
import FilterBuilder from './FilterBuilder';
import { FIELD_SELECT, fieldOpts } from './fieldUi';

/** A label above a control, with an optional help line under it. */
function Field({ label, htmlFor, hint, wide, children }) {
  return (
    <div className={`rb-f${wide ? ' wide' : ''}`}>
      <label className="rb-fl" htmlFor={htmlFor}>{label}</label>
      {children}
      {hint ? <div className="rb-hint">{hint}</div> : null}
    </div>
  );
}

/** "Count of rows", or Count distinct / Sum / Average / Min / Max of a field (only the fields that suit the choice are listed). */
function Measure({ metric, cat, viz, onChange, id }) {
  const fields = cat.fields.filter((f) => aggFieldOk(metric.agg, f, viz));
  const agg = AGGS.map((a) => ({ ...a, disabled: a.value !== 'count' && !cat.fields.some((f) => aggFieldOk(a.value, f, viz)) }));
  return (
    <Field label="Measure" htmlFor={id}>
      <div className="rb-measure">
        <Select id={id} value={metric.agg} options={agg} style={{ minWidth: 150, flex: '1 1 150px' }} onChange={(a) => onChange(fixMetric({ agg: a, field: metric.field }, cat, viz))} />
        {metric.agg !== 'count' ? (
          <Select {...FIELD_SELECT} style={{ minWidth: 150, flex: '2 1 160px' }} aria-label="Field to measure" placeholder="Field" value={metric.field} options={fieldOpts(fields)} onChange={(k) => onChange({ agg: metric.agg, field: k })} />
        ) : null}
      </div>
    </Field>
  );
}

/** The date bucket (Day ... Year) of a group-by / X axis field, or of the date rows / columns of a pivot table. */
const BucketSelect = ({ value, onChange, id, hint }) => (
  <Field label="By" htmlFor={id} hint={hint}><Select id={id} value={value || 'month'} options={BUCKETS} onChange={onChange} style={{ width: '100%' }} /></Field>
);

/**
 * "Rows to include", the settings of the chosen visualisation, and the filters. Everything lists only fields the selected sources really have.
 * `change(fn)` replaces the options with fn(options) and sends the table back to its first page.
 */
export default function OptionsPanel({ cfg, cat, change, onScope }) {
  const { viz } = cfg; const multi = cfg.sources.length > 1;
  const setTable = (patch) => change((c) => ({ ...c, table: { ...c.table, ...patch } }));
  const setChart = (patch) => change((c) => ({ ...c, chart: { ...c.chart, ...patch } }));
  const setPivot = (patch) => change((c) => ({ ...c, pivot: { ...c.pivot, ...patch } }));
  const setMetric = (metric) => change((c) => ({ ...c, metric }));
  const ch = cfg.chart; const gf = cat.map[ch.groupBy]; const dated = !!gf && isDate(gf.type);
  const dims = cat.fields.filter((f) => f.groupable);
  const additive = additiveAgg(cfg.metric.agg);
  const lineViz = viz === 'line';

  const scope = cat.hasScope ? (
    <Field label="Rows to include" hint="Current = not decommissioned, and discovered in the last run.">
      <Segmented value={cfg.scope} onChange={onScope} options={[{ label: 'Current', value: 'current' }, { label: 'Former', value: 'former' }, { label: 'All', value: 'all' }]} />
    </Field>
  ) : null;

  let body = null;
  if (viz === 'table') {
    const cols = effectiveColumns(cfg.table, cat, multi);
    body = (
      <Field wide label={<span className="rb-fl-row">Columns <Button type="link" size="small" className="rb-link" disabled={!cfg.table.columns} onClick={() => setTable({ columns: null, sort: null })}>Reset to default</Button></span>} htmlFor="rb-cols"
        hint={`Columns appear in the order you pick them. Up to ${MAX_COLUMNS}. Click a column heading in the result to sort.`}>
        <Select {...FIELD_SELECT} id="rb-cols" mode="multiple" maxTagCount="responsive" maxCount={MAX_COLUMNS} value={cols} options={fieldOpts(cat.fields)} placeholder="Pick the columns to show"
          onChange={(v) => setTable({ columns: v.length ? v : null, sort: cfg.table.sort && v.includes(cfg.table.sort.field) ? cfg.table.sort : null })} />
      </Field>
    );
  } else if (viz === 'pivot') {
    const pv = cfg.pivot;
    body = (
      <>
        <Field label="Rows" htmlFor="rb-prows" hint="One or two fields.">
          <Select {...FIELD_SELECT} id="rb-prows" mode="multiple" maxCount={2} value={pv.rows} options={fieldOpts(dims)} placeholder="Field for the rows"
            onChange={(v) => setPivot({ rows: v, columns: v.includes(pv.columns) ? null : pv.columns })} />
        </Field>
        <Field label="Columns" htmlFor="rb-pcols" hint="Optional. Up to 30 columns are shown.">
          <Select {...FIELD_SELECT} id="rb-pcols" allowClear value={pv.columns || undefined} options={fieldOpts(dims.filter((f) => !pv.rows.includes(f.key)))} placeholder="No column field" onChange={(v) => setPivot({ columns: v || null })} />
        </Field>
        {pivotHasDate(pv, cat) ? <BucketSelect id="rb-pbucket" value={pv.bucket} onChange={(v) => setPivot({ bucket: v })} hint="How the dates of the rows and columns are grouped." /> : null}
        <Measure id="rb-pagg" metric={cfg.metric} cat={cat} viz="pivot" onChange={setMetric} />
      </>
    );
  } else {
    const setGroup = (k) => setChart({ groupBy: k, series: ch.series === k ? null : ch.series });
    body = (
      <>
        <Field label={lineViz ? 'X axis' : 'Group by'} htmlFor="rb-group">
          <Select {...FIELD_SELECT} id="rb-group" value={ch.groupBy || undefined} options={fieldOpts(dims)} placeholder="Choose a field" onChange={setGroup} />
        </Field>
        {dated ? <BucketSelect id="rb-bucket" value={ch.bucket} onChange={(v) => setChart({ bucket: v })} /> : null}
        {viz === 'bar' || lineViz ? (
          <Field label="Split by" htmlFor="rb-series" hint="Optional second field.">
            <Select {...FIELD_SELECT} id="rb-series" allowClear value={ch.series || undefined} options={fieldOpts(dims.filter((f) => f.key !== ch.groupBy && !isDate(f.type)))} placeholder="No split" onChange={(v) => setChart({ series: v || null })} />
          </Field>
        ) : null}
        <Measure id="rb-agg" metric={cfg.metric} cat={cat} viz="bar" onChange={setMetric} />
        {!dated ? (
          <>
            <Field label="Top" htmlFor="rb-top" hint={additive ? 'The rest is added up as "Everything else".' : 'The rest is left out.'}>
              <InputNumber id="rb-top" min={1} max={500} precision={0} value={topFor(viz, ch)} onChange={(n) => setChart({ top: n || null })} style={{ width: '100%' }} />
            </Field>
            <Field label="Order" htmlFor="rb-order"><Select id="rb-order" value={ch.sort} options={SORTS} onChange={(v) => setChart({ sort: v })} style={{ width: '100%' }} /></Field>
          </>
        ) : null}
        {viz === 'bar' ? (
          <>
            <Field label="Bars" hint={ch.series && !additive ? 'Stacking needs Count of rows or a Sum.' : undefined}>
              <div className="rb-inline">
                <Switch id="rb-stack" size="small" checked={ch.stacked && additive} disabled={!ch.series || !additive} onChange={(v) => setChart({ stacked: v })} />
                <label htmlFor="rb-stack" className="rb-sw-l">Stacked</label>
              </div>
            </Field>
            <Field label="Direction">
              <Segmented value={ch.horizontal} onChange={(v) => setChart({ horizontal: v })} options={[{ label: 'Auto', value: 'auto' }, { label: 'Horizontal', value: 'on' }, { label: 'Vertical', value: 'off' }]} />
            </Field>
          </>
        ) : null}
      </>
    );
  }

  return (
    <section className="rb-card rb-options" aria-label="Report options">
      <div className="rb-grid">{scope}{body}</div>
      <FilterBuilder cfg={cfg} cat={cat} change={change} />
    </section>
  );
}
