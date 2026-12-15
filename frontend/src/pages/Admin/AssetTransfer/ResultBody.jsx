import { Alert, Table } from 'antd';
import { CheckCircleFilled, ExclamationCircleFilled } from '@ant-design/icons';

const plural = (n, one, many = `${one}s`) => `${Number(n).toLocaleString()} ${n === 1 ? one : many}`;

/** The answer of POST /asset-transfer/commit: how many moved, which were skipped and why, and how to undo it. */
export default function ResultBody({ result, from, to }) {
  const { moved, skipped, discovery, aborted } = result;
  const partial = skipped.length > 0;
  return (
    <div>
      <div className="xfer-result">
        {moved > 0 && !partial ? <CheckCircleFilled style={{ color: '#52c41a' }} /> : <ExclamationCircleFilled style={{ color: moved > 0 ? '#faad14' : '#ff4d4f' }} />}
        <h3>{moved > 0 ? `Moved ${plural(moved, 'record')} to ${to.title}` : 'Nothing was moved'}</h3>
        <p>{partial ? `${plural(skipped.length, 'record')} skipped and left on ${from.title}` : 'Every selected record was moved'}</p>
      </div>
      {aborted && <Alert type="error" showIcon style={{ marginTop: 10 }} message="The transfer was stopped after repeated database errors. The records that were not reached are listed below." />}
      {partial && (
        <div className="xfer-sec">
          <h4>Skipped</h4>
          <div className="xfer-scroll">
            <Table size="small" rowKey="id" pagination={false} dataSource={skipped.slice(0, 200)} columns={[{ title: 'Record', dataIndex: 'name', width: 200, ellipsis: true }, { title: 'Why', dataIndex: 'reason' }]} />
          </div>
          {skipped.length > 200 && <p style={{ marginTop: 4 }}>The first 200 are listed.</p>}
        </div>
      )}
      {discovery && discovery.notes.length > 0 && (
        <div className="xfer-sec">
          <h4>Migration &amp; Discovery</h4>
          <Alert type={discovery.switched_off ? 'warning' : 'info'} showIcon style={{ fontSize: 13 }} message={<ul className="xfer-list" style={{ paddingLeft: 16 }}>{discovery.notes.map((n, i) => <li key={i}>{n}</li>)}</ul>} />
        </div>
      )}
      {moved > 0 && (
        <Alert style={{ marginTop: 14, fontSize: 13 }} type="info" showIcon message="Moved by mistake?"
          description={<>Switch From and To and transfer the same records back. They return with all their values and passwords, and their history shows both moves.</>} />
      )}
    </div>
  );
}
