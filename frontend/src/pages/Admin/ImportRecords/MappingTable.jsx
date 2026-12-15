import { Select, Tag } from 'antd';

/**
 * File column -> field. The user may change any of them; "Do not import this column" leaves a column out. A field takes only one column
 * (the parent moves it). A list of rows, not a table: on a narrow window each row folds into a heading line and a full-width drop-down.
 */
export default function MappingTable({ columns, mapping, fields, ipKey, disabled, onChange }) {
  const options = [
    { value: '', label: 'Do not import this column' },
    ...fields.map((f) => ({ value: f.key, label: `${f.label}${f.required ? ' *' : ''}${f.type === 'password' ? ' (password)' : ''}` })),
  ];
  const matched = columns.filter((c) => mapping[c.index]).length;
  return (
    <div className="ir-map">
      <div className="ir-map-head">
        <b>Column mapping</b>
        <span className="ir-muted">{matched} of {columns.length} file column{columns.length === 1 ? '' : 's'} matched. Change a mapping with its drop-down, then Verify Data again.</span>
      </div>
      <div className="ir-map-cols" aria-hidden="true"><span>File column</span><span>First value</span><span>Maps to</span><span /></div>
      <div className={`ir-map-list ${columns.length > 8 ? 'scroll' : ''}`}>
        {columns.map((c) => (
          <div className="ir-map-row" key={c.index}>
            <div className={`ir-map-name ${c.heading ? '' : 'ir-muted'}`} title={c.label}>{c.label}</div>
            <div className="ir-map-sample">{c.secret ? <span className="ir-muted">(hidden)</span> : <span className="mono" title={c.sample}>{c.sample || <span className="ir-muted">(empty)</span>}</span>}</div>
            <div className="ir-map-sel">
              <Select size="small" className="ir-select" value={mapping[c.index] || ''} options={options} disabled={disabled} showSearch optionFilterProp="label" popupMatchSelectWidth={false}
                aria-label={`Field for the column ${c.label}`} onChange={(v) => onChange(c.index, v)} />
            </div>
            <div className="ir-map-tag">{mapping[c.index] === ipKey ? <Tag color="blue">IP match key</Tag> : mapping[c.index] ? null : <Tag>Not imported</Tag>}</div>
          </div>))}
        {!columns.length && <div className="ir-muted">No columns</div>}
      </div>
    </div>
  );
}
