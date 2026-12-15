import { Button, Checkbox, Input, Popconfirm, Segmented, Select, Tooltip } from 'antd';
import { DeleteOutlined, DownloadOutlined, EyeOutlined, ReloadOutlined, SaveOutlined, SwapOutlined } from '@ant-design/icons';
import FilterRow from './FilterRow';
import { BUCKETS, MODES, isDate } from './helpers';
import './pivot-panel.css';

const FIELD_SELECT = {
  showSearch: true, optionFilterProp: 'label',
  optionRender: (o) => <span className="wp-fopt">{o.label}<span className="wp-fopt-t">{o.data.type}{o.data.partial ? ', not in every inventory' : ''}</span></span>,
};
const fieldOpts = (fields) => fields.map((f) => ({ value: f.key, label: f.label, type: f.type, partial: f.partial }));

/**
 * The "Pivot" card: Rows, Columns, count or % of all, include decommissioned, Reset; the inventories and the filters; the saved tables; the percentage. It holds no state of its own:
 * `cfg` and the saving state belong to the tab, which passes the changes back through the callbacks.
 */
export default function PivotPanel(p) {
  const { cfg, set, fields, fieldMap, inventories, invLoading, onInventoriesOpen, tables, tablesLoading, canWrite, name, onName, showOnReport, onShowOnReport,
    currentId, onLoad, onUnlink, onSave, saving, onDelete, onReset, onExport, exporting, canExport, result, disabled } = p;
  const dated = [cfg.rows, cfg.columns].some((k) => k && fieldMap.get(k) && isDate(fieldMap.get(k).type));
  const label = (k) => (fieldMap.get(k) ? fieldMap.get(k).label : k);
  const filtered = new Set(cfg.filters.map((f) => f.field));
  const colOptions = (() => {
    const seen = new Set(); const out = [];
    for (const c of result && result.columns ? result.columns : []) { seen.add(c.key); out.push({ value: c.key, label: c.label }); }
    for (const k of [...cfg.percentage.numerators, ...cfg.percentage.denominators]) if (!seen.has(k)) { seen.add(k); out.push({ value: k, label: k }); }   // picked, but not in the table now
    return out;
  })();
  const canSave = canWrite && !!name.trim() && !!cfg.rows;
  const invNames = inventories.map((i) => i.label).join(', ');
  const swap = () => set((c) => ({ ...c, rows: c.columns, columns: c.rows, percentage: { numerators: [], denominators: [] } }));

  return (
    <section className="card wp-panel" aria-label="Pivot settings">
      <div className="wp-head">
        <h2 className="wp-title">Pivot</h2>
        <div className="wp-head-btns">
          <Button icon={<DownloadOutlined />} disabled={!canExport || disabled} loading={exporting === 'csv'} onClick={() => onExport('csv')}>CSV</Button>
          <Button icon={<DownloadOutlined />} disabled={!canExport || disabled} loading={exporting === 'xlsx'} onClick={() => onExport('xlsx')}>Excel</Button>
        </div>
      </div>

      <div className="wp-body">
        <div className="wp-row">
          <label htmlFor="wp-rows" className="wp-lbl">Rows</label>
          <Select {...FIELD_SELECT} id="wp-rows" className="wp-sel" placeholder="Choose a field" disabled={disabled} value={cfg.rows || undefined} options={fieldOpts(fields.filter((f) => f.key !== cfg.columns))}
            onChange={(v) => set((c) => ({ ...c, rows: v }))} />
          <Tooltip title="Swap Rows and Columns">
            <Button icon={<SwapOutlined />} aria-label="Swap Rows and Columns" disabled={disabled || !cfg.rows || !cfg.columns} onClick={swap} />
          </Tooltip>
          <label htmlFor="wp-cols" className="wp-lbl">Columns</label>
          <Select {...FIELD_SELECT} id="wp-cols" className="wp-sel" allowClear placeholder="No columns" disabled={disabled} value={cfg.columns || undefined} options={fieldOpts(fields.filter((f) => f.key !== cfg.rows))}
            onChange={(v) => set((c) => ({ ...c, columns: v || null, percentage: { numerators: [], denominators: [] } }))} />
          {dated ? (
            <>
              <label htmlFor="wp-bucket" className="wp-lbl">Group by</label>
              <Select id="wp-bucket" className="wp-sel-s" value={cfg.bucket} options={BUCKETS} onChange={(v) => set((c) => ({ ...c, bucket: v, percentage: { numerators: [], denominators: [] } }))} />
            </>
          ) : null}
          <Segmented aria-label="Show counts or percentages" value={cfg.mode} options={MODES} onChange={(v) => set((c) => ({ ...c, mode: v }))} />
          <Checkbox checked={cfg.includeDecommissioned} disabled={disabled} onChange={(e) => set((c) => ({ ...c, includeDecommissioned: e.target.checked }))}>Include decommissioned</Checkbox>
          <Button icon={<ReloadOutlined />} onClick={onReset}>Reset</Button>
        </div>

        <div className="wp-row">
          <label htmlFor="wp-inv" className="wp-lbl">Inventory</label>
          <Select id="wp-inv" className="wp-sel-inv" mode="multiple" allowClear showSearch optionFilterProp="label" maxTagCount="responsive" loading={invLoading}
            placeholder={invNames ? `All inventories (${invNames})` : 'All inventories'} value={cfg.inventories} options={inventories.map((i) => ({ value: i.key, label: i.label }))}
            onOpenChange={(o) => { if (o) onInventoriesOpen(); }} onChange={(v) => set((c) => ({ ...c, inventories: v }))} />
          <Select {...FIELD_SELECT} className="wp-sel" placeholder="+ Add filter" aria-label="Add a filter" disabled={disabled || cfg.filters.length >= 12} value={null}
            options={fieldOpts(fields.filter((f) => f.filterable && !filtered.has(f.key)))} onChange={(v) => v && set((c) => ({ ...c, filters: [...c.filters, { field: v, values: [] }] }))} />
        </div>

        {cfg.filters.length ? (
          <div className="wp-filters">
            {cfg.filters.map((f) => (
              <FilterRow key={f.field} filter={f} label={label(f.field)} inventories={cfg.inventories} includeDecommissioned={cfg.includeDecommissioned} disabled={disabled}
                onChange={(values) => set((c) => ({ ...c, filters: c.filters.map((x) => (x.field === f.field ? { ...x, values } : x)) }))}
                onRemove={() => set((c) => ({ ...c, filters: c.filters.filter((x) => x.field !== f.field) }))} />
            ))}
          </div>
        ) : null}

        <div className="wp-row">
          <Select className="wp-sel-wide" allowClear showSearch optionFilterProp="label" placeholder="Saved tables (shared)" aria-label="Saved tables (shared)" loading={tablesLoading}
            value={currentId || undefined} options={tables.map((t) => ({ value: t.id, label: t.name }))} onChange={(id) => (id ? onLoad(id) : onUnlink())}
            notFoundContent={<span className="wp-muted">No saved tables yet</span>} />
          <Input className="wp-name" placeholder="Table name" aria-label="Table name" maxLength={80} value={name} onChange={(e) => onName(e.target.value)} onPressEnter={() => canSave && !saving && onSave()} />
          <Checkbox checked={showOnReport} onChange={(e) => onShowOnReport(e.target.checked)}>Show on Report page</Checkbox>
          <Tooltip title={!canWrite ? 'You have read-only access: you can build and export tables, but not save them.' : !cfg.rows ? 'Choose a field for Rows first.' : !name.trim() ? 'Give the table a name first.' : ''}>
            <span><Button icon={<SaveOutlined />} disabled={!canSave} loading={saving} onClick={onSave}>Save this table</Button></span>
          </Tooltip>
        </div>

        <div className="wp-row wp-chips" aria-label="Shared tables">
          <span className="wp-lbl wp-lbl-quiet">Shared tables:</span>
          {tables.length ? tables.map((t) => (
            <span key={t.id} className={`wp-chip${t.id === currentId ? ' active' : ''}${t.unavailable ? ' off' : ''}`}>
              <button type="button" className="wp-chip-name" onClick={() => onLoad(t.id)} title={t.unavailable ? 'You cannot open any inventory of this table' : `Open "${t.name}"${t.createdBy ? ` (saved by ${t.createdBy})` : ''}`}>{t.name}</button>
              {t.showOnReport ? <EyeOutlined className="wp-chip-ico" title="Shown on the Report page" aria-label="Shown on the Report page" /> : null}
              {t.canEdit ? (
                <Popconfirm title={`Delete the saved table "${t.name}"?`} description="It is shared: it disappears for everybody." okText="Delete" okButtonProps={{ danger: true }} onConfirm={() => onDelete(t)}>
                  <button type="button" className="wp-chip-x" aria-label={`Delete the saved table ${t.name}`}><DeleteOutlined /></button>
                </Popconfirm>
              ) : null}
            </span>
          )) : <span className="wp-muted">{tablesLoading ? 'Loading...' : 'None yet. Name a table above and save it to share it.'}</span>}
        </div>

        <div className="wp-row">
          <label htmlFor="wp-num" className="wp-lbl">Percentage =</label>
          <Select id="wp-num" className="wp-sel-pct" mode="multiple" allowClear maxTagCount="responsive" showSearch optionFilterProp="label" placeholder="these columns added up..." disabled={disabled || !cfg.columns}
            value={cfg.percentage.numerators} options={colOptions} onChange={(v) => set((c) => ({ ...c, percentage: { ...c.percentage, numerators: v } }))} />
          <span className="wp-div" aria-hidden="true">&divide;</span>
          <Select className="wp-sel-pct" mode="multiple" allowClear maxTagCount="responsive" showSearch optionFilterProp="label" placeholder="...divided by these columns added up" aria-label="Divided by these columns added up" disabled={disabled || !cfg.columns}
            value={cfg.percentage.denominators} options={colOptions} onChange={(v) => set((c) => ({ ...c, percentage: { ...c.percentage, denominators: v } }))} />
          {!cfg.columns ? <span className="wp-hint">Choose a field for Columns to use this.</span> : null}
        </div>
      </div>
    </section>
  );
}
