ALTER TABLE projects
  ADD COLUMN status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('idea', 'planned', 'active', 'shipped', 'archived')),
  ADD COLUMN key_prefix text CHECK (key_prefix ~ '^[A-Z][A-Z0-9]{1,9}$'),
  ADD COLUMN next_ticket_number integer NOT NULL DEFAULT 1 CHECK (next_ticket_number >= 1),
  ADD COLUMN sort_order integer NOT NULL DEFAULT 0,
  ADD COLUMN external_source text,
  ADD COLUMN external_id text,
  ADD COLUMN external_url text;

CREATE UNIQUE INDEX projects_external_unique_idx ON projects (external_source, external_id)
  WHERE external_source IS NOT NULL AND external_id IS NOT NULL;

-- Keep explicit deletions of configured projects from being undone by startup seeding.
CREATE TABLE project_seed_exclusions (
  id text PRIMARY KEY
);

CREATE TABLE tickets (
  id uuid PRIMARY KEY,
  project_id text NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  ticket_key text NOT NULL UNIQUE,
  title text NOT NULL,
  description text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'backlog'
    CHECK (status IN ('backlog', 'ready', 'in_progress', 'review', 'done')),
  blocked boolean NOT NULL DEFAULT false,
  blocked_reason text,
  priority text NOT NULL DEFAULT 'medium'
    CHECK (priority IN ('urgent', 'high', 'medium', 'low', 'none')),
  labels jsonb NOT NULL DEFAULT '[]'::jsonb,
  sort_order double precision NOT NULL DEFAULT 0,
  parent_ticket_id uuid REFERENCES tickets(id) ON DELETE SET NULL,
  external_source text,
  external_id text,
  external_key text,
  external_url text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);

CREATE UNIQUE INDEX tickets_external_unique_idx ON tickets (external_source, external_id)
  WHERE external_source IS NOT NULL AND external_id IS NOT NULL;
CREATE INDEX tickets_project_status_order_idx
  ON tickets (project_id, status, sort_order ASC, created_at ASC);
CREATE INDEX tickets_parent_ticket_idx ON tickets (parent_ticket_id);

CREATE TABLE ticket_comments (
  id uuid PRIMARY KEY,
  ticket_id uuid NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  author_label text NOT NULL,
  body text NOT NULL,
  external_source text,
  external_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX ticket_comments_external_unique_idx ON ticket_comments (external_source, external_id)
  WHERE external_source IS NOT NULL AND external_id IS NOT NULL;
CREATE INDEX ticket_comments_ticket_idx ON ticket_comments (ticket_id);

CREATE TABLE ticket_links (
  id uuid PRIMARY KEY,
  source_ticket_id uuid NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  target_ticket_id uuid NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('blocks', 'relates_to')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_ticket_id, target_ticket_id, kind),
  CHECK (source_ticket_id <> target_ticket_id)
);

CREATE INDEX ticket_links_target_idx ON ticket_links (target_ticket_id);
