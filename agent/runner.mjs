import { randomBytes } from 'node:crypto';
import { scanHistory, verifyThread, enqueue } from './native.mjs';
import { keyFormat } from '../shared/binding.mjs';

const HANDSHAKE = 'handshake';
const terminal = ['FAILED', 'MODEL_REPORTED_RESULT'];
const native = { scan: scanHistory, probe: verifyThread, enqueue };

function localHandshake(state, thread, adapter) {
  const attempt = state.get(HANDSHAKE);
  if (!attempt || attempt.file !== thread.file || attempt.model !== thread.model ||
      attempt.cursor.file !== thread.cursor.file || attempt.cursor.offset > thread.cursor.offset) return null;
  if (attempt.turnId) return attempt;

  const { cursor, found } = adapter.scan(attempt.file, attempt.cursor, attempt.marker, true);
  attempt.cursor = cursor;
  if (found) attempt.turnId = found.turnId;
  state.set(HANDSHAKE, attempt);
  return attempt;
}

export function handshake(config, state, { send, renew }, adapter = native) {
  const thread = adapter.probe(config);
  let attempt = localHandshake(state, thread, adapter);
  if (send && (!state.get(HANDSHAKE) || renew)) {
    if (state.jobs().length) throw new Error('Finish or reconcile the active job before renewing the handshake.');
    attempt = {
      model: thread.model, file: thread.file, cursor: thread.cursor, turnId: null,
      marker: 'CODEX-BRIDGE-ACK ' + randomBytes(16).toString('hex'),
      submission: 'UNCERTAIN',
    };
    state.set(HANDSHAKE, attempt);
    const reply = adapter.enqueue(config, 'Read-only Codex Web Bridge handshake. Reply with this exact line:\n' + attempt.marker);
    if (reply.queued) attempt.submission = 'CODEX_QUEUED';
    state.set(HANDSHAKE, attempt);
    attempt = localHandshake(state, thread, adapter);
  }
  if (attempt?.turnId) return { status: 'PASS_QUEUE_ROUND_TRIP', turn_id: attempt.turnId, model: attempt.model };
  if (attempt) return { status: attempt.submission, model: attempt.model };
  return { status: state.get(HANDSHAKE) ? 'RENEW_HANDSHAKE' : 'SEND_HANDSHAKE' };
}

export function agentClient(config, secret, fetchImpl = globalThis.fetch) {
  if (!keyFormat.test(secret)) throw new Error('Invalid device key.');
  const binding = { thread_id: config.threadId, device_id: config.deviceId };
  const post = async (route, extra) => {
    const response = await fetchImpl(config.origin + '/agent/' + route, {
      method: 'POST',
      redirect: 'error',
      headers: { authorization: 'Bearer ' + secret, 'content-type': 'application/json' },
      body: JSON.stringify({ ...extra, ...binding }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error('Agent ' + route + ' returned HTTP ' + response.status + '.');
    return response.json();
  };
  return {
    heartbeat: (body) => post('heartbeat', body),
    claim: () => post('claim', {}),
    report: (body) => post('report', body),
  };
}

function prompt(job, marker) {
  return [
    'Codex Web Bridge task ' + job.task_id + ', revision ' + job.revision + ' (' + job.job_id + ').',
    'Work within the configured project and the existing Codex session permissions.',
    'Report what you verified and any remaining blockers in your final reply.',
    'Put the following marker on its own as the final line of that reply:\n' + marker,
    '\nTask instructions:\n' + job.instructions,
    '\nAcceptance criteria:\n' + job.acceptance,
  ].join('\n');
}

function jobKey(record) {
  return 'job/' + record.job.job_id;
}

async function publish(client, state, record) {
  if (record.published === record.phase) return;
  const report = {
    job_id: record.job.job_id,
    claim_token: record.job.claim_token,
    status: record.phase,
  };
  if (record.nativeId) report.native_queue_id = record.nativeId;
  if (['CODEX_QUEUED', 'MODEL_REPORTED_RESULT'].includes(record.phase)) report.model = record.model;
  if (record.phase === 'MODEL_REPORTED_RESULT') {
    report.turn_id = record.turnId;
    report.result = record.result;
  }
  if (record.reason) report.reason = record.reason;

  const response = await client.report(report);
  if (response.accepted) record.published = record.phase;
  if (terminal.includes(response.status)) record.phase = 'done';
  state.set(jobKey(record), record);
}

async function updatePending(state, client, record, thread, adapter) {
  if (record.phase === 'sending') {
    record.phase = 'UNCERTAIN';
    record.reason = 'AGENT_RESTARTED_DURING_ENQUEUE';
  }
  if (['CODEX_QUEUED', 'UNCERTAIN'].includes(record.phase)) {
    try {
      if (!thread || thread.file !== record.file || thread.model !== record.model) {
        throw new Error('Session binding changed.');
      }
      const { cursor, found } = adapter.scan(record.file, record.cursor, record.marker);
      record.cursor = cursor;
      if (found) {
        record.phase = 'MODEL_REPORTED_RESULT';
        record.turnId = found.turnId;
        record.result = found.result.replace(/\0/g, '\ufffd');
        delete record.reason;
      }
    } catch {
      record.phase = 'UNCERTAIN';
      record.reason = 'BOUND_HISTORY_UNAVAILABLE';
    }
  }
  state.set(jobKey(record), record);
  await publish(client, state, record);
}

async function startJob(config, state, client, job, adapter) {
  if (state.get(jobKey({ job }))) return;
  const record = { job, phase: 'FAILED', reason: 'THREAD_CHECK_FAILED_BEFORE_ENQUEUE' };
  let thread;
  try {
    if (job.thread_id !== config.threadId || job.device_id !== config.deviceId) throw new Error('Wrong binding.');
    thread = adapter.probe(config);
    if (!localHandshake(state, thread, adapter)?.turnId) throw new Error('Handshake has not passed.');
  } catch {
    state.set(jobKey(record), record);
    await publish(client, state, record);
    return;
  }
  Object.assign(record, {
    model: thread.model, file: thread.file, cursor: thread.cursor, phase: 'sending',
    marker: 'CODEX-BRIDGE-RESULT ' + randomBytes(16).toString('hex'),
  });
  delete record.reason;
  state.set(jobKey(record), record);
  const reply = adapter.enqueue(config, prompt(job, record.marker));
  record.phase = reply.queued ? 'CODEX_QUEUED' : 'UNCERTAIN';
  record.nativeId = reply.nativeId;
  if (!reply.queued) record.reason = 'NATIVE_QUEUE_OUTCOME_UNKNOWN';
  state.set(jobKey(record), record);
  await publish(client, state, record);
}

export async function tick(config, state, client, adapter = native) {
  let thread;
  let verified = false;
  try {
    thread = adapter.probe(config);
    verified = Boolean(localHandshake(state, thread, adapter)?.turnId);
  } catch {
    thread = null;
  }
  const ready = verified && config.enableDispatch;
  const heartbeat = await client.heartbeat({
    native_handshake_verified: verified, model: thread?.model ?? null, ready,
  });

  for (const record of state.jobs()) {
    if (heartbeat.active_job_id !== record.job.job_id) {
      state.set(jobKey(record), { ...record, phase: 'done' });
      continue;
    }
    await updatePending(state, client, record, thread, adapter);
  }
  if (ready && heartbeat.ready) {
    const { job } = await client.claim();
    if (job) await startJob(config, state, client, job, adapter);
  }
  return { thread_id: config.threadId, native_handshake_verified: verified, ready: heartbeat.ready };
}
