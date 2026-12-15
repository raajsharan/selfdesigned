import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Button, Modal, Spin } from 'antd';
import { SwapOutlined } from '@ant-design/icons';
import api, { errMsg } from '../../../api/client';
import PreviewBody from './PreviewBody';
import ResultBody from './ResultBody';

/**
 * The confirm dialog of a transfer. It opens with a preview (POST /asset-transfer/preview, which writes nothing), moves the records on "Transfer N records"
 * (POST /asset-transfer/commit) and then shows what happened. `onMoved(result)` is called once the records have moved, `onUndo(result)` to start the way back.
 */
export default function TransferModal({ open, from, to, ids, onClose, onMoved, onUndo }) {
  const [pv, setPv] = useState(null); const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false); const [result, setResult] = useState(null);
  const seq = useRef(0); const moving = useRef(false);

  const load = useCallback(() => {
    const my = ++seq.current; setPv(null); setErr(null);
    api.post('/asset-transfer/preview', { from: from.slug, to: to.slug, ids })
      .then((r) => { if (my === seq.current) setPv(r.data); })
      .catch((e) => { if (my === seq.current) setErr(errMsg(e)); });
  }, [from, to, ids]);
  useEffect(() => { if (open) { setResult(null); setBusy(false); moving.current = false; load(); } else seq.current += 1; }, [open, load]);

  const go = async () => {
    if (moving.current) return;   // a double click moves nothing twice
    moving.current = true; setBusy(true); setErr(null);
    try { const r = await api.post('/asset-transfer/commit', { from: from.slug, to: to.slug, ids }); setResult(r.data); onMoved(r.data); }
    catch (e) { setErr(errMsg(e)); moving.current = false; } finally { setBusy(false); }
  };

  const n = pv ? pv.counts.will_move : 0;
  const footer = result
    ? [<Button key="undo" icon={<SwapOutlined />} onClick={() => onUndo(result)} disabled={!result.moved}>Switch pages to move them back</Button>, <Button key="close" type="primary" onClick={onClose}>Close</Button>]
    : [<Button key="cancel" onClick={onClose} disabled={busy}>Cancel</Button>,
      <Button key="go" type="primary" loading={busy} disabled={!pv || n === 0} onClick={go}>{busy ? 'Moving…' : `Transfer ${n.toLocaleString()} ${n === 1 ? 'record' : 'records'}`}</Button>];

  return (
    <Modal open={open} onCancel={busy ? undefined : onClose} closable={!busy} maskClosable={false} keyboard={!busy} footer={footer} width="min(900px, 96vw)" destroyOnClose centered
      styles={{ body: { maxHeight: 'calc(100vh - 210px)', overflowY: 'auto', paddingRight: 6 } }}   // the title and the buttons stay in view, the details scroll
      title={<span>Transfer {ids.length.toLocaleString()} {ids.length === 1 ? 'record' : 'records'} from <b>{from.title}</b> to <b>{to.title}</b></span>}>
      {err && <Alert type="error" showIcon style={{ marginBottom: 10 }} message={err} action={!pv && !busy && !result ? <Button size="small" onClick={load}>Try again</Button> : undefined} />}
      {result ? <ResultBody result={result} from={from} to={to} />
        : busy ? <div className="xfer-busy"><Spin /> Moving {ids.length.toLocaleString()} records. A large selection can take a little while; keep this window open.</div>
        : pv ? <PreviewBody pv={pv} />
        : !err && <div className="xfer-busy"><Spin /> Checking what the transfer would do…</div>}
    </Modal>
  );
}
