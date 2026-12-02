import { execFileSync } from 'node:child_process';
import { closeSync, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { id } from '../shared/binding.mjs';

const SCAN_BYTES = 1024 * 1024;

function windowsSystemPath(...parts) {
  return join(process.env.SystemRoot ?? 'C:/Windows', 'System32', ...parts);
}

export function windowsPowerShell() {
  return windowsSystemPath('WindowsPowerShell', 'v1.0', 'powershell.exe');
}

export function windowsSid() {
  if (process.platform !== 'win32') throw new Error('The native agent requires Windows.');
  const csv = execFileSync(windowsSystemPath('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], {
    encoding: 'utf8', windowsHide: true, timeout: 5000,
  });
  const sid = csv.match(/"(S-1-[0-9-]+)"/)?.[1];
  if (!sid) throw new Error('Could not read the current Windows SID.');
  return sid;
}

export function realPath(value) {
  let result = realpathSync.native(value);
  if (result.startsWith('\\\\?\\UNC\\')) result = '\\\\' + result.slice(8);
  if (result.startsWith('\\\\?\\')) result = result.slice(4);
  return result;
}

function pathKey(value) {
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

function nativeHome() {
  return realPath(process.env.CODEX_HOME || join(homedir(), '.codex'));
}

function readRegistry(directory, query) {
  const db = new DatabaseSync(join(directory, 'state_5.sqlite'), { readOnly: true, timeout: 1500 });
  try {
    return query(db);
  } finally {
    db.close();
  }
}

export function discoverThreads(project) {
  const root = realPath(project);
  return readRegistry(nativeHome(), (db) => {
    const threads = [];
    for (const row of db.prepare('SELECT id, cwd, model FROM threads WHERE archived=0 ORDER BY updated_at DESC').iterate()) {
      let sameProject;
      try {
        sameProject = pathKey(realPath(row.cwd)) === pathKey(root);
      } catch {
        continue;
      }
      if (sameProject) threads.push({ thread_id: row.id, model: row.model });
      if (threads.length === 20) break;
    }
    return { project_root: root, threads };
  });
}

function fileIdentity(stat) {
  return [stat.dev, stat.ino, stat.birthtimeNs].join(':');
}

export function snapshot(path) {
  const fd = openSync(path, 'r');
  try {
    const stat = fstatSync(fd, { bigint: true });
    return { offset: Number(stat.size), file: fileIdentity(stat), turn: null, discard: false };
  } finally {
    closeSync(fd);
  }
}

function sessionIdentity(path) {
  const fd = openSync(path, 'r');
  try {
    const head = Buffer.alloc(SCAN_BYTES);
    const size = readSync(fd, head, 0, head.length, 0);
    const newline = head.subarray(0, size).indexOf(10);
    if (newline === -1) throw new Error('Codex session header is incomplete.');
    const entry = JSON.parse(head.toString('utf8', 0, newline));
    if (entry.type !== 'session_meta') throw new Error('Unexpected Codex session format.');
    return entry.payload?.id ?? entry.payload?.session_id;
  } finally {
    closeSync(fd);
  }
}

export function verifyThread(config) {
  if (windowsSid() !== config.windowsUserSid) throw new Error('Windows SID differs from agent.json.');
  const codexHome = nativeHome();
  if (pathKey(codexHome) !== pathKey(realPath(config.codexHome))) {
    throw new Error('The running account and CLI use a different Codex state directory.');
  }

  const row = readRegistry(codexHome, (db) =>
    db.prepare('SELECT cwd, rollout_path, model FROM threads WHERE id=? AND archived=0').get(config.threadId));
  if (!row || !row.rollout_path) throw new Error('The bound active thread has no local session record.');
  if (pathKey(realPath(row.cwd)) !== pathKey(realPath(config.projectRoot))) {
    throw new Error('Thread project root differs from agent.json.');
  }
  if (!config.allowedModels.includes(row.model)) throw new Error('Current thread model is outside allowedModels.');
  const file = realPath(row.rollout_path);
  const within = relative(realPath(join(codexHome, 'sessions')), file);
  if (!within || within === '..' || within.startsWith('..' + sep) || isAbsolute(within) ||
      !file.toLowerCase().endsWith('.jsonl') || sessionIdentity(file) !== config.threadId) {
    throw new Error('The session JSONL does not belong to the bound thread.');
  }
  return { model: row.model, file, cursor: snapshot(file) };
}

function matchingText(text, marker, exact) {
  if (typeof text !== 'string') return null;
  const reply = text.trimEnd();
  if (exact) return reply === marker ? reply : null;
  if (reply.slice(reply.lastIndexOf('\n') + 1) !== marker) return null;
  if (reply.length <= 12_000) return reply;
  const suffix = '\n[receipt truncated]\n' + marker;
  return reply.slice(0, 12_000 - suffix.length).toWellFormed() + suffix;
}

function observe(entry, next, marker, exact) {
  const p = entry?.payload;
  if (!p) return null;
  if (entry.type === 'event_msg' && p.type === 'task_started' && id.safeParse(p.turn_id).success) {
    next.turn = { id: p.turn_id, candidate: null };
  }
  if (!next.turn) return null;
  if (entry.type === 'response_item' && p.type === 'message' && p.role === 'assistant' && p.phase === 'final_answer') {
    const text = Array.isArray(p.content)
      ? p.content.filter((item) => item?.type === 'output_text').map((item) => item.text).join('\n')
      : '';
    next.turn.candidate = matchingText(text, marker, exact);
  }
  if (entry.type !== 'event_msg' || p.turn_id !== next.turn.id) return null;
  if (p.type === 'task_complete') {
    const confirmed = typeof p.last_agent_message !== 'string' || matchingText(p.last_agent_message, marker, exact);
    const result = confirmed ? next.turn.candidate : null;
    next.turn = null;
    if (result) return { turnId: p.turn_id, result };
  }
  if (p.type === 'turn_aborted') next.turn = null;
  return null;
}

export function scanHistory(path, cursor, marker, exact = false) {
  const fd = openSync(path, 'r');
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (fileIdentity(stat) !== cursor.file || stat.size < BigInt(cursor.offset)) {
      throw new Error('Bound history was replaced or truncated.');
    }
    const next = structuredClone(cursor);
    const buffer = Buffer.allocUnsafe(SCAN_BYTES);
    const size = readSync(fd, buffer, 0, buffer.length, cursor.offset);
    const bytes = buffer.subarray(0, size);
    let start = 0;
    for (let end = bytes.indexOf(10); end >= 0; end = bytes.indexOf(10, start)) {
      const lineStart = start;
      start = end + 1;
      next.offset = cursor.offset + start;
      if (next.discard) {
        next.discard = false;
        continue;
      }
      let entry;
      try {
        entry = JSON.parse(bytes.toString('utf8', lineStart, end));
      } catch {
        continue;
      }
      const found = observe(entry, next, marker, exact);
      if (found) return { cursor: next, found };
    }
    if (!start && (size === buffer.length || next.discard)) {
      next.discard = true;
      next.offset = cursor.offset + size;
    }
    return { cursor: next, found: null };
  } finally {
    closeSync(fd);
  }
}

export function enqueue(config, message) {
  try {
    const output = execFileSync(config.codexExecutable,
      ['queue', '--thread', config.threadId, '--message=' + message], {
        cwd: config.projectRoot, encoding: 'utf8', timeout: 20_000, windowsHide: true, maxBuffer: 64 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    const nativeId = output.trim().match(/\b(?:queue|message)[ _-]id[:= ]+([A-Za-z0-9._-]{1,80})(?:\s|$)/i)?.[1];
    return { queued: true, nativeId: nativeId ?? null };
  } catch {
    return { queued: false, nativeId: null };
  }
}
