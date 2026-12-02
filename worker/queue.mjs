import { createHash } from 'node:crypto';

const ACTIVE = ['QUEUED', 'CLAIMED', 'CODEX_QUEUED', 'UNCERTAIN'];
const ONLINE_MS = 45_000;
const CLAIM_TIMEOUT_MS = 90_000;
const RESULT_TIMEOUT_MS = 2 * 60 * 60 * 1000;

export class BridgeError extends Error {
  constructor(code, message, status = 409) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function receipt(row) {
  return {
    job_id: row.job_id,
    thread_id: row.thread_id,
    device_id: row.device_id,
    task_id: row.task_id,
    request_id: row.request_id,
    revision: row.revision,
    status: row.status,
    acceptance: row.acceptance,
    created_at: new Date(row.created_at).toISOString(),
    updated_at: new Date(row.updated_at).toISOString(),
    native_queue_id: row.native_queue_id,
    model: row.model,
    turn_id: row.turn_id,
    result: row.result,
    reason: row.reason,
  };
}

export class Queue {
  constructor(db, config) {
    this.db = db;
    this.binding = [config.threadId, config.deviceId];
    this.allowedModels = config.allowedModels;
  }

  async heartbeat(input) {
    const model = input.model ?? null;
    const verified = input.native_handshake_verified && this.allowedModels.includes(model);
    const ready = verified && input.ready;
    await this.db.prepare(
      'INSERT INTO devices VALUES (?, ?, ?, ?, ?, ?) ' +
      'ON CONFLICT(thread_id, device_id) DO UPDATE SET last_seen=excluded.last_seen, ' +
      'verified=excluded.verified, ready=excluded.ready, model=excluded.model',
    ).bind(...this.binding, Date.now(), Number(verified), Number(ready), model).run();
    const active = await this.db.prepare(
      "SELECT job_id FROM jobs WHERE thread_id=? AND device_id=? AND status IN ('QUEUED','CLAIMED','CODEX_QUEUED','UNCERTAIN')",
    ).bind(...this.binding).first();
    return { ok: true, ready, active_job_id: active?.job_id ?? null };
  }

  async expire() {
    const now = Date.now();
    await this.db.prepare(
      'UPDATE jobs SET status=?, updated_at=?, reason=CASE status WHEN ? THEN ? ELSE ? END ' +
      'WHERE thread_id=? AND device_id=? AND ((status=? AND updated_at<?) OR (status=? AND updated_at<?))',
    ).bind('UNCERTAIN', now, 'CLAIMED', 'CLAIM_TIMEOUT', 'RESULT_TIMEOUT', ...this.binding,
      'CLAIMED', now - CLAIM_TIMEOUT_MS, 'CODEX_QUEUED', now - RESULT_TIMEOUT_MS).run();
  }

  async device() {
    const row = await this.db.prepare(
      'SELECT last_seen, verified, ready, model FROM devices WHERE thread_id=? AND device_id=?',
    ).bind(...this.binding).first();
    const online = Boolean(row && row.last_seen >= Date.now() - ONLINE_MS);
    return {
      device_online: online,
      native_handshake_verified: online && Boolean(row.verified),
      ready_to_attempt_enqueue: online && Boolean(row.ready),
      last_seen: row ? new Date(row.last_seen).toISOString() : null,
      model: row?.model ?? null,
    };
  }

  async status() {
    await this.expire();
    const [device, latest] = await Promise.all([
      this.device(),
      this.db.prepare('SELECT * FROM jobs WHERE thread_id=? AND device_id=? ORDER BY rowid DESC LIMIT 1')
        .bind(...this.binding).first(),
    ]);
    return {
      thread_id: this.binding[0],
      device_id: this.binding[1],
      ...device,
      latest: latest ? receipt(latest) : null,
      has_active_job: Boolean(latest && ACTIVE.includes(latest.status)),
    };
  }

  async submit(kind, input) {
    const findRequest = () => this.db.prepare('SELECT * FROM jobs WHERE thread_id=? AND device_id=? AND request_id=?')
      .bind(...this.binding, input.request_id).first();
    const fingerprint = createHash('sha256').update(
      JSON.stringify([kind, input.task_id, input.instructions, input.acceptance]),
    ).digest('hex');
    const replay = (row) => {
      if (row.fingerprint !== fingerprint) {
        throw new BridgeError('REQUEST_ID_CONFLICT', 'Use an identical payload when retrying a request_id.');
      }
      return { ...receipt(row), replayed: true };
    };
    const existing = await findRequest();
    if (existing) return replay(existing);
    await this.expire();

    const previous = await this.db.prepare(
      'SELECT revision, status FROM jobs WHERE thread_id=? AND device_id=? AND task_id=? ORDER BY revision DESC LIMIT 1',
    ).bind(...this.binding, input.task_id).first();
    const concurrentReplay = await findRequest();
    if (concurrentReplay) return replay(concurrentReplay);
    if (kind === 'dispatch' && previous) {
      throw new BridgeError('TASK_EXISTS', 'Use bridge_request_revision for an existing task_id.');
    }
    if (kind === 'revision' && (!previous || !['MODEL_REPORTED_RESULT', 'FAILED'].includes(previous.status))) {
      throw new BridgeError('REVISION_NOT_READY', 'The previous revision must finish or be reconciled before revision.');
    }

    const now = Date.now();
    const row = await this.db.prepare(
      'INSERT OR IGNORE INTO jobs (job_id, thread_id, device_id, task_id, request_id, revision, ' +
      'fingerprint, instructions, acceptance, status, created_at, updated_at) ' +
      'SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS ' +
      '(SELECT 1 FROM devices WHERE thread_id=? AND device_id=? AND ready=1 AND last_seen>=?) RETURNING *',
    ).bind(crypto.randomUUID(), ...this.binding, input.task_id, input.request_id, (previous?.revision ?? 0) + 1,
      fingerprint, input.instructions, input.acceptance, 'QUEUED', now, now, ...this.binding, now - ONLINE_MS).first();
    if (row) return { ...receipt(row), replayed: false };
    const raced = await findRequest();
    if (raced) return replay(raced);
    if (!(await this.device()).ready_to_attempt_enqueue) {
      throw new BridgeError('DEVICE_NOT_READY', 'Check bridge_status for an online, verified, enabled agent.');
    }
    throw new BridgeError('QUEUE_BUSY', 'The binding already has an active job or a concurrent revision.');
  }

  async claim() {
    await this.expire();
    const now = Date.now();
    const row = await this.db.prepare(
      'UPDATE jobs SET status=?, updated_at=?, claim_token=? WHERE thread_id=? AND device_id=? AND status=? ' +
      'AND EXISTS (SELECT 1 FROM devices WHERE thread_id=? AND device_id=? AND ready=1 AND last_seen>=?) RETURNING *',
    ).bind('CLAIMED', now, crypto.randomUUID(), ...this.binding, 'QUEUED', ...this.binding, now - ONLINE_MS).first();
    if (!row) return { job: null };
    return { job: { ...receipt(row), claim_token: row.claim_token, instructions: row.instructions } };
  }

  async report(input) {
    const transitions = {
      CODEX_QUEUED: ['CLAIMED', 'UNCERTAIN'],
      MODEL_REPORTED_RESULT: ['CLAIMED', 'UNCERTAIN', 'CODEX_QUEUED'],
      UNCERTAIN: ['CLAIMED', 'CODEX_QUEUED'],
      FAILED: ['CLAIMED', 'UNCERTAIN'],
    };
    if (input.model && !this.allowedModels.includes(input.model)) {
      throw new BridgeError('UNBOUND_MODEL', 'This model is outside the binding.', 403);
    }
    const legal = transitions[input.status];
    const row = await this.db.prepare(
      'UPDATE jobs SET status=?, updated_at=?, native_queue_id=COALESCE(?,native_queue_id), ' +
      'model=COALESCE(?,model), turn_id=?, result=?, reason=? ' +
      'WHERE thread_id=? AND device_id=? AND job_id=? AND claim_token=? AND status IN (' +
      legal.map(() => '?').join(',') + ') RETURNING status',
    ).bind(input.status, Date.now(), input.native_queue_id ?? null, input.model ?? null, input.turn_id ?? null,
      input.result ?? null, input.reason ?? null, ...this.binding, input.job_id, input.claim_token, ...legal).first();
    if (row) return { accepted: true, status: row.status };
    const current = await this.db.prepare(
      'SELECT status FROM jobs WHERE thread_id=? AND device_id=? AND job_id=? AND claim_token=?',
    ).bind(...this.binding, input.job_id, input.claim_token).first();
    if (!current) throw new BridgeError('UNKNOWN_CLAIM', 'No job exists with this claim.', 404);
    return { accepted: current.status === input.status, status: current.status };
  }

  async receipts({ task_id, after_revision = 0 }) {
    await this.expire();
    const { results } = await this.db.prepare(
      'SELECT * FROM jobs WHERE thread_id=? AND device_id=? AND task_id=? AND revision>? ORDER BY revision LIMIT 11',
    ).bind(...this.binding, task_id, after_revision).all();
    const page = results.slice(0, 10);
    return {
      task_id,
      revisions: page.map(receipt),
      next_after_revision: results.length > page.length ? page.at(-1).revision : null,
    };
  }

  async reconcile({ job_id, evidence }) {
    await this.expire();
    const reason = 'OPERATOR_RECONCILED: ' + evidence;
    const row = await this.db.prepare(
      'UPDATE jobs SET status=?, reason=?, updated_at=? WHERE thread_id=? AND device_id=? ' +
      'AND job_id=? AND status=? RETURNING *',
    ).bind('FAILED', reason, Date.now(), ...this.binding, job_id, 'UNCERTAIN').first();
    if (row) return receipt(row);
    const replay = await this.db.prepare(
      'SELECT * FROM jobs WHERE thread_id=? AND device_id=? AND job_id=? AND status=? AND reason=?',
    ).bind(...this.binding, job_id, 'FAILED', reason).first();
    if (replay) return receipt(replay);
    throw new BridgeError('NOT_UNCERTAIN', 'Only the exact UNCERTAIN job can be reconciled.');
  }
}
