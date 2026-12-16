-- Weekly Report > Weekly Status Report / Update Weekly Status. Idempotent: safe to run on every start.
--
-- weekly_status_sections: the sections of the report. They are DATA, edited by the team (add, rename, reorder, delete, edit the text). The 15 starter sections are inserted
-- once by ensureSchema.js (a flag in app_settings), never again, so deleting them stays deleted. kind 'manual' = text typed by the team; 'auto' = figures computed by the tool
-- (auto_type says which); the text of an auto section is shown as notes under its figures.
CREATE TABLE IF NOT EXISTS weekly_status_sections (
  id         SERIAL PRIMARY KEY,
  key        VARCHAR(48) NOT NULL UNIQUE,
  title      VARCHAR(200) NOT NULL,
  kind       VARCHAR(8) NOT NULL CHECK (kind IN ('manual', 'auto')),
  auto_type  VARCHAR(16) CHECK (auto_type IN ('assets', 'patching', 'nessus', 'migration')),
  content    TEXT NOT NULL DEFAULT '',
  sort_order INT NOT NULL DEFAULT 0,
  updated_by VARCHAR(255),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((kind = 'auto') = (auto_type IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_weekly_status_sections_order ON weekly_status_sections (sort_order, id);

-- weekly_status_snapshots: the saved weeks, kept for future reference. week_date is the calendar date the snapshot is dated (one per date). payload holds the title, the team label,
-- a copy of the sections as they were and the RAW figures (not what any one user sees: that is computed at read time, per reader). A snapshot is never edited; only an
-- administrator can delete one (the API), and a manual "replace" of today's snapshot is a delete and a new insert in one transaction.
CREATE TABLE IF NOT EXISTS weekly_status_snapshots (
  id        SERIAL PRIMARY KEY,
  week_date DATE NOT NULL UNIQUE,
  saved_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  source    VARCHAR(8) NOT NULL CHECK (source IN ('auto', 'manual')),
  saved_by  VARCHAR(255),
  payload   JSONB NOT NULL
);

CREATE OR REPLACE FUNCTION weekly_status_snapshots_guard() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'weekly_status_snapshots are immutable: a saved report cannot be changed';
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_weekly_status_snapshots_guard ON weekly_status_snapshots;
CREATE TRIGGER trg_weekly_status_snapshots_guard BEFORE UPDATE ON weekly_status_snapshots
  FOR EACH ROW EXECUTE FUNCTION weekly_status_snapshots_guard();
