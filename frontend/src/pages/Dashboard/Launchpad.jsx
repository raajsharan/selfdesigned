// The "Go to" part of the Home page: one tile for every page the signed-in user may open, grouped like the menu.
// A tile is a real link (keyboard and middle-click work), with the page's icon, name, a one-line description and, where there is one, a live figure.
import { Link } from 'react-router-dom';
import { iconFor } from '../../components/pageIcons';
import { fmt } from './model';
import './home.css';

function Tile({ t }) {
  const Icon = t.Icon || iconFor(t.iconName); const m = t.metric; const warn = !!m && m.tone === 'warn';
  return (
    <Link to={t.path} className={`hm-tile${warn ? ' warn' : ''}`}>
      <span className="hm-top"><span className="hm-ico" aria-hidden="true"><Icon /></span><span className="hm-name">{t.label}</span></span>
      {t.desc ? <span className="hm-desc">{t.desc}</span> : null}
      {m ? (
        <span className="hm-foot">
          <span className="hm-num">{typeof m.value === 'number' ? fmt(m.value) : m.value}</span><span className="hm-unit">{m.unit}</span>
          {m.note ? <span className={`hm-note${warn ? ' warn' : ''}`}>{m.note}</span> : null}
        </span>
      ) : null}
    </Link>
  );
}

/** groups: the output of buildGroups(). `empty` is what to say when there is nothing to show. */
export default function Launchpad({ groups, empty }) {
  if (!groups.length) return <div className="dx-card hm-empty">{empty}</div>;
  return (
    <>
      {groups.map((g) => (
        <section className="hm-group" key={g.id} aria-label={g.title}>
          <h3 className="hm-gt">{g.title}<small>{g.tiles.length}</small></h3>
          <div className="hm-tiles">{g.tiles.map((t) => <Tile key={t.key} t={t} />)}</div>
        </section>
      ))}
    </>
  );
}
