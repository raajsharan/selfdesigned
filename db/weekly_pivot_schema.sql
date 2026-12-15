-- Saved pivot tables of the Weekly Report > Pivot Table tab. Idempotent: safe to run on every start.
-- Shared by every user who holds the Weekly Report page; the creator (or an administrator) may change or delete one.
-- config = { inventories, rows, columns, mode, bucket, includeDecommissioned, filters, percentage } (validated by the API before it is stored).
CREATE TABLE IF NOT EXISTS weekly_pivot_tables (
  id             SERIAL PRIMARY KEY,
  name           VARCHAR(80) NOT NULL,
  config         JSONB NOT NULL DEFAULT '{}',
  show_on_report BOOLEAN NOT NULL DEFAULT FALSE,
  created_by     INT REFERENCES users(id) ON DELETE SET NULL,
  updated_by     INT REFERENCES users(id) ON DELETE SET NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- A name may be used once, whatever its letter case ("Patching" and "patching" are the same table).
CREATE UNIQUE INDEX IF NOT EXISTS uq_weekly_pivot_tables_name ON weekly_pivot_tables (lower(name));
CREATE INDEX IF NOT EXISTS idx_weekly_pivot_tables_report ON weekly_pivot_tables (show_on_report, lower(name));
