import { Alert, Button, Table } from 'antd';
import { DeleteOutlined, EyeOutlined } from '@ant-design/icons';
import Confirm from './Confirm';
import { fmtDateTime, fmtDay, savedByText } from './helpers';

/**
 * "Saved weeks": the reports kept for later, newest first. View opens the Weekly Status Report tab on that week; Delete (administrators only) cannot be undone.
 * `snaps` is { list, loading, error }.
 */
export default function SavedWeeks({ snaps, isAdmin, deletingId, onView, onDelete, onRetry }) {
  const columns = [
    { title: 'Week', dataIndex: 'week_date', render: (v) => <b className="wse-week">{fmtDay(v)}</b> },
    { title: 'Saved at', dataIndex: 'saved_at', render: (v) => fmtDateTime(v) },
    { title: 'How', dataIndex: 'source', render: (v) => <span className={`ws-tag ${v === 'auto' ? 'ws-tag-auto' : 'ws-tag-manual'}`}>{v === 'auto' ? 'Automatic' : 'Manual'}</span> },
    { title: 'By', render: (_, r) => <span className={r.source === 'auto' ? 'wse-faint' : undefined}>{savedByText(r)}</span> },
    {
      title: <span className="wse-sr">Actions</span>, align: 'right', width: 1,
      render: (_, r) => (
        <span className="wse-row-btns">
          <Button size="small" icon={<EyeOutlined />} onClick={() => onView(r.id)} aria-label={`View the report of ${fmtDay(r.week_date)}`}>View</Button>
          {isAdmin && (
            <Confirm title={`Delete the saved report of ${fmtDay(r.week_date)}?`} description="This cannot be undone." okText="Delete" okButtonProps={{ danger: true }} placement="topRight" onConfirm={() => onDelete(r)}>
              <Button size="small" danger icon={<DeleteOutlined />} loading={deletingId === r.id} aria-label={`Delete the saved report of ${fmtDay(r.week_date)}`} />
            </Confirm>
          )}
        </span>
      ),
    },
  ];
  return (
    <div className="wse-weeks">
      {snaps.error && <Alert className="wse-weeks-alert" type="error" showIcon message="The saved weeks could not be loaded" description={snaps.error} action={<Button size="small" onClick={onRetry}>Retry</Button>} />}
      <Table size="small" rowKey="id" columns={columns} dataSource={snaps.list} loading={snaps.loading} scroll={{ x: 'max-content' }} pagination={{ pageSize: 10, hideOnSinglePage: true, showSizeChanger: false }}
        locale={{ emptyText: snaps.error ? 'Nothing to show' : 'No week has been saved yet. The first one is saved automatically at the next scheduled time, or use Save snapshot now.' }} />
    </div>
  );
}
