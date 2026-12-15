import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, App, Button, Checkbox, Skeleton, Upload, theme } from 'antd';
import { CheckCircleOutlined, DeleteOutlined, DownloadOutlined, EyeOutlined, FileExcelOutlined, InboxOutlined, ReloadOutlined, ThunderboltOutlined, UploadOutlined } from '@ant-design/icons';
import api, { download, errMsg } from '../../api/client';
import { useAuth } from '../../context/AuthContext';
import MappingTable from './ImportRecords/MappingTable';
import PreviewTable from './ImportRecords/PreviewTable';
import ResultPanel from './ImportRecords/ResultPanel';
import { checkFile, importable, sizeText } from './ImportRecords/helpers';
import './ImportRecords/importRecords.css';

const LAST_KEY = 'inv_import_target';
const readLast = () => { try { return localStorage.getItem(LAST_KEY) || ''; } catch { return ''; } };
const saveLast = (v) => { try { localStorage.setItem(LAST_KEY, v); } catch { /* storage unavailable */ } };

/**
 * Administration > Import Records: add the MISSING items of an existing records page from an Excel / CSV file. Rows are matched by IP address: a new IP is added,
 * an IP that already exists only gets its empty fields filled. The lists to import into are read from the server (a page designed later is there by itself).
 */
export default function ImportRecords() {
  const { message, modal } = App.useApp();
  const { token } = theme.useToken();
  const { canWrite, has } = useAuth();
  const [targets, setTargets] = useState(null); const [targetsErr, setTargetsErr] = useState(null);
  const [slug, setSlug] = useState(readLast);
  const [file, setFile] = useState(null); const [compare, setCompare] = useState(true);
  const [mapping, setMapping] = useState(null);                  // null = the automatic mapping; otherwise { column index: field key or '' }
  const [plan, setPlan] = useState(null);                        // the answer of the last Verify (plan.stale = something changed since)
  const [selected, setSelected] = useState(() => new Set()); const [filter, setFilter] = useState('all');
  const [busy, setBusy] = useState(null);                        // 'verify' | 'commit'
  const [error, setError] = useState(null); const [result, setResult] = useState(null);
  const seq = useRef(0);                                         // an answer that arrives after the inputs changed is dropped

  const loadTargets = useCallback(() => {
    setTargetsErr(null);
    return api.get('/record-import/targets').then((r) => {
      setTargets(r.data);
      setSlug((cur) => (r.data.some((t) => t.slug === cur) ? cur : (r.data.find((t) => t.hasIp) || r.data[0])?.slug || ''));
    }).catch((e) => { setTargetsErr(errMsg(e)); setTargets([]); });
  }, []);
  useEffect(() => { loadTargets(); }, [loadTargets]);

  const target = useMemo(() => (targets || []).find((t) => t.slug === slug) || null, [targets, slug]);
  const labelOf = useCallback((key) => target?.fields.find((f) => f.key === key)?.label || key, [target]);
  const title = target ? target.title : 'Records';

  const clearPlan = () => { seq.current += 1; setPlan(null); setSelected(new Set()); setFilter('all'); setResult(null); setError(null); };
  const markStale = () => { seq.current += 1; setPlan((p) => (p ? { ...p, stale: true } : p)); setResult(null); };

  const chooseTarget = (s) => { if (busy) return; saveLast(s); if (s === slug) return; setSlug(s); setMapping(null); clearPlan(); };
  const chooseFile = (f) => {
    if (busy) return false;
    const problem = checkFile(f);
    if (problem) { setError(problem); message.error(problem); return false; }
    setFile(f); setMapping(null); clearPlan();
    return false;                                                // antd: never upload by itself
  };
  const removeFile = () => { if (busy) return; setFile(null); setMapping(null); clearPlan(); };
  const changeCompare = (v) => { setCompare(v); markStale(); };
  const changeMap = (index, value) => {
    setMapping((m) => { const next = { ...(m || {}) }; if (value) for (const k of Object.keys(next)) if (next[k] === value) next[k] = ''; next[index] = value; return next; });   // a field takes one column
    markStale();
  };

  const form = (extra) => { const fd = new FormData(); fd.append('file', file); if (mapping) fd.append('mapping', JSON.stringify(mapping)); for (const [k, v] of Object.entries(extra || {})) fd.append(k, v); return fd; };

  const verify = async () => {
    if (busy || !file || !target) return;
    const my = ++seq.current; setBusy('verify'); setError(null); setResult(null);
    try {
      const r = (await api.post('/record-import/verify', form(), { params: { slug, compare: compare ? 1 : 0 } })).data;
      if (my !== seq.current) return;
      setPlan(r); setMapping(Object.fromEntries(r.columns.map((c) => [c.index, c.field || ''])));
      setSelected(new Set(r.rows.filter(importable).map((x) => x.row))); setFilter('all');
      if (r.needsKey) message.warning(r.message);
    } catch (e) { if (my === seq.current) { setError(errMsg(e)); setPlan(null); } } finally { setBusy(null); }
  };

  const commit = async (rows) => {
    if (busy || !rows.length) return;
    setBusy('commit'); setError(null);
    try {
      const r = (await api.post('/record-import/commit', form({ rows: JSON.stringify(rows) }), { params: { slug } })).data;
      seq.current += 1; setResult(r); setPlan(null); setSelected(new Set()); setFilter('all');
      if (r.created + r.updated) message.success(`Imported: ${r.created} created, ${r.updated} updated${r.skipped ? `, ${r.skipped} skipped` : ''}`);
      else message.warning('Nothing was imported');
    } catch (e) { setError(errMsg(e)); } finally { setBusy(null); }
  };
  const importAll = () => {
    const rows = plan.rows.filter(importable); const n = rows.filter((r) => r.state === 'new').length; const u = rows.length - n;
    modal.confirm({
      title: `Import to ${title}`, okText: 'Import', cancelText: 'Cancel',
      content: <div>This adds <b>{n}</b> new record{n === 1 ? '' : 's'} and fills the empty fields of <b>{u}</b> existing record{u === 1 ? '' : 's'} in <b>{title}</b>. Values that are already there are never replaced. Every row is checked again while it is saved.</div>,
      onOk: () => commit(rows.map((r) => r.row)),
    });
  };

  const template = () => download(`/p/${slug}/records/template`, `${slug}-template.xlsx`).catch((e) => message.error(errMsg(e)));

  const ready = !!plan && !plan.stale && !plan.needsKey;
  const nImportable = ready ? plan.rows.filter(importable).length : 0;
  const canVerify = !!file && !!target?.hasIp && canWrite && !busy;
  const dis = !canWrite || !!busy;
  const vars = { '--ir-accent': token.colorPrimary };

  return (
    <div className="page ir-page" style={vars}>
      <div className="ir-card">
        <div className="ir-head"><FileExcelOutlined className="ir-head-ico" /><h1>{target ? `Import ${title} from Excel` : 'Import Records from Excel'}</h1></div>
        <div className="ir-body">
          <p className="ir-sub">Upload Excel/CSV with random columns, auto-map against template fields, and import into the selected list.</p>

          {!canWrite && <Alert type="warning" showIcon className="ir-gap" message="Your role is read-only" description="You can look at this page, but verifying and importing need write permission." />}
          {targetsErr && <Alert type="error" showIcon className="ir-gap" message="The lists could not be loaded" description={targetsErr} action={<Button size="small" onClick={loadTargets}>Try again</Button>} />}

          <div className="ir-controls">
            <div className="ir-ctl">
              <div className="ir-lbl" id="ir-target-lbl">Target List</div>
              {targets === null ? <Skeleton.Button active size="small" style={{ width: 140 }} /> : targets.length === 0 && !targetsErr
                ? <span className="ir-muted">No list is available to you. Ask an administrator for access to a records page.</span>
                : <div className="ir-chips" role="radiogroup" aria-labelledby="ir-target-lbl">
                  {targets.map((t) => (
                    <button key={t.slug} type="button" role="radio" aria-checked={t.slug === slug} className={`ir-chip ${t.slug === slug ? 'on' : ''}`} onClick={() => chooseTarget(t.slug)} disabled={!!busy}
                      title={t.hasIp ? t.title : `${t.title}: has no IP address field, so records cannot be matched by IP`}>
                      {t.title}{!t.hasIp && <span className="ir-chip-warn" aria-hidden="true"> !</span>}
                    </button>))}
                  <Button type="text" size="small" icon={<ReloadOutlined />} aria-label="Reload the lists" title="Reload the lists" onClick={loadTargets} disabled={!!busy} />
                </div>}
            </div>
            <div className="ir-ctl">
              <div className="ir-lbl">Import File</div>
              <Upload accept=".xlsx,.xls,.csv" showUploadList={false} multiple={false} beforeUpload={chooseFile} disabled={!!busy || !canWrite}>
                <Button icon={<UploadOutlined />} disabled={!!busy || !canWrite}>Select .xlsx / .csv</Button>
              </Upload>
            </div>
          </div>

          <Alert type="info" showIcon className="ir-info"
            message="Import compares incoming headers with template fields using flexible matching (spacing, casing, punctuation and common aliases such as IP, Host Name, OS or Dept). Rows are matched by IP address: new IPs are added, and an IP that already exists only gets its empty fields filled." />

          {target && !target.hasIp && <Alert type="error" showIcon className="ir-gap" message={`"${target.title}" has no IP address field`} description="Records are matched by IP address, so this list cannot be imported into. Add an IP address field to the page in the Page Designer first." />}

          <div className="ir-check">
            <Checkbox checked={compare} onChange={(e) => changeCompare(e.target.checked)} disabled={!!busy}>Verify if mapped fields differ from existing data (by IP)</Checkbox>
            <span className="ir-muted">&mdash; when an IP already exists, only empty fields will be filled from the file</span>
          </div>

          <div className="ir-actions">
            <Button icon={<DownloadOutlined />} onClick={template} disabled={!target}>Download Template</Button>
            <Button icon={<EyeOutlined />} onClick={verify} loading={busy === 'verify'} disabled={!canVerify}>Verify Data</Button>
            <Button icon={<CheckCircleOutlined />} loading={busy === 'commit'} disabled={dis || !ready || !selected.size} onClick={() => commit([...selected].sort((a, b) => a - b))}>Import Selected ({ready ? selected.size : 0})</Button>
            <Button type="primary" icon={<ThunderboltOutlined />} disabled={dis || !ready || !nImportable} onClick={importAll}>Import to {title}</Button>
          </div>

          <Upload.Dragger accept=".xlsx,.xls,.csv" showUploadList={false} multiple={false} beforeUpload={chooseFile} disabled={!!busy || !canWrite} className="ir-drop">
            <p className="ant-upload-drag-icon"><InboxOutlined /></p>
            {file ? (<>
              <p className="ant-upload-text ir-file"><FileExcelOutlined /> <b>{file.name}</b> <span className="ir-muted">({sizeText(file.size)})</span></p>
              <p className="ant-upload-hint">Click or drag a different file here to replace it. Validation runs when you click Verify Data.</p>
            </>) : (<>
              <p className="ant-upload-text">Click or drag .xlsx / .csv to attach</p>
              <p className="ant-upload-hint">Max 10 MB and 5000 rows. Validation runs in the next step. An old .xls file: open it in Excel and Save As .xlsx first.</p>
            </>)}
          </Upload.Dragger>
          {file && <div className="ir-fileline"><Button type="link" size="small" icon={<DeleteOutlined />} onClick={removeFile} disabled={!!busy}>Remove the file</Button></div>}

          {error && <Alert type="error" showIcon closable className="ir-gap" message={error} onClose={() => setError(null)} />}
          {result && <ResultPanel result={result} onClose={() => setResult(null)} />}

          {plan && (
            <div className="ir-after">
              <div className="ir-fileinfo ir-muted">
                {plan.file.name}: {plan.file.rows} data row{plan.file.rows === 1 ? '' : 's'}{plan.file.headerRow > 1 ? `, headings read from row ${plan.file.headerRow}` : ''}{plan.file.delimiter ? `, separator "${plan.file.delimiter === '\t' ? 'tab' : plan.file.delimiter}"` : ''}.
                {plan.summary.blank > 0 && ` ${plan.summary.blank} row${plan.summary.blank === 1 ? ' had' : 's had'} nothing in the mapped columns and ${plan.summary.blank === 1 ? 'was' : 'were'} ignored.`}
              </div>
              {plan.warnings.map((w) => <Alert key={w} type="warning" showIcon className="ir-gap" message={w} />)}
              {plan.needsKey && <Alert type="error" showIcon className="ir-gap" message={plan.message} />}
              {plan.stale && <Alert type="warning" showIcon className="ir-gap" message="The file, the mapping or the options changed since the last check. Click Verify Data again before importing." />}
              <MappingTable columns={plan.columns} mapping={mapping || {}} fields={target?.fields || []} ipKey={plan.ipField.key} disabled={!!busy || !canWrite} onChange={changeMap} />
              {!plan.needsKey && (
                <div className={plan.stale ? 'ir-stale' : ''}>
                  <PreviewTable rows={plan.rows} summary={plan.summary} filter={filter} onFilter={setFilter} selected={selected} onSelect={setSelected} labelOf={labelOf}
                    canTransfer={has('admin-asset-transfer')} disabled={!!busy || plan.stale} />
                </div>)}
            </div>)}
        </div>
      </div>
    </div>
  );
}
