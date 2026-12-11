'use strict';

const subprocess = require('node:child_process');
const fs = require('node:fs');
const { userInfo } = require('node:os');

// These values belong to the node protocol. The login environment supplies everything else.
const jobKeys = [
  'MG_TASK_ENVELOPE_PATH', 'RAGFLOW_BASE_URL', 'RAGFLOW_API_KEY', 'RAGFLOW_DATASET_IDS',
  'MG_ASSEMBLY_RUNTIME_NATIVE', 'MG_ASSEMBLY_NATIVE_SKILLS', 'MG_ASSEMBLY_DATASET_IDS',
  'MG_ASSEMBLY_IMAGE', 'MG_ASSEMBLY_IMAGE_PYTHON', 'MG_ASSEMBLY_KAI_FONT',
];
const retiredSchedulerKeys = ['CODEX_HOME','MG_NATIVE_WEB_SEARCH','MG_NATIVE_CODEX_VENDOR','MG_NATIVE_CODEX_MODEL',
  'MG_NATIVE_NETWORK_MODE','MG_NATIVE_NETWORK_NAMESPACE','MG_NATIVE_ALLOWED_DESTINATIONS','MG_NATIVE_LAN_HOSTS'];
// The approved assembled entry point can also set node-owned image budgets immediately before exec.
const budgetKeys = ['MG_ASSEMBLY_IMAGE_MAX_EDGE', 'MG_ASSEMBLY_IMAGE_MAX_PIXELS', 'MG_ASSEMBLY_IMAGE_MAX_SCANLINE_BYTES'];

function splitJobEnvironment(unit) {
  const base = { ...unit };
  let job = {};
  if (base.MG_NODE_JOB_ENVIRONMENT !== undefined) {
    job = JSON.parse(base.MG_NODE_JOB_ENVIRONMENT);
    if (!job || typeof job !== 'object' || Array.isArray(job)) throw new Error('Invalid work order settings.');
  } else if (base.MG_TASK_ENVELOPE_PATH) {
    // A scheduler from before the login-environment upgrade wrote each setting to EnvironmentFile.
    job = { ...base };
    for (const key of [...jobKeys, ...retiredSchedulerKeys, 'MG_ASSEMBLY_DOCKER_HOST']) delete base[key];
  }
  delete base.MG_NODE_JOB_ENVIRONMENT;
  delete base.MG_NODE_LOGIN_ENV_OVERRIDES;
  const settings = {};
  for (const key of jobKeys) {
    if (!Object.hasOwn(job, key)) continue;
    if (typeof job[key] !== 'string') throw new Error('Invalid work order setting ' + key);
    settings[key] = job[key];
  }
  return { base, settings };
}

function assignments(records) {
  const values = Object.create(null);
  for (const record of records) {
    const index = record.indexOf('=');
    if (index > 0) values[record.slice(0, index)] = record.slice(index + 1);
  }
  return values;
}

function loginEnvironment(base, account = userInfo()) {
  const runtime = '/run/user/' + account.uid;
  const seed = { ...base };
  if (fs.existsSync(runtime)) seed.XDG_RUNTIME_DIR = runtime;
  if (fs.existsSync(runtime + '/bus')) {
    // Includes environment.d and values imported into the user's existing systemd session.
    seed.DBUS_SESSION_BUS_ADDRESS = 'unix:path=' + runtime + '/bus';
    try {
      const result = subprocess.execFileSync('/usr/bin/busctl', ['--user', '--json=short', '--timeout=3s', 'get-property',
        'org.freedesktop.systemd1', '/org/freedesktop/systemd1', 'org.freedesktop.systemd1.Manager', 'Environment'], {
        env: seed, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 8 * 1024 * 1024,
      });
      Object.assign(seed, assignments(JSON.parse(result).data));
    } catch {
      // Some accounts have a user bus but no running systemd user manager. Their login shell still supplies the profile.
    }
  }
  Object.assign(seed, { HOME:account.homedir, USER:account.username, LOGNAME:account.username, SHELL:account.shell });
  // A profile may print a welcome message. The first NUL separates it from the exported environment.
  const output = subprocess.execFileSync(account.shell, ['-l', '-c', '/usr/bin/printf "\\0"; exec /usr/bin/env -0'], {
    cwd: account.homedir, env: seed, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 8 * 1024 * 1024,
  });
  const marker = output.indexOf('\0');
  if (marker < 0) throw new Error('The OS account login shell did not return an environment.');
  return assignments(output.slice(marker + 1).split('\0'));
}

function workerEnvironment(login, settings, cwd) {
  const env = { ...login, PWD: cwd };
  // The worker uses its lease and scoped resources. Codex restores the original user values.
  const originals = Object.create(null);
  for (const key of [...jobKeys, ...budgetKeys, 'MG_ASSEMBLY_DOCKER_HOST']) originals[key] = Object.hasOwn(login, key) ? login[key] : null;
  // Only approved sealed commands receive the node's Docker endpoint after login.
  delete env.MG_ASSEMBLY_DOCKER_HOST;
  if (settings.MG_TASK_ENVELOPE_PATH) {
    for (const key of ['MG_TASK_ENVELOPE_PATH','RAGFLOW_BASE_URL','RAGFLOW_API_KEY','RAGFLOW_DATASET_IDS',
      'MG_ASSEMBLY_NATIVE_SKILLS','MG_ASSEMBLY_RUNTIME_NATIVE','MG_ASSEMBLY_DATASET_IDS']) delete env[key];
  }
  return { ...env, ...settings, MG_NODE_LOGIN_ENV_OVERRIDES: JSON.stringify(originals) };
}

if (require.main === module) {
  let env;
  const command = process.argv.slice(2);
  try {
    const { base, settings } = splitJobEnvironment(process.env);
    env = workerEnvironment(loginEnvironment(base), settings, process.cwd());
  } catch {
    // Child-process error objects can include the account's environment dump.
    console.error('Unable to load the worker account login and work order settings.');
    process.exit(1);
  }
  // The child and its descendants belong to the same systemd control group for stop/retry.
  const child = subprocess.spawn('/usr/bin/env', ['--', ...command], { env, stdio:'inherit' });
  child.once('error', () => { process.exitCode = 1; });
  child.once('exit', (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    else process.exitCode = code ?? 1;
  });
}
module.exports = { splitJobEnvironment, loginEnvironment, workerEnvironment };
