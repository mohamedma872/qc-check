'use strict';

// Builds and devices for a UAT batch run by testers, often from a plain
// folder with no app repository: find the phones and emulators that are
// connected, install a build file on them, and prove that every device runs
// the build qc.uat.json names before a batch starts.
//
//   node qc/uat.js devices [--save] [--android <serial>] [--ios <udid>]
//   node qc/uat.js install [--android <file.apk>] [--ios <file.ipa|file.app>] [--device <id>]
//   node qc/uat.js builds  [--json]
//
// Android uses adb. iOS uses xcrun: devicectl for a real iPhone or iPad, and
// simctl for a simulator (a simulator takes an .app, a phone an .ipa signed
// for it). A TestFlight or Play test build is installed by hand from the store
// app, then `builds` checks its version.
//
// Every shell call goes through `exec`, so the logic is tested without devices.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

function defaultExec(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: opts.timeout || 120000 });
  if (r.error) return { code: 127, out: '', err: r.error.code === 'ENOENT' ? `${cmd} not found` : r.error.message };
  return { code: r.status === null ? 1 : r.status, out: String(r.stdout || ''), err: String(r.stderr || '') };
}

// ------------------------------------------------------------------ devices

// `adb devices -l` -> [{ serial, state, model }].
function parseAdbList(text) {
  return String(text || '').split('\n')
    .map(l => l.trim())
    .filter(l => l && !/^List of devices/.test(l) && !l.startsWith('*'))
    .map(l => {
      const [serial, state] = l.split(/\s+/);
      const model = (/\bmodel:(\S+)/.exec(l) || [])[1] || '';
      return { serial, state: state || 'unknown', model: model.replace(/_/g, ' ') };
    })
    .filter(d => d.serial);
}

function androidDevices(exec) {
  const r = exec('adb', ['devices', '-l']);
  if (r.code !== 0) return { devices: [], note: r.code === 127 ? 'adb is not installed' : `adb devices failed: ${r.err.trim()}` };
  const devices = parseAdbList(r.out).map(d => {
    const dev = { platform: 'android', id: d.serial, name: d.model || d.serial, state: d.state, kind: /^emulator-/.test(d.serial) ? 'emulator' : 'device', os: '' };
    if (d.state === 'device') {
      const v = exec('adb', ['-s', d.serial, 'shell', 'getprop', 'ro.build.version.release']);
      if (v.code === 0) dev.os = `Android ${v.out.trim()}`;
    }
    return dev;
  });
  return { devices };
}

// devicectl's JSON, before and after Xcode 27's `properties` block.
function parseDevicectl(text) {
  let list = [];
  try { list = ((JSON.parse(text).result || {}).devices) || []; } catch (_) { return []; }
  const out = [];
  for (const d of list) {
    const p = d.properties || {};
    const hw = p.hardware || d.hardwareProperties || {};
    const st = p.state || {};
    const conn = p.connection || d.connectionProperties || {};
    const dp = d.deviceProperties || {};
    if (hw.reality && hw.reality !== 'physical') continue;
    if (hw.platform && !/^(iOS|iPadOS)$/.test(hw.platform)) continue;
    const udid = hw.udid || d.identifier;
    if (!udid) continue;
    const connected = conn.state === 'connected' || conn.tunnelState === 'connected';
    out.push({
      platform: 'ios', id: udid, name: st.name || dp.name || hw.marketingName || udid, kind: 'device',
      state: connected ? 'device' : 'offline', os: (st.osVersionNumber || dp.osVersionNumber) ? `iOS ${st.osVersionNumber || dp.osVersionNumber}` : '',
    });
  }
  return out;
}

// `simctl list devices booted --json` -> booted simulators.
function parseSimctl(text) {
  let data = {};
  try { data = JSON.parse(text); } catch (_) { return []; }
  const out = [];
  for (const runtime of Object.keys(data.devices || {})) {
    const ver = (/iOS-(\d+)-(\d+)/.exec(runtime) || []).slice(1).join('.');
    for (const d of data.devices[runtime] || []) {
      if (d.state !== 'Booted') continue;
      out.push({ platform: 'ios', id: d.udid, name: d.name, kind: 'simulator', state: 'device', os: ver ? `iOS ${ver}` : '' });
    }
  }
  return out;
}

function iosDevices(exec, platform = process.platform) {
  if (platform !== 'darwin') return { devices: [], note: 'iOS needs a Mac with Xcode' };
  const tmp = path.join(os.tmpdir(), `qc-devicectl-${process.pid}.json`);
  const real = exec('xcrun', ['devicectl', 'list', 'devices', '--quiet', '--json-output', tmp]);
  let devices = [];
  if (real.code === 0) {
    try { devices = parseDevicectl(fs.readFileSync(tmp, 'utf8')); } catch (_) { devices = []; }
  }
  fs.rmSync(tmp, { force: true });
  const sims = exec('xcrun', ['simctl', 'list', 'devices', 'booted', '--json']);
  if (sims.code === 0) devices = devices.concat(parseSimctl(sims.out));
  return { devices, note: real.code === 127 ? 'Xcode command line tools are not installed' : '' };
}

function listDevices({ exec = defaultExec, platform = process.platform } = {}) {
  const a = androidDevices(exec);
  const i = iosDevices(exec, platform);
  return { devices: a.devices.concat(i.devices), notes: [a.note, i.note].filter(Boolean) };
}

function formatDevices(list) {
  const lines = [];
  if (!list.devices.length) lines.push('No phones, emulators or simulators are connected.');
  for (const d of list.devices) {
    const ready = d.state === 'device' ? 'ready' : d.state;
    lines.push(`  ${d.platform.padEnd(8)} ${d.kind.padEnd(10)} ${d.name}${d.os ? `, ${d.os}` : ''}  id ${d.id}  (${ready})`);
  }
  for (const n of list.notes) lines.push(`  note: ${n}`);
  return lines.join('\n');
}

// The device profiles a batch drives, from what is connected. One phone per
// platform is taken as is; with several, the caller names the one to use.
function chooseDevices(list, pick = {}) {
  const ready = list.devices.filter(d => d.state === 'device');
  const out = {};
  const problems = [];
  for (const platform of ['android', 'ios']) {
    const mine = ready.filter(d => d.platform === platform);
    let d = null;
    if (pick[platform]) {
      d = mine.find(x => x.id === pick[platform]);
      if (!d) problems.push(`${platform} ${pick[platform]} is not connected and ready`);
    } else if (mine.length === 1) {
      d = mine[0];
    } else if (mine.length > 1) {
      problems.push(`${mine.length} ${platform} devices are connected: name one with --${platform} <id> (${mine.map(x => x.id).join(', ')})`);
    }
    if (d) out[platform] = d;
  }
  return { chosen: out, problems };
}

// Write the chosen devices into qc.config.json, leaving everything else alone.
function saveDevices(configFile, chosen) {
  const cfg = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  cfg.devices = cfg.devices || {};
  const saved = [];
  if (chosen.android) {
    const a = cfg.devices.android = cfg.devices.android || {};
    a.enabled = true;
    a.udid = chosen.android.id;
    a.deviceName = chosen.android.name;
    if (chosen.android.kind === 'device') a.avd = '';
    saved.push(`android: ${chosen.android.name} (${chosen.android.id})`);
  }
  if (chosen.ios) {
    const i = cfg.devices.ios = cfg.devices.ios || {};
    i.enabled = true;
    i.udid = chosen.ios.id;
    i.deviceName = chosen.ios.name;
    i.realDevice = chosen.ios.kind === 'device';
    saved.push(`ios: ${chosen.ios.name} (${chosen.ios.id})${i.realDevice ? ', real device' : ', simulator'}`);
  }
  fs.writeFileSync(configFile, `${JSON.stringify(cfg, null, 2)}\n`);
  return saved;
}

// ------------------------------------------------------------------- builds

// The app ids of the flavor under test.
function appIds(cfg) {
  const app = cfg.app || {};
  const flavor = process.env.QC_FLAVOR || app.defaultFlavor;
  const fl = (app.flavors || {})[flavor] || {};
  return { flavor, androidPackage: fl.androidPackage || '', iosBundleId: fl.iosBundleId || '' };
}

// What qc.uat.json says the build is, as text: "2.14.0 build 210",
// "TestFlight 2.14.0 (210)". A version is x.y or x.y.z; the build number is
// the number after "build", in brackets, or after a plus sign.
function expectedFrom(text) {
  const s = String(text || '');
  const version = (/(\d+\.\d+(?:\.\d+)?)/.exec(s) || [])[1] || '';
  const build = (/(?:\bbuild\s*#?\s*|\(|\+)(\d+)\)?/i.exec(s) || [])[1] || '';
  return { version, build, text: s };
}

// Does the installed version match? Unknown expectations never pass: a
// batch without a named build has nothing to accept against.
function compareVersion(installed, expected) {
  if (!installed || !installed.installed) return { ok: false, why: 'the app is not installed' };
  if (!expected.version) return { ok: false, why: 'qc.uat.json names no version for this platform (builds)' };
  if (installed.version !== expected.version) return { ok: false, why: `installed ${installed.version || '?'}, expected ${expected.version}` };
  if (expected.build && installed.build && installed.build !== expected.build) {
    return { ok: false, why: `installed build ${installed.build}, expected ${expected.build}` };
  }
  return { ok: true, why: `${installed.version}${installed.build ? ` (${installed.build})` : ''}` };
}

function androidVersion(exec, serial, pkg) {
  const r = exec('adb', ['-s', serial, 'shell', 'dumpsys', 'package', pkg]);
  const s = r.out || '';
  if (r.code !== 0 || !s.includes(`Package [${pkg}]`)) return { installed: false };
  return {
    installed: true,
    version: (/versionName=(\S+)/.exec(s) || [])[1] || '',
    build: (/versionCode=(\d+)/.exec(s) || [])[1] || '',
  };
}

function iosVersion(exec, d, bundleId) {
  if (d.kind === 'simulator') {
    const c = exec('xcrun', ['simctl', 'get_app_container', d.id, bundleId]);
    if (c.code !== 0) return { installed: false };
    const plist = path.join(c.out.trim(), 'Info.plist');
    const read = key => { const r = exec('plutil', ['-extract', key, 'raw', plist]); return r.code === 0 ? r.out.trim() : ''; };
    return { installed: true, version: read('CFBundleShortVersionString'), build: read('CFBundleVersion') };
  }
  const tmp = path.join(os.tmpdir(), `qc-apps-${process.pid}.json`);
  const r = exec('xcrun', ['devicectl', 'device', 'info', 'apps', '--device', d.id, '--bundle-id', bundleId, '--quiet', '--json-output', tmp]);
  let app = null;
  if (r.code === 0) {
    try { app = (((JSON.parse(fs.readFileSync(tmp, 'utf8')).result || {}).apps) || [])[0] || null; } catch (_) { app = null; }
  }
  fs.rmSync(tmp, { force: true });
  if (!app) return { installed: false };
  return { installed: true, version: String(app.version || ''), build: String(app.bundleVersion || '') };
}

function installedVersion(exec, d, ids) {
  if (d.platform === 'android') return ids.androidPackage ? androidVersion(exec, d.id, ids.androidPackage) : { installed: false, missingId: true };
  return ids.iosBundleId ? iosVersion(exec, d, ids.iosBundleId) : { installed: false, missingId: true };
}

// Each ready device, the version it runs and whether that is the UAT build.
function checkBuilds({ cfg, uat, list, exec = defaultExec }) {
  const ids = appIds(cfg);
  const builds = (uat && uat.builds) || {};
  const rows = [];
  const chosen = (cfg && cfg.devices) || {};
  for (const d of list.devices.filter(x => x.state === 'device')) {
    const expected = expectedFrom(builds[d.platform]);
    const got = installedVersion(exec, d, ids);
    const verdict = got.missingId
      ? { ok: false, why: `set the ${d.platform === 'android' ? 'Android package' : 'iOS bundle'} id in qc.config.json (app.flavors.${ids.flavor || '<flavor>'})` }
      : compareVersion(got, expected);
    // `used`: this is the device qc.config.json drives for its platform. Left
    // out when the config names none, so every connected device counts.
    const pinned = chosen[d.platform] && chosen[d.platform].udid;
    rows.push({ platform: d.platform, device: d.name, id: d.id, kind: d.kind, os: d.os, ...(pinned ? { used: pinned === d.id } : {}), installed: got.installed ? `${got.version}${got.build ? ` (${got.build})` : ''}` : '', expected: expected.text, ok: verdict.ok, why: verdict.why });
  }
  return { checkedAt: new Date().toISOString(), ok: rows.length > 0 && rows.every(r => r.ok), rows };
}

function formatBuilds(result) {
  if (!result.rows.length) return 'NOT READY: no phone, emulator or simulator is connected and ready (node qc/uat.js devices)';
  const lines = result.rows.map(r => `  ${r.ok ? 'ok  ' : 'WRONG'} ${r.platform.padEnd(8)} ${r.device}: ${r.why}${!r.ok && r.expected ? ` (qc.uat.json: ${r.expected})` : ''}`);
  lines.unshift(result.ok ? 'OK: every connected device runs the UAT build' : 'NOT READY: a device does not run the UAT build');
  return lines.join('\n');
}

// Install a build file on the matching connected devices.
function installBuild({ files, list, only, exec = defaultExec }) {
  const results = [];
  const ready = list.devices.filter(d => d.state === 'device' && (!only || d.id === only));
  for (const [platform, file] of Object.entries(files)) {
    if (!file) continue;
    const abs = path.resolve(file);
    if (!fs.existsSync(abs)) { results.push({ platform, ok: false, why: `${file} not found` }); continue; }
    const targets = ready.filter(d => d.platform === platform);
    if (!targets.length) { results.push({ platform, ok: false, why: `no ${platform} device is connected and ready` }); continue; }
    for (const d of targets) results.push(installOne(exec, d, abs));
  }
  return results;
}

function installOne(exec, d, file) {
  const base = { platform: d.platform, device: d.name, id: d.id, file: path.basename(file) };
  let r;
  if (d.platform === 'android') {
    if (!/\.apk$/i.test(file)) return { ...base, ok: false, why: 'an Android device takes an .apk file (an .aab only goes through the Play Store)' };
    r = exec('adb', ['-s', d.id, 'install', '-r', file], { timeout: 600000 });
    const text = `${r.out}\n${r.err}`;
    if (r.code !== 0 || /Failure \[|failed to install/i.test(text)) {
      const reason = (/(INSTALL_FAILED_[A-Z_]+|INSTALL_PARSE_FAILED_[A-Z_]+)/.exec(text) || [])[1] || text.trim().split('\n').pop();
      const hint = /VERSION_DOWNGRADE/.test(reason) ? ': a newer build is installed; uninstall it first (this deletes the app data)'
        : /UPDATE_INCOMPATIBLE/.test(reason) ? ': the installed app is signed with another key; uninstall it first (this deletes the app data)' : '';
      return { ...base, ok: false, why: `${reason}${hint}` };
    }
    return { ...base, ok: true, why: 'installed' };
  }
  if (d.kind === 'simulator') {
    if (!/\.app\/?$/i.test(file)) return { ...base, ok: false, why: 'a simulator takes an .app built for the simulator, not an .ipa' };
    r = exec('xcrun', ['simctl', 'install', d.id, file], { timeout: 600000 });
  } else {
    if (!/\.ipa$/i.test(file)) return { ...base, ok: false, why: 'an iPhone takes an .ipa signed for that device (ad hoc, development or enterprise); TestFlight builds are installed from the TestFlight app' };
    r = exec('xcrun', ['devicectl', 'device', 'install', 'app', '--device', d.id, file], { timeout: 600000 });
  }
  if (r.code !== 0) return { ...base, ok: false, why: (r.err || r.out).trim().split('\n').slice(-1)[0] || `exit ${r.code}` };
  return { ...base, ok: true, why: 'installed' };
}

module.exports = {
  defaultExec, parseAdbList, parseDevicectl, parseSimctl, listDevices, formatDevices, chooseDevices, saveDevices,
  appIds, expectedFrom, compareVersion, installedVersion, checkBuilds, formatBuilds, installBuild,
};
