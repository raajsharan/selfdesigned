import { Alert, Button, Table } from 'antd';
import { DownloadOutlined } from '@ant-design/icons';
import { downloadCsv } from '../../../utils/csv';
import { pager } from '../../../utils/pager';
import { SKIPPED_COLUMNS } from './helpers';

/** What the import did: counts, and the rows that were skipped with the reason (downloadable). */
export default function ResultPanel({ result, onClose }) {
  const { created, updated, skipped, failures = [], requested, passwords, discovery } = result;
  const saved = created + updated;
  const type = skipped ? (saved ? 'warning' : 'error') : 'success';
  return (
    <div className="ir-result" role="status">
      <Alert type={type} showIcon closable onClose={onClose}
        message={saved ? `Imported: ${created} created, ${updated} updated${skipped ? `, ${skipped} skipped` : ''}` : `Nothing was imported: ${skipped} of ${requested} row${requested === 1 ? '' : 's'} skipped`}
        description={<>
          {passwords ? <div>{passwords} row{passwords === 1 ? '' : 's'} brought a password; it was saved encrypted and is not shown here.</div> : null}
          {discovery ? <div>{discovery} hypervisor{discovery === 1 ? '' : 's'} registered for discovery.</div> : null}
          {!skipped ? <div>Run Verify Data again to see what is left in the file.</div> : <div>Skipped rows were not written. Rows that were saved stay saved. Run Verify Data again to see the current state.</div>}
        </>} />
      {failures.length > 0 && (
        <div className="ir-skipped">
          <div className="ir-preview-bar">
            <b>Skipped rows ({failures.length})</b><span className="ir-grow" />
            <Button size="small" icon={<DownloadOutlined />} onClick={() => downloadCsv(`import-skipped-rows-${new Date().toISOString().slice(0, 10)}.csv`, SKIPPED_COLUMNS, failures)}>Download skipped rows (CSV)</Button>
          </div>
          <Table size="small" rowKey="row" dataSource={failures} pagination={pager(10, failures.length)} scroll={{ x: 'max-content' }}
            columns={[{ title: 'Row', dataIndex: 'row', width: 64 }, { title: 'IP address', dataIndex: 'ip', width: 150, render: (v) => (v ? <span className="mono">{v}</span> : '-') },
              { title: 'Name', dataIndex: 'name', width: 180, ellipsis: true, render: (v) => v || '-' }, { title: 'Reason', dataIndex: 'reason' }]} />
        </div>)}
    </div>
  );
}
