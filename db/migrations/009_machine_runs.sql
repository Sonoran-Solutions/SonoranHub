ALTER TABLE machines
  ADD COLUMN heavy_slots jsonb;

CREATE TABLE machine_runs (
  id text PRIMARY KEY,
  machine_id text NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
  runner text NOT NULL,
  kind text NOT NULL,
  label text NOT NULL,
  project_id text REFERENCES projects(id) ON DELETE SET NULL,
  project_hint text,
  ticket_id uuid REFERENCES tickets(id) ON DELETE SET NULL,
  ticket_key text,
  pr_url text,
  model text,
  slot_mode text NOT NULL DEFAULT 'none' CHECK (slot_mode IN ('none', 'shared', 'exclusive')),
  status text NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'timed_out', 'stopped', 'stale')),
  started_at timestamptz,
  updated_at timestamptz NOT NULL,
  ended_at timestamptz,
  duration_ms integer,
  exit_code integer,
  exit_reason text,
  parent_run_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX machine_runs_machine_updated_idx ON machine_runs (machine_id, updated_at DESC);
CREATE INDEX machine_runs_status_updated_idx ON machine_runs (status, updated_at DESC);
CREATE INDEX machine_runs_project_idx ON machine_runs (project_id, updated_at DESC);
CREATE INDEX machine_runs_ticket_idx ON machine_runs (ticket_id, updated_at DESC);
