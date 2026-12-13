'use strict';

// Shared helpers for every qc-check subcommand.
// No dependencies: this runs before anything is installed.

const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { execFileSync, spawnSync } = require('child_process');

const PKG_ROOT = path.resolve(__dirname, '..');
const CONFIG_FILE = 'qc.config.json';
const RUNTIME_DIR = 'qc';

// ------------------------------------------------------------------ output

function info(msg = '') {
  process.stdout.write(`${msg}\n`);
}

function warn(msg) {
  process.stderr.write(`WARN: ${msg}\n`);
}

function fail(msg, code = 1) {
  process.stderr.write(`qc-check: ${msg}\n`);
  process.exit(code);
}

function heading(msg) {
  info('');
  info(msg);
  info('-'.repeat(msg.length));
}

// ------------------------------------------------------------------- args

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--') {
      out._.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith('--')) {
      const [key, ...parts] = a.slice(2).split('=');
      const inline = parts.length ? parts.join('=') : undefined;
      if (inline !== undefined) {
        out[key] = inline;
        continue;
      }
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        out[key] = next;
        i += 1;
      } else {
        out[key] = true;
      }
    } else {
      out._.push(a);
    }
  }
  return out;
}

// ------------------------------------------------------------- host repo

// The host repo is --dir, or the nearest ancestor holding qc.config.json,
// or the git root, or cwd.
function findHost(args = {}) {
  if (args.dir) return path.resolve(String(args.dir));

  let dir = process.cwd();
  for (;;) {
    if (fs.existsSync(path.join(dir, CONFIG_FILE))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  try {
    const root = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (root) return root;
  } catch (_) {
    /* not a git repo */
  }

  return process.cwd();
}

function configPath(host) {
  return path.join(host, CONFIG_FILE);
}

function readConfig(host, { required = false } = {}) {
  const p = configPath(host);
  if (!fs.existsSync(p)) {
    if (required) {
      fail(`no ${CONFIG_FILE} found at ${host}.\n  Run \`qc-check setup\` to create one.`);
    }
    return null;
  }
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (err) {
    fail(`${CONFIG_FILE} is not valid JSON: ${err.message}`);
    return null;
  }
}

function writeConfig(host, cfg) {
  fs.writeFileSync(configPath(host), `${JSON.stringify(cfg, null, 2)}\n`);
}

function reportsDirOf(host, cfg) {
  const rel = (cfg && cfg.project && cfg.project.reportsDir) || 'qc-reports';
  return path.join(host, rel);
}

function credentialsPathOf(host, cfg) {
  return path.join(host, (cfg && cfg.credentialsFile) || 'qc.credentials.js');
}

// ------------------------------------------------------------------ files

function copyFile(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
  try {
    const mode = fs.statSync(from).mode;
    if (mode & 0o111) fs.chmodSync(to, mode);
  } catch (_) {
    /* best effort */
  }
}

function copyDir(from, to) {
  if (!fs.existsSync(from)) return 0;
  let n = 0;
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, entry.name);
    const dst = path.join(to, entry.name);
    if (entry.isDirectory()) n += copyDir(src, dst);
    else {
      copyFile(src, dst);
      n += 1;
    }
  }
  return n;
}

function appendGitignore(host, lines) {
  const p = path.join(host, '.gitignore');
  const existing = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
  const have = existing.split(/\r?\n/);
  const missing = lines.filter((l) => !have.includes(l));
  if (missing.length === 0) return [];
  const sep = existing === '' || existing.endsWith('\n') ? '' : '\n';
  fs.writeFileSync(
    p,
    `${existing}${sep}\n# qc-check: evidence and credentials stay local\n${missing.join('\n')}\n`,
  );
  return missing;
}

// ------------------------------------------------------------- interaction

function isInteractive() {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

// Ask a question and resolve to the trimmed answer, or fallback when the
// session is not interactive.
function ask(question, fallback = '') {
  if (!isInteractive()) return Promise.resolve(fallback);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(String(answer).trim());
    });
  });
}

async function askWithDefault(label, def) {
  const shown = def ? ` [${def}]` : '';
  const answer = await ask(`  ${label}${shown}: `, '');
  return answer === '' ? def : answer;
}

async function confirm(label, def = true) {
  const hint = def ? 'Y/n' : 'y/N';
  const answer = await ask(`  ${label} (${hint}): `, '');
  if (answer === '') return def;
  return /^y(es)?$/i.test(answer);
}

// Ask for a secret without echoing it. Each keystroke prints an asterisk so
// the user can see input is being received, and the value is never logged.
function askSecret(question) {
  if (!isInteractive()) return Promise.resolve('');
  return new Promise((resolve) => {
    const stdin = process.stdin;
    process.stdout.write(question);
    let value = '';
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n' || ch === '\u0004') {
          stdin.setRawMode(wasRaw);
          stdin.pause();
          stdin.removeListener('data', onData);
          process.stdout.write('\n');
          resolve(value);
          return;
        }
        if (ch === '\u0003') {
          // Ctrl-C: restore the terminal before leaving.
          stdin.setRawMode(wasRaw);
          process.stdout.write('\n');
          process.exit(130);
        }
        if (ch === '\u007f' || ch === '\b') {
          if (value.length) {
            value = value.slice(0, -1);
            process.stdout.write('\b \b');
          }
          continue;
        }
        value += ch;
        process.stdout.write('*');
      }
    };
    stdin.on('data', onData);
  });
}

// ------------------------------------------------------------------ tools

// Is a command available on PATH?
function which(cmd) {
  const res = spawnSync(process.platform === 'win32' ? 'where' : 'which', [cmd], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (res.status !== 0) return null;
  return String(res.stdout || '').split('\n')[0].trim() || null;
}

// Run a command and capture output without throwing.
function tryExec(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...opts,
  });
  return {
    ok: res.status === 0,
    status: res.status,
    stdout: String(res.stdout || '').trim(),
    stderr: String(res.stderr || '').trim(),
  };
}

function listAvds() {
  if (!which('emulator')) return [];
  const res = tryExec('emulator', ['-list-avds']);
  if (!res.ok) return [];
  return res.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
}

function listIosSimulators() {
  if (process.platform !== 'darwin' || !which('xcrun')) return [];
  const res = tryExec('xcrun', ['simctl', 'list', 'devices', 'available', '--json']);
  if (!res.ok) return [];
  try {
    const parsed = JSON.parse(res.stdout);
    const out = [];
    for (const runtime of Object.keys(parsed.devices || {})) {
      for (const d of parsed.devices[runtime] || []) {
        if (d.isAvailable !== false && d.name) out.push({ name: d.name, udid: d.udid });
      }
    }
    return out;
  } catch (_) {
    return [];
  }
}

// Physical iPhones/iPads known to CoreDevice, the layer Xcode 27's Device Hub
// is built on. devicectl also lists simulators there; simctl stays the source
// for those. Reads the `properties` block first and the pre-Xcode 27 fields
// second, so it works on both.
function listIosRealDevices() {
  if (process.platform !== 'darwin' || !which('xcrun')) return [];
  const res = tryExec('xcrun', ['devicectl', 'list', 'devices', '--quiet', '--json-output', '-']);
  if (!res.ok) return [];
  try {
    const devices = (JSON.parse(res.stdout).result || {}).devices || [];
    const out = [];
    for (const d of devices) {
      const p = d.properties || {};
      const hw = p.hardware || d.hardwareProperties || {};
      const st = p.state || {};
      const conn = p.connection || d.connectionProperties || {};
      if (hw.reality && hw.reality !== 'physical') continue;
      if (hw.platform && hw.platform !== 'iOS') continue;
      const udid = hw.udid || d.identifier;
      if (!udid) continue;
      out.push({
        name: st.name || (d.deviceProperties || {}).name || hw.marketingName || udid,
        udid,
        model: hw.marketingName || '',
        connected: conn.state === 'connected' || conn.tunnelState === 'connected',
      });
    }
    return out;
  } catch (_) {
    return [];
  }
}

// Something answering on the port is not enough: any process can squat it.
// A real Appium server reports its build version in /status.
function appiumReachable(host, port) {
  const res = tryExec('curl', ['-s', '-m', '2', `http://${host}:${port}/status`]);
  if (!res.ok) return false;
  try {
    const v = JSON.parse(res.stdout).value || {};
    return Boolean(v.ready !== false && v.build && v.build.version);
  } catch (_) {
    return false;
  }
}

// Distinguish "nothing listening" from "something else listening", because the
// fix for each is different.
function appiumStatus(host, port) {
  const res = tryExec('curl', ['-s', '-m', '2', `http://${host}:${port}/status`]);
  if (!res.ok || !res.stdout) return { state: 'none' };
  try {
    const v = JSON.parse(res.stdout).value || {};
    if (v.build && v.build.version) return { state: 'appium', version: v.build.version };
  } catch (_) {
    /* not JSON */
  }
  return { state: 'impostor' };
}

// ------------------------------------------------------------------ misc

function deepMerge(base, over) {
  if (Array.isArray(over)) return over.slice();
  if (over && typeof over === 'object' && base && typeof base === 'object' && !Array.isArray(base)) {
    const out = { ...base };
    for (const k of Object.keys(over)) out[k] = deepMerge(base[k], over[k]);
    return out;
  }
  return over === undefined ? base : over;
}

function pkgVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'package.json'), 'utf8')).version;
  } catch (_) {
    return '0.0.0';
  }
}

module.exports = {
  PKG_ROOT,
  CONFIG_FILE,
  RUNTIME_DIR,
  info,
  warn,
  fail,
  heading,
  parseArgs,
  findHost,
  configPath,
  readConfig,
  writeConfig,
  reportsDirOf,
  credentialsPathOf,
  copyFile,
  copyDir,
  appendGitignore,
  isInteractive,
  ask,
  askWithDefault,
  confirm,
  askSecret,
  which,
  tryExec,
  listAvds,
  listIosSimulators,
  listIosRealDevices,
  appiumReachable,
  appiumStatus,
  deepMerge,
  pkgVersion,
  homedir: os.homedir,
};
