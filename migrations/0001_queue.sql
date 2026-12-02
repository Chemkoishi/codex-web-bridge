CREATE TABLE devices (
  thread_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  last_seen INTEGER NOT NULL,
  verified INTEGER NOT NULL CHECK (verified IN (0, 1)),
  ready INTEGER NOT NULL CHECK (ready IN (0, 1)),
  model TEXT,
  PRIMARY KEY (thread_id, device_id)
);

CREATE TABLE jobs (
  job_id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  fingerprint TEXT NOT NULL,
  instructions TEXT NOT NULL,
  acceptance TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN (
    'QUEUED', 'CLAIMED', 'CODEX_QUEUED', 'MODEL_REPORTED_RESULT', 'UNCERTAIN', 'FAILED'
  )),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  claim_token TEXT,
  native_queue_id TEXT,
  model TEXT,
  turn_id TEXT,
  result TEXT,
  reason TEXT,
  UNIQUE (thread_id, device_id, request_id),
  UNIQUE (thread_id, device_id, task_id, revision)
);

CREATE UNIQUE INDEX one_active_job ON jobs (thread_id, device_id)
  WHERE status IN ('QUEUED', 'CLAIMED', 'CODEX_QUEUED', 'UNCERTAIN');
