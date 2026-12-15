import { Alert, Table, Tag } from 'antd';

const TYPE = { text: 'Text', textarea: 'Long text', number: 'Number', boolean: 'Yes / no', date: 'Date', select: 'Select', password: 'Password', ip: 'IP address', mac: 'MAC address' };
const VIA = { role: 'Role', key: 'Same key', label: 'Same label' };
const typeName = (t) => TYPE[t] || t;
const plural = (n, one, many = `${one}s`) => `${Number(n).toLocaleString()} ${n === 1 ? one : many}`;

/** What a transfer would do, from POST /asset-transfer/preview: counts, field mapping, fields without a match, warnings and the records that cannot move. */
export default function PreviewBody({ pv }) {
  const { counts, mapping, no_match: noMatch, warnings, blocked, blocked_total: blockedTotal, blocked_summary: summary, target_only: targetOnly } = pv;
  const required = (targetOnly || []).filter((f) => f.required);
  return (
    <div>
      <div className="xfer-stats">
        <div className="xfer-stat good"><b>{counts.will_move.toLocaleString()}</b><span>will move</span></div>
        <div className={`xfer-stat ${counts.blocked ? 'bad' : ''}`}><b>{counts.blocked.toLocaleString()}</b><span>blocked</span></div>
        <div className="xfer-stat"><b>{counts.selected.toLocaleString()}</b><span>selected</span></div>
      </div>
      <Alert type="info" showIcon message="Records are moved, not copied" style={{ fontSize: 13 }}
        description={<>Each record keeps its id, its history and every value. Passwords move as stored (still encrypted, never shown), so nobody needs the right to view passwords for this.{counts.blocked > 0 && ' Blocked records are skipped and stay on their current page.'}</>} />

      {counts.will_move === 0 && <Alert type="warning" showIcon style={{ marginTop: 10 }} message="Nothing can be moved with this selection" description="Every selected record is blocked. See the reasons below." />}

      {blockedTotal > 0 && (
        <div className="xfer-sec">
          <h4>{plural(blockedTotal, 'record')} cannot be moved and will be skipped</h4>
          <ul className="xfer-list">
            {summary.slice(0, 6).map((s) => <li key={s.message}>{s.message} <span className="xfer-n">({plural(s.count, 'record')})</span></li>)}
          </ul>
          <div className="xfer-scroll" style={{ marginTop: 8 }}>
            <Table size="small" rowKey="id" pagination={false} dataSource={blocked} columns={[
              { title: 'Record', dataIndex: 'name', width: 200, ellipsis: true },
              { title: 'Why it cannot move', dataIndex: 'reasons', render: (r) => r.map((x, i) => <div key={i} className="xfer-why">{x}</div>) }]} />
          </div>
          {blockedTotal > blocked.length && <p style={{ marginTop: 4 }}>The first {blocked.length} are listed.</p>}
        </div>
      )}

      {warnings.length > 0 && (
        <div className="xfer-sec">
          <h4>Warnings</h4>
          <Alert type="warning" showIcon style={{ fontSize: 13 }} message={<ul className="xfer-list" style={{ paddingLeft: 16 }}>{warnings.map((w) => <li key={w.message}>{w.message} <span className="xfer-n">({plural(w.count, 'record')})</span></li>)}</ul>} />
        </div>
      )}

      <div className="xfer-sec">
        <h4>How the fields map</h4>
        <p>Fields are matched by role, then by key, then by label. Values are converted to the type of the target field.</p>
        <div className="xfer-scroll">
          <Table size="small" rowKey={(r) => r.from.key} pagination={false} dataSource={mapping} locale={{ emptyText: 'No field of the source page matches a field of the target page' }} columns={[
            { title: `On ${pv.from.title}`, dataIndex: ['from', 'label'], ellipsis: true },
            { title: '', width: 24, render: () => <span aria-hidden="true">&rarr;</span> },
            { title: `On ${pv.to.title}`, dataIndex: ['to', 'label'], ellipsis: true },
            { title: 'Matched by', dataIndex: 'via', width: 100, render: (v) => VIA[v] || v },
            { title: 'Type', width: 170, render: (_, r) => (r.converted ? <span>{typeName(r.from.type)} &rarr; {typeName(r.to.type)} <Tag style={{ marginLeft: 4 }} color="blue">converted</Tag></span> : typeName(r.to.type)) }]} />
        </div>
        {required.length > 0 && <p style={{ marginTop: 6 }}>Required on {pv.to.title} but nothing maps to it: {required.map((f) => f.label).join(', ')}. Records without a value for them are blocked.</p>}
      </div>

      {noMatch.length > 0 && (
        <div className="xfer-sec">
          <h4>No matching field on {pv.to.title}</h4>
          <p>These values are kept in the record (a password stays encrypted) but are not shown on {pv.to.title}. They come back when the record is moved back.</p>
          <div className="xfer-tags">
            {noMatch.map((f) => <Tag key={f.key} style={{ marginInlineEnd: 6 }}>{f.label} <span className="xfer-n">({typeName(f.type)}{f.records ? `, ${plural(f.records, 'record')}` : ', empty'})</span></Tag>)}
          </div>
        </div>
      )}
    </div>
  );
}
