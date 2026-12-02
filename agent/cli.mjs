import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { keyFormat } from '../shared/binding.mjs';
import { discoverThreads, verifyThread, windowsPowerShell, windowsSid } from './native.mjs';
import { agentClient, handshake, tick } from './runner.mjs';
import { readConfig, withState } from './state.mjs';

const commands = ['sid', 'discover', 'inspect', 'import-key', 'handshake', 'run', 'once'];
const keyScript = fileURLToPath(new URL('./device-key.ps1', import.meta.url));
const output = (data) => console.log(JSON.stringify(data));

function deviceKey(config, action) {
  try {
    const access = action === 'Import' ? [] : ['-NonInteractive'];
    const value = execFileSync(windowsPowerShell(), [
      '-NoLogo', '-NoProfile', ...access, '-File', keyScript, '-Action', action,
      '-SecretFile', join(config.stateDirectory, 'agent-key.dpapi'),
    ], action === 'Import'
      ? { stdio: 'inherit' }
      : { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, encoding: 'utf8', timeout: 10_000 });
    if (action === 'Read' && !keyFormat.test(value)) throw new Error();
    return value;
  } catch {
    throw new Error('Device key operation failed. Run import-key under the configured account and check the PowerShell output.');
  }
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      config: { type: 'string', default: 'agent.json' }, project: { type: 'string' },
      send: { type: 'boolean' }, renew: { type: 'boolean' },
    },
  });
  const [mode] = positionals;
  if (positionals.length !== 1 || !commands.includes(mode)) {
    throw new Error('Usage: npm run agent -- <sid|discover|inspect|import-key|handshake|run|once> [--config agent.json]');
  }
  if ((values.send || values.renew) && (mode !== 'handshake' || (values.renew && !values.send))) {
    throw new Error('Use --send (and optionally --renew) with handshake.');
  }
  const sid = windowsSid();
  if (mode === 'sid') {
    console.log(sid);
    return;
  }
  if (mode === 'discover') {
    if (!values.project) throw new Error('Use discover --project <path>.');
    output(discoverThreads(values.project));
    return;
  }
  const config = readConfig(values.config);
  if (sid !== config.windowsUserSid) throw new Error('The current Windows user differs from windowsUserSid.');
  if (mode === 'inspect') {
    const thread = verifyThread(config);
    output({ thread_id: config.threadId, model: thread.model, project_root: config.projectRoot });
    return;
  }

  await withState(config, async (state) => {
    if (mode === 'import-key') {
      deviceKey(config, 'Import');
      return;
    }
    if (mode === 'handshake') {
      output(handshake(config, state, values));
      return;
    }
    const client = agentClient(config, deviceKey(config, 'Read'));
    if (mode === 'once') {
      output(await tick(config, state, client));
      return;
    }

    const controller = new AbortController();
    const stop = () => controller.abort();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    let previous;
    try {
      while (!controller.signal.aborted) {
        try {
          const current = JSON.stringify(await tick(config, state, client));
          if (current !== previous) console.log(current);
          previous = current;
        } catch (error) {
          const message = 'Agent cycle paused: ' + error.message;
          if (message !== previous) console.error(message);
          previous = message;
        }
        await setTimeout(5000, undefined, { signal: controller.signal }).catch((error) => {
          if (error.name !== 'AbortError') throw error;
        });
      }
    } finally {
      process.removeListener('SIGINT', stop);
      process.removeListener('SIGTERM', stop);
    }
  });
}

await main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
