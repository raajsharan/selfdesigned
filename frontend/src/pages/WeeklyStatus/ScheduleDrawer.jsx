import { useEffect, useState } from 'react';
import { Alert, App, Button, Drawer, Input, Select, Switch } from 'antd';
import api, { errMsg } from '../../api/client';
import { API, DAY_OPTIONS, HOUR_OPTIONS, LIMITS, nextSnapshotText, scheduleText, settingsBody, settingsChanged, settingsProblem } from './helpers';

/**
 * "Schedule": when the report is saved by itself every week, and the title and team label shown on the banner. `next` is what GET /snapshots says about the next save (it is read
 * again by the editor after a save, so the sentence under the form is always the server's). `onSaved(settings)` gets the settings as the server stored them.
 */
export default function ScheduleDrawer({ open, settings, next, onClose, onSaved }) {
  const { message } = App.useApp();
  const [form, setForm] = useState(settings);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  useEffect(() => { if (open) { setForm(settings); setError(null); } }, [open, settings]);

  const set = (patch) => setForm((f) => ({ ...f, ...patch }));
  const problem = form ? settingsProblem(form) : null;
  const changed = !!form && settingsChanged(form, settings);

  const save = async () => {
    if (!form || problem || saving) return;
    setSaving(true); setError(null);
    try {
      const r = await api.put(`${API}/settings`, settingsBody(form));
      message.success('Schedule saved');
      onSaved(r.data);
    } catch (e) { setError(errMsg(e)); } finally { setSaving(false); }
  };

  return (
    <Drawer open={open} onClose={onClose} title="Schedule" width="min(440px, 100vw)" destroyOnClose
      footer={(
        <div className="wse-drawer-foot">
          <Button onClick={onClose}>{changed ? 'Cancel' : 'Close'}</Button>
          <Button type="primary" onClick={save} loading={saving} disabled={!changed || !!problem}>Save schedule</Button>
        </div>
      )}>
      {!form ? <Alert type="warning" showIcon message="The schedule could not be loaded" /> : (
        <div className="wse-sched">
          {error && <Alert type="error" showIcon message="The schedule was not saved" description={error} closable onClose={() => setError(null)} />}
          <div className="wse-sched-row">
            <Switch id="wse-sched-on" checked={!!form.enabled} onChange={(v) => set({ enabled: v })} />
            <label htmlFor="wse-sched-on"><b>Save the report automatically every week</b></label>
          </div>
          <div className="wse-sched-grid">
            <div>
              <label className="wse-lbl" htmlFor="wse-sched-day">Day</label>
              <Select id="wse-sched-day" className="wse-full" value={form.day} options={DAY_OPTIONS} onChange={(v) => set({ day: v })} disabled={!form.enabled} />
            </div>
            <div>
              <label className="wse-lbl" htmlFor="wse-sched-hour">Hour</label>
              <Select id="wse-sched-hour" className="wse-full" value={form.hour} options={HOUR_OPTIONS} onChange={(v) => set({ hour: v })} disabled={!form.enabled} />
            </div>
          </div>
          <div className="wse-sched-sum" role="status">{form.enabled ? (scheduleText(form) || 'Choose a day and an hour') : 'Automatic snapshots are off'}</div>
          <p className="wse-faint wse-sched-tz">
            The day and the hour are in <b>server time</b>: the time zone of the computer that runs this tool, which can differ from the time on your computer.
            If the server is not running at that hour, the report is saved when it starts again, but only within 24 hours of the hour. An older week is never saved afterwards.
            A saved week is never replaced by the automatic save.
          </p>
          {settings && !changed && <p className="wse-faint wse-sched-next">{nextSnapshotText(next, settings)}.</p>}

          <div className="wse-sched-field">
            <label className="wse-lbl" htmlFor="wse-sched-title">Report title</label>
            <Input id="wse-sched-title" value={form.report_title} maxLength={LIMITS.label} showCount onChange={(e) => set({ report_title: e.target.value })} status={!String(form.report_title || '').trim() ? 'error' : undefined} />
            <div className="wse-hint">The big title of the report.</div>
          </div>
          <div className="wse-sched-field">
            <label className="wse-lbl" htmlFor="wse-sched-team">Team label</label>
            <Input id="wse-sched-team" value={form.team_label} maxLength={LIMITS.label} showCount onChange={(e) => set({ team_label: e.target.value })} />
            <div className="wse-hint">The small line over the title. Leave it empty to hide it.</div>
          </div>
          <p className="wse-faint">The title and the label are used by the current report and by the weeks saved from now on. A saved week keeps the ones it was saved with.</p>
          {problem && <div className="wse-err" role="alert">{problem}</div>}
        </div>
      )}
    </Drawer>
  );
}
