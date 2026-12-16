import { useEffect, useRef, useState } from 'react';
import { Checkbox } from 'antd';
import { CheckCircleOutlined, ClockCircleOutlined, ClusterOutlined, CloudServerOutlined, LockOutlined } from '@ant-design/icons';
import { barWidth, complianceText, fmtInt, fmtPct, nessusRows, nestedTotals, progressLabel, showTotalColumn, sourceStates } from './helpers';

// The figures of the four kinds of automatic section (assets, patching, nessus, migration). Every number comes from section.data, built by the server for this reader
// (services/weeklyStatus/view.js); nothing is computed here except the totals row of a table, which is added up from the rows shown.

/** A wide table scrolls inside its own box (never the page). The box takes the keyboard focus only when there is something to scroll to, so arrow keys can reach the columns. */
function ScrollBox({ label, fit, children }) {
  const ref = useRef(null); const [scrolls, setScrolls] = useState(false);
  useEffect(() => {
    const el = ref.current; if (!el) return undefined;
    const check = () => setScrolls(el.scrollWidth > el.clientWidth + 1);
    check();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(check); ro.observe(el); if (el.firstElementChild) ro.observe(el.firstElementChild);
    return () => ro.disconnect();
  }, []);
  return <div ref={ref} className={`ws-scroll${fit ? ' ws-fit' : ''}`} {...(scrolls ? { tabIndex: 0, role: 'region', 'aria-label': `${label} (scrolls sideways)` } : {})}>{children}</div>;
}

/** The "Assets:" row of the PDF: one check box per inventory the reader may open. One selection for the whole report; nothing checked = every inventory. */
function SourceFilter({ filter, label }) {
  if (!filter || !Array.isArray(filter.pages) || filter.pages.length < 2) return null;   // with a single inventory there is nothing to choose
  return (
    <div className="ws-filter" role="group" aria-label={`${label}: count only these inventories`}>
      <span className="ws-filter-l">Assets:</span>
      {filter.pages.map((p) => <Checkbox key={p.slug} checked={filter.selected.includes(p.slug)} onChange={(e) => filter.onToggle(p.slug, e.target.checked)}>{p.title}</Checkbox>)}
      {filter.selected.length > 0 && <button type="button" className="ws-linkbtn" onClick={filter.onClear}>Show all</button>}
    </div>
  );
}

const Num = ({ children, className = '' }) => <td className={`ws-n ${className}`}>{children}</td>;
const Muted = ({ children }) => <p className="ws-muted-line">{children}</p>;
const Sub = ({ children }) => <h4 className="ws-sub">{children}</h4>;

function Bar({ percent, label, tone }) {
  return <div className={`ws-bar${tone ? ` ${tone}` : ''}`} role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(barWidth(percent))}><i style={{ width: `${barWidth(percent)}%` }} /></div>;
}

/** A section the reader may not see (or one whose kind this version does not know). */
export function Restricted({ unknown }) {
  return <p className="ws-restricted"><LockOutlined aria-hidden="true" /> {unknown ? 'This kind of figures is not known to this version of the tool.' : 'No figures to show: your account cannot open the page they come from, or no such page exists yet.'}</p>;
}

// ------------------------------------------------------------------------------------------------ assets
function AssetsFigures({ data, filter, title }) {
  const locs = data.by_location || []; const ups = data.follow_ups || [];
  return (
    <>
      <h4 className="ws-fig-h">Overall active count status</h4>
      {data.scope_total > 0
        ? <p className="ws-line">Overall asset inventory: <strong>{complianceText(data.active, data.scope_total, data.percent)}</strong></p>
        : <p className="ws-line">Overall asset inventory: <strong>no assets in scope</strong></p>}
      <p className="ws-line">Total decommissioned: <strong>{fmtInt(data.decommissioned)}</strong></p>
      {ups.length > 0 && (
        <>
          <p className="ws-line ws-faint">Pending / follow-ups:</p>
          <ul className="ws-bullets">{ups.map((f) => <li key={f.key}><strong>{fmtInt(f.count)}</strong> {f.text}.</li>)}</ul>
        </>
      )}
      <Sub>Location-wise endpoint count:</Sub>
      <SourceFilter filter={filter} label={title} />
      {locs.length ? (
        <ScrollBox label="Location-wise endpoint count" fit>
          <table className="ws-tbl ws-narrow">
            <caption className="ws-sr">Location-wise endpoint count</caption>
            <thead><tr><th scope="col">Location</th><th scope="col" className="ws-n">Count</th></tr></thead>
            <tbody>{locs.map((l) => <tr key={l.name}><th scope="row">{l.name}</th><Num>{fmtInt(l.count)}</Num></tr>)}</tbody>
            <tfoot><tr><th scope="row">Grand Total</th><Num>{fmtInt(data.scope_total)}</Num></tr></tfoot>
          </table>
        </ScrollBox>
      ) : <Muted>No assets in scope.</Muted>}
    </>
  );
}

// ------------------------------------------------------------------------------------------------ patching
const ME_SOURCE = { 'endpoint-central': 'Endpoint Central', 'agent-checks': 'the agent checks of this tool' };

/** One of the two tables by patching type (location or department): a column per patching type found, then Total. */
function NestedTable({ table, first, caption }) {
  const cols = (table && table.columns) || []; const rows = (table && table.rows) || [];
  if (!rows.length) return <Muted>No applicable assets.</Muted>;
  const tot = nestedTotals(table);
  return (
    <ScrollBox label={caption}>
      <table className="ws-tbl ws-sticky">
        <caption className="ws-sr">{caption}</caption>
        <thead><tr><th scope="col">{first}</th>{cols.map((c) => <th scope="col" className="ws-n" key={c}>{c}</th>)}<th scope="col" className="ws-n">Total</th></tr></thead>
        <tbody>{rows.map((r) => <tr key={r.name}><th scope="row">{r.name}</th>{cols.map((c) => <Num key={c}>{fmtInt(r.counts[c])}</Num>)}<Num className="ws-tot">{fmtInt(r.total)}</Num></tr>)}</tbody>
        <tfoot><tr><th scope="row">Total</th>{cols.map((c) => <Num key={c}>{fmtInt(tot.counts[c])}</Num>)}<Num>{fmtInt(tot.total)}</Num></tr></tfoot>
      </table>
    </ScrollBox>
  );
}

function PatchingFigures({ data, filter, title }) {
  const hasMe = data.managed !== null && data.managed !== undefined;
  const types = data.by_type || [];
  return (
    <>
      <div className="ws-pair">
        <div><div className="ws-pair-l">Managed computers</div><div className="ws-pair-v">{hasMe ? fmtInt(data.managed) : '-'}</div></div>
        <div><div className="ws-pair-l">Waiting computers</div><div className={`ws-pair-v${hasMe ? ' ws-warn' : ''}`}>{hasMe ? fmtInt(data.waiting) : '-'}</div></div>
        <div><div className="ws-pair-l">Applicable computers</div><div className="ws-pair-v">{fmtInt(data.applicable)}</div></div>
      </div>
      {hasMe
        ? <p className="ws-faint-line">ManageEngine agent state from {ME_SOURCE[data.source] || 'the agent checks of this tool'}.</p>
        : <p className="ws-faint-line">The ManageEngine agent figures are not shown to you: your account cannot open that page.</p>}
      <Sub>Location-wise auto / manual patching status:</Sub>
      <SourceFilter filter={filter} label={`${title}, by location`} />
      <NestedTable table={data.by_location} first="Location" caption="Location-wise auto / manual patching status" />
      <Sub>Departments patching onboarding status:</Sub>
      <SourceFilter filter={filter} label={`${title}, by department`} />
      <NestedTable table={data.by_department} first="Department" caption="Departments patching onboarding status" />
      {hasMe && (
        <>
          <Sub>Auto patching group count status:</Sub>
          <p className="ws-line">ManageEngine compliance: <strong>{complianceText(data.managed, data.applicable, data.percent)}</strong></p>
          <SourceFilter filter={filter} label={`${title}, by patching type`} />
          {types.length ? (
            <ScrollBox label="Assets by patching type" fit>
              <table className="ws-tbl ws-narrow">
                <caption className="ws-sr">Assets by patching type, managed (yes) and not managed (no)</caption>
                <thead><tr><th scope="col">Patching type</th><th scope="col" className="ws-n">No</th><th scope="col" className="ws-n">Yes</th><th scope="col" className="ws-n">Total</th></tr></thead>
                <tbody>{types.map((t) => <tr key={t.type}><th scope="row">{t.type}</th><Num>{fmtInt(t.no)}</Num><Num>{fmtInt(t.yes)}</Num><Num className="ws-tot">{fmtInt(t.total)}</Num></tr>)}</tbody>
              </table>
            </ScrollBox>
          ) : <Muted>No applicable assets.</Muted>}
        </>
      )}
    </>
  );
}

// ------------------------------------------------------------------------------------------------ nessus
function NessusFigures({ data, filter, title }) {
  const cols = data.columns || []; const rows = nessusRows(data.rows); const withTotal = showTotalColumn(cols);
  return (
    <>
      <SourceFilter filter={filter} label={title} />
      <ScrollBox label="Nessus agents by inventory">
        <table className="ws-tbl">
          <caption className="ws-sr">Nessus agents by inventory</caption>
          <thead><tr><th scope="col" className="ws-no">Sl. No</th><th scope="col">Description</th>{cols.map((c) => <th scope="col" className="ws-n" key={c.slug}>{c.title}</th>)}{withTotal && <th scope="col" className="ws-n">Total</th>}</tr></thead>
          <tbody>
            {rows.filter((r) => r.key !== 'total').map((r) => (
              <tr key={r.key} className={r.sub ? 'ws-subrow' : ''}>
                <td className="ws-no">{r.no === null ? '' : r.no}</td><th scope="row">{r.sub ? <span className="ws-indent">{r.label}</span> : r.label}</th>
                {cols.map((c) => <Num key={c.slug}>{fmtInt(r.values[c.slug])}</Num>)}{withTotal && <Num className="ws-tot">{fmtInt(r.total)}</Num>}
              </tr>
            ))}
          </tbody>
          <tfoot>
            {rows.filter((r) => r.key === 'total').map((r) => (
              <tr key={r.key}><td className="ws-no" /><th scope="row">{r.label}</th>{cols.map((c) => <Num key={c.slug}>{fmtInt(r.values[c.slug])}</Num>)}{withTotal && <Num>{fmtInt(r.total)}</Num>}</tr>
            ))}
          </tfoot>
        </table>
      </ScrollBox>
      <p className="ws-line">Nessus compliance percentage: <strong>{complianceText(data.installed, data.applicable, data.percent)}</strong></p>
    </>
  );
}

// ------------------------------------------------------------------------------------------------ migration
function MiniCard({ label, value, icon, tone }) {
  return <div className="ws-mini"><div className="ws-mini-l">{label}</div><div className={`ws-mini-v${tone ? ` ${tone}` : ''}`}>{icon ? <span className="ws-mini-i" aria-hidden="true">{icon}</span> : null}{fmtInt(value)}</div></div>;
}

function Project({ p, showName }) {
  const sources = p.by_source || [];
  return (
    <div className="ws-proj">
      {showName && <h4 className="ws-fig-h">{p.name}</h4>}
      <div className="ws-box">
        <div className="ws-box-main">
          <div className="ws-box-line"><strong className="ws-box-big">{fmtInt(p.vms.migrated)} / {fmtInt(p.vms.total)}</strong> VMs migrated</div>
          <Bar percent={p.vms.percent} label={progressLabel(p.vms.percent, 'of the VMs migrated')} />
        </div>
        <div className="ws-box-side"><div className="ws-pair-l">Remaining</div><div className="ws-box-rem">{fmtInt(p.vms.remaining)} VMs</div></div>
      </div>
      <Sub>Hosts</Sub>
      <div className="ws-minis">
        <MiniCard label="Total hosts" value={p.hosts.total} icon={<ClusterOutlined />} />
        <MiniCard label="Fully migrated" value={p.hosts.fully_migrated} icon={<CheckCircleOutlined />} tone="ws-good" />
        <MiniCard label="Pending vacate" value={p.hosts.pending_vacate} icon={<ClockCircleOutlined />} tone="ws-warn" />
        <MiniCard label="VMs to migrate" value={p.hosts.vms_to_migrate} icon={<CloudServerOutlined />} />
      </div>
      <Sub>VMs by source</Sub>
      {sources.length ? (
        <div className="ws-sources">
          {sources.map((s) => (
            <div className="ws-src" key={s.key}>
              <div className="ws-src-t">{s.label}</div>
              <div className="ws-src-fig">
                <div><div className="ws-mini-l">Total</div><div className="ws-src-v">{fmtInt(s.total)}</div></div>
                <div><div className="ws-mini-l">Migrated</div><div className="ws-src-v ws-good"><span aria-hidden="true"><CheckCircleOutlined /></span> {fmtInt(s.migrated)}</div></div>
              </div>
              <div className="ws-src-pct">{fmtPct(s.percent)}</div>
              <Bar percent={s.percent} label={progressLabel(s.percent, `of ${s.label} migrated`)} tone="ws-thin" />
              <ul className="ws-src-states">{sourceStates(s).map((x) => <li key={x.key} className={x.key === 'blocked' ? 'ws-bad' : ''}>{fmtInt(x.n)} {x.text}</li>)}</ul>
            </div>
          ))}
        </div>
      ) : <Muted>This project has no VM sources.</Muted>}
    </div>
  );
}

function MigrationFigures({ data }) {
  const projects = data.projects || [];
  if (!projects.length) return <Muted>There is no active migration project.</Muted>;
  return projects.map((p) => <Project key={p.id} p={p} showName={projects.length > 1} />);
}

// ------------------------------------------------------------------------------------------------ one automatic section
const FIGURES = { assets: AssetsFigures, patching: PatchingFigures, nessus: NessusFigures, migration: MigrationFigures };

/** The figures of an automatic section. `filter` = { pages, selected, onToggle(slug, on), onClear } (the shared "Assets:" check boxes). */
export default function AutoFigures({ section, filter }) {
  const Figures = FIGURES[section.auto_type];
  if (section.restricted) return <Restricted />;
  if (!Figures) return <Restricted unknown />;
  if (!section.data) return <Muted>There are no figures to show.</Muted>;
  return <Figures data={section.data} filter={filter} title={section.title} />;
}
