import { Button, Popconfirm, Progress, Tag, Upload } from 'antd';
import { UploadOutlined } from '@ant-design/icons';
import dayjs from 'dayjs';

const mb = (n) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

/**
 * One setup file of an agent install, uploaded from the website: what is there now, and a button to upload a new version.
 *   file      null (nothing), { legacy_path } (a path on the server set before uploads existed), or { name, size, version, uploaded_at, uploaded_by, sha256 }
 *   onUpload  (File) => void       onRemove  () => void       pct  upload progress 0..100, or null
 */
export default function SetupFile({ title, hint, accept, file, busy, pct, onUpload, onRemove }) {
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(150px, 1fr) minmax(0, 2fr) auto', gap: 12, alignItems: 'center', padding: '8px 0', borderTop: '1px solid var(--border, #f0f0f0)' }}>
      <div><b>{title}</b>{hint && <div style={{ color: 'var(--muted)', fontSize: 12 }}>{hint}</div>}</div>
      <div style={{ minWidth: 0 }}>
        {file && file.name ? (
          <>
            <Tag color="green" style={{ marginRight: 6 }}>Uploaded</Tag><b style={{ wordBreak: 'break-all' }}>{file.name}</b>{file.version && <Tag color="blue" style={{ marginLeft: 6 }}>version {file.version}</Tag>}
            <div style={{ color: 'var(--muted)', fontSize: 12 }}>{mb(file.size)} · {dayjs(file.uploaded_at).format('YYYY-MM-DD HH:mm')}{file.uploaded_by ? ` by ${file.uploaded_by}` : ''}</div>
            <div style={{ color: 'var(--faint)', fontSize: 12 }} title={file.sha256}>SHA-256 {file.sha256.slice(0, 20)}…</div>
          </>
        ) : file && file.legacy_path ? (
          <><Tag color="gold" style={{ marginRight: 6 }}>Set earlier</Tag><span style={{ wordBreak: 'break-all' }}>{file.legacy_path}</span><div style={{ color: 'var(--muted)', fontSize: 12 }}>A path on the server. Upload the file to replace it.</div></>
        ) : <Tag>Not uploaded</Tag>}
        {pct !== null && pct !== undefined && <Progress percent={pct} size="small" style={{ marginTop: 4 }} />}
      </div>
      <span style={{ display: 'inline-flex', gap: 4, alignItems: 'center' }}>
        <Upload accept={accept} showUploadList={false} disabled={busy} beforeUpload={(f) => { onUpload(f); return false; }}>
          <Button size="small" icon={<UploadOutlined />} loading={busy}>{file ? 'Upload new version' : 'Upload'}</Button>
        </Upload>
        {file && <Popconfirm title="Remove this file?" description="Installs that need it are blocked until you upload one." okText="Remove" okButtonProps={{ danger: true }} onConfirm={onRemove}><Button size="small" danger type="link">Remove</Button></Popconfirm>}
      </span>
    </div>
  );
}
