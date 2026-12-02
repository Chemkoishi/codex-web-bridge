import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { httpsOrigin, id, modelList, threadId } from '../shared/binding.mjs';

const configSchema = z.strictObject({
  origin: httpsOrigin,
  deviceId: id,
  threadId,
  allowedModels: modelList,
  windowsUserSid: z.string().regex(/^S-1-(?:\d+-)*\d+$/),
  projectRoot: z.string().refine(isAbsolute),
  codexHome: z.string().refine(isAbsolute),
  codexExecutable: z.string().refine((file) => isAbsolute(file) && file.toLowerCase().endsWith('.exe')),
  stateDirectory: z.string().min(1),
  enableDispatch: z.boolean(),
});

export function readConfig(filename) {
  const file = resolve(filename);
  const data = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  const parsed = configSchema.safeParse(data);
  if (!parsed.success) {
    throw new Error('Invalid agent config fields: ' + parsed.error.issues.map((issue) => issue.path.join('.')).join(', '));
  }
  const config = parsed.data;
  return { ...config, stateDirectory: resolve(dirname(file), config.stateDirectory) };
}

export function withState(config, operation) {
  mkdirSync(config.stateDirectory, { recursive: true });
  const lock = new DatabaseSync(join(config.stateDirectory, 'agent.lock.sqlite'));
  let db;
  return (async () => {
    try {
      try {
        lock.exec('BEGIN EXCLUSIVE');
      } catch {
        throw new Error('Another process is already using this agent state directory.');
      }
      db = new DatabaseSync(join(config.stateDirectory, 'agent.sqlite'));
      db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; ' +
        'CREATE TABLE IF NOT EXISTS records (name TEXT PRIMARY KEY, value TEXT NOT NULL);');
      const read = db.prepare('SELECT value FROM records WHERE name=?');
      const write = db.prepare('INSERT INTO records VALUES (?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value');
      const local = {
        get(name) {
          const row = read.get(name);
          return row ? JSON.parse(row.value) : null;
        },
        set(name, value) {
          write.run(name, JSON.stringify(value));
        },
        jobs() {
          return db.prepare("SELECT value FROM records WHERE name LIKE 'job/%'").all()
            .map((row) => JSON.parse(row.value)).filter((job) => job.phase !== 'done');
        },
      };
      const binding = createHash('sha256').update(JSON.stringify([
        config.origin, config.deviceId, config.threadId, config.windowsUserSid, config.projectRoot,
        config.codexHome, config.codexExecutable, [...config.allowedModels].sort(),
      ])).digest('hex');
      const existing = local.get('binding');
      if (existing && existing !== binding) {
        throw new Error('This state directory belongs to another configuration. Choose a new stateDirectory and handshake.');
      }
      local.set('binding', binding);
      return await operation(local);
    } finally {
      db?.close();
      lock.close();
    }
  })();
}
