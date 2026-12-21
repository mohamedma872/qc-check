'use strict';

// Playwright is optional and resolved from the tester's workspace.
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { randomUUID } = require('node:crypto');
const isWeb = p => ['web','mobile-web'].includes(p);
const profiles = { iphone:'iPhone 13', android:'Pixel 5', ipad:'iPad Mini', samsung:'Galaxy S9+' };
const LOCAL = ['localhost','127.0.0.1','[::1]'];
const isLocal = url => url.protocol === 'http:' && LOCAL.includes(url.hostname);
// GA4 item fields in a /g/collect pr1 value (idSKU~nmName~...).
const GA4_ITEM = { id:'item_id', nm:'item_name', br:'item_brand', ca:'item_category', va:'item_variant', pr:'price', qt:'quantity' };

// Test secrets (QC_WEB_*) are typed only where the tester pins it outside the
// repository, in QC_WEB_TRUSTED_HOSTS (comma-separated): an HTTPS host name
// (`uat.example.com`), or a local fixture with its port (`127.0.0.1:8080`).
// A URL or origin changed in qc.web.json by a pull request is not enough, and
// loopback is not trusted for being loopback.
function trustedHost(url, env = process.env) {
  const pinned = String(env.QC_WEB_TRUSTED_HOSTS || '').split(',').map(h => h.trim().toLowerCase()).filter(Boolean);
  if (isLocal(url)) return pinned.includes(url.host.toLowerCase());
  return url.protocol === 'https:' && (pinned.includes(url.hostname.toLowerCase()) || pinned.includes(url.host.toLowerCase()));
}

// qc.config.json and qc.web.json, read once. A browser batch passes the same
// snapshot to every settings() call and saves `raw` as its evidence.
function readWeb(root) {
  const raw = fs.readFileSync(path.join(root,'qc.web.json'), 'utf8');
  return { cfg: JSON.parse(fs.readFileSync(path.join(root,'qc.config.json'))), config: JSON.parse(raw), raw };
}

// Playwright from the tester's workspace first, then from wherever this
// runtime is installed (a qc-check checkout or the app's node_modules).
function loadPlaywright(root) {
  try { return createRequire(path.join(root,'qc.config.json'))('playwright'); }
  catch (err) {
    if (err.code !== 'MODULE_NOT_FOUND') throw err;
    return require('playwright');
  }
}

function settings(root, env, platform, options = {}, snapshot = readWeb(root)) {
  const { cfg, config } = snapshot;
  if (!isWeb(platform) || !['uat','staging','stag','test','dev','local'].includes(env) ||
      cfg.backend?.protectedEnvs?.some(x => x.toLowerCase() === env) || !Object.hasOwn(config.urls, env))
    throw new Error('Configure an unprotected test environment in qc.web.json');
  const url = new URL(config.urls[env]);
  if (url.username || url.password || url.search || url.hash || !(url.protocol === 'https:' || isLocal(url)))
    throw new Error('Use a clean HTTPS test URL or local HTTP fixture');
  // Resource origins: HTTPS only, plain HTTP only for a local fixture.
  // Equivalent spellings (upper-case host, explicit :443) are accepted and
  // stored in their normal form.
  const resourceOrigins = (config.resourceOrigins || []).map(o => {
    let u;
    try { u = new URL(o); } catch { throw new Error('Invalid resource origin in qc.web.json'); }
    if (u.username || u.password || u.search || u.hash || u.pathname !== '/')
      throw new Error('A resource origin is scheme, host and port only: ' + o);
    if (!(u.protocol === 'https:' || isLocal(u)))
      throw new Error('Resource origins must be HTTPS origins (plain HTTP only for localhost): ' + o);
    return u.origin;
  });
  const pw = loadPlaywright(root);
  const mobile = platform === 'mobile-web';
  const device = mobile ? options.device || config.device || 'android' : null;
  if (device && !Object.hasOwn(profiles,device)) throw new Error('Unknown mobile profile');
  const browser = options.browser || config.browser || (['iphone','ipad'].includes(device) ? 'webkit' : 'chromium');
  if (!['chromium','chrome','edge','firefox','webkit'].includes(browser)) throw new Error('Unknown browser');
  const engine = ['chrome','edge'].includes(browser) ? 'chromium' : browser;
  const launch = { headless: true };
  if (browser === 'chrome' || browser === 'edge') launch.channel = browser === 'edge' ? 'msedge' : 'chrome';
  if (browser === 'chromium' && process.env.QC_CHROMIUM_PATH) launch.executablePath = process.env.QC_CHROMIUM_PATH;
  const context = mobile ? {...pw.devices[profiles[device]]} : {viewport: config.viewport || {width:1440,height:900}};
  if (mobile && !context.viewport) throw new Error('Device descriptor unavailable');
  delete context.defaultBrowserType;
  if (engine === 'firefox') delete context.isMobile;
  return { root, config, url, browser, device, platform, engine:pw[engine], context, launch, resourceOrigins, trusted: trustedHost(url) };
}

// Capture object pushes and gtag event calls, retaining only explicitly allowed fields.
// They are GA4's (gtag and the GTM dataLayer feed GA4), so they are recorded as
// sdk 'ga4', the source a funnel step names.
function instrumentation(keys) {
  const layer = window.dataLayer = window.dataLayer || [];
  const push = layer.push;
  layer.push = function (...entries) {
    for (const e of entries) {
      const name = e?.event || (e?.[0] === 'event' && e[1]);
      if (typeof name !== 'string' || !/^[\w.:-]+$/.test(name)) continue;
      const fields = e.event ? {...e.ecommerce, ...e} : e[2] || {};
      // Product fields usually sit in ecommerce.items: a key missing at the
      // top level is taken from the first item that has it.
      const items = Array.isArray(fields.items) ? fields.items.filter(i => i && typeof i === 'object') : [];
      const params = {};
      for (const key of keys) {
        const scalar = v => ['string','number','boolean'].includes(typeof v);
        const value = scalar(fields[key]) ? fields[key] : items.map(i => i[key]).find(scalar);
        if (scalar(value)) params[key] = value;
      }
      window.__qcPending = (window.__qcPending || 0) + 1;
      window.qcCapture({name, params, sdk:'ga4'}).catch(() => {}).finally(() => { window.__qcPending -= 1; });
    }
    return push.apply(this,entries);
  };
}

async function action(page, step, values, locale) {
  const [op, selector, arg, format] = step;
  const el = selector && typeof selector === 'string' ? page.locator(selector) : null;
  switch (op) {
    case 'click': return el.click();
    case 'newTab': {
      const [tab] = await Promise.all([page.waitForEvent('popup'),el.click()]);
      await tab.waitForLoadState('domcontentloaded');
      return tab;
    }
    case 'tap': return el.tap();
    case 'fill': return el.fill(arg);
    case 'fillEnv':
      return el.fill(process.env[arg]);
    case 'press': return el.press(arg);
    case 'select': return el.selectOption(arg);
    case 'label':
      return page.getByLabel(arg,{exact:true}).and(el).waitFor({state:'visible'});
    case 'focus':
      if (!await el.evaluate(node => node === document.activeElement)) throw new Error('Unexpected keyboard focus');
      return;
    case 'direction':
      if (await el.evaluate(node=>getComputedStyle(node).direction) !== arg) throw new Error('Wrong text direction');
      return;
    case 'visible': return el.waitFor({state:'visible'});
    case 'hidden': return el.waitFor({state:'hidden'});
    case 'text': {
      const expected = typeof arg === 'string' ? arg : arg[locale];
      if (!expected) throw new Error('Missing expected text');
      await el.waitFor({state:'visible'});
      if ((await el.innerText()).trim() !== expected) throw new Error('Text differs');
      return;
    }
    case 'read': {
      const [stage,field] = arg.split('.');
      if (![stage,field].every(k => k && /^[\w-]+$/.test(k) && !(k in Object.prototype))) throw new Error('Bad field');
      const raw = (await el.innerText()).trim();
      if (format === 'integer' && !/^-?\d+$/.test(raw)) throw new Error('Expected integer minor units');
      (values[stage] ||= {})[field] = format === 'integer' ? Number(raw) : raw;
      return;
    }
    case 'back': return page.goBack();
    case 'forward': return page.goForward();
    case 'reload': return page.reload();
    case 'viewport': return page.setViewportSize({width:selector,height:arg});
    default: throw new Error('Unknown action');
  }
}

async function execute(settings, dir, row) {
  const { config, url, platform, browser, device, engine, context, launch, trusted } = settings;
  const journey = config.journeys?.[row.id];
  const steps = journey?.[platform] || journey?.steps;
  // When this capture started: a slower, older run never replaces a newer one.
  const data = {key:row.key, values:{}, capturedAt:new Date().toISOString()};
  const blocked = note => ({...data, business:{status:'blocked',note}, ui:{status:'blocked',note}, analytics:{note}});
  if (!Array.isArray(steps) || !steps.length) return blocked('No approved browser actions for this row');
  if (steps.some(([op,,key])=>op==='fillEnv' && (!/^QC_WEB_/.test(key) || !process.env[key])))
    return blocked('Missing configured test input');
  const secrets = steps.some(([op])=>op==='fillEnv');
  if (secrets && !trusted)
    return blocked('Test secrets are typed only on hosts pinned in QC_WEB_TRUSTED_HOSTS: ' + url.host + ' is not');
  if (!steps.some(([op])=>['text','visible','hidden','direction','focus','label'].includes(op)))
    return blocked('Include an explicit expected outcome in the journey');
  const target = new URL((journey.path || '').replaceAll('{locale}',encodeURIComponent(row.locale)),url);
  if (target.origin !== url.origin) return blocked('Journey outside approved origin');
  const prefix = 'browser-' + randomUUID();
  const diagnostics = {platform,browser,device,visual:[],locale:row.locale, steps:[], errors:[], layout:[], requests:[]};
  const evidence = [];
  const events = [];
  // Keep what the browser saw even when the row is blocked early.
  const persist = (note, err) => {
    if (err) diagnostics.errors.push(String(err.name || 'Error') + ': ' + String(err.message || '').split('\n')[0].slice(0, 200));
    const files = [];
    try {
      fs.writeFileSync(path.join(dir, prefix + '.json'), JSON.stringify({...diagnostics, blocked: note}, null, 2));
      files.push(prefix + '.json');
      if (events.length) {
        fs.writeFileSync(path.join(dir, prefix + '.log'), events.map(e=>'QC_EVENT '+JSON.stringify(e)).join('\n'));
        files.push(prefix + '.log');
      }
    } catch { /* the blocked result still stands */ }
    const out = blocked(note);
    out.business.evidence = out.ui.evidence = [...evidence, ...files];
    return out;
  };
  let instance;
  try {
    instance = await engine.launch(launch);
    const ctx = await instance.newContext({...context, locale:row.locale === 'default' ? 'en' : row.locale, serviceWorkers:'block'});
    ctx.setDefaultTimeout(config.timeoutMs || 8000);
    // While test secrets are in use the page may reach only pinned origins: a
    // resource origin added in qc.web.json cannot receive what was typed.
    const reachable = secrets ? settings.resourceOrigins.filter(o => trustedHost(new URL(o))) : settings.resourceOrigins;
    const origins = new Set([url.origin,...reachable]);
    await ctx.route('**/*',route => {
      const request = route.request();
      const origin = new URL(request.url()).origin;
      const allowed = request.isNavigationRequest() ? origin === url.origin : origins.has(origin);
      if (!allowed) diagnostics.errors.push(secrets && settings.resourceOrigins.includes(origin) ? 'Unpinned origin blocked while test secrets are in use' : 'Unapproved origin blocked');
      return allowed ? route.continue() : route.abort();
    });
    // Choose one event stream so the same event is not counted twice.
    const keys = config.eventFields || ['item_id','value','currency','quantity','payment_type','transaction_id'];
    if (config.capture === 'ga4') ctx.on('request', request => {
      const parsed = new URL(request.url());
      if (!origins.has(parsed.origin) || parsed.pathname !== '/g/collect') return;
      const lines = (request.postData() || '').split('\n');
      for (const line of lines) {
        const fields = new URLSearchParams(parsed.search);
        for (const [key,value] of new URLSearchParams(line)) fields.set(key,value);
        if (!fields.has('en')) continue;
        const params = {};
        const item = {};
        for (const part of (fields.get('pr1') || '').split('~')) {
          const name = GA4_ITEM[part.slice(0,2)];
          if (name) item[name] = ['price','quantity'].includes(name) ? Number(part.slice(2)) : part.slice(2);
        }
        for (const key of keys) {
          if (Object.hasOwn(item,key)) params[key] = item[key];
          if (fields.has('ep.'+key)) params[key] = fields.get('ep.'+key);
          if (fields.has('epn.'+key)) params[key] = Number(fields.get('epn.'+key));
        }
        events.push({name:fields.get('en'),params,sdk:'ga4'});
      }
    });
    else {
      await ctx.exposeBinding('qcCapture',({frame},event) => {
        if (frame !== frame.page().mainFrame() || !event || typeof event.name !== 'string' ||
            !/^[\w.:-]+$/.test(event.name)) return;
        const params = Object.fromEntries(keys.filter(k=>['string','number','boolean'].includes(typeof event.params?.[k]))
          .map(k=>[k,event.params[k]]));
        events.push({name:event.name,params,sdk:'ga4'});
      });
      await ctx.addInitScript(instrumentation, keys);
    }
    let page = await ctx.newPage();
    const original = page;
    ctx.on('weberror', () => diagnostics.errors.push('JavaScript exception'));
    ctx.on('console', msg => { if (msg.type() === 'error') diagnostics.errors.push('Console error'); });
    ctx.on('response', r => {
      if (r.status() >= 400) diagnostics.requests.push({type:r.request().resourceType(),status:r.status()});
    });
    ctx.on('requestfailed', r => { if (r.failure()?.errorText !== 'net::ERR_ABORTED') diagnostics.requests.push({type:r.resourceType(),status:'failed'}); });
    const response = await page.goto(target.href,{waitUntil:'domcontentloaded'});
    if (!response || response.status() >= 400) return persist('Test page unavailable (HTTP ' + (response ? response.status() : 'no response') + ')');
    let failure;
    for (const [index, step] of steps.entries()) {
      try {
        if (step[0] === 'originalTab') page = original;
        else {
          const result = await action(page,step,data.values,row.locale);
          if (step[0] === 'newTab') page = result;
        }
        diagnostics.steps.push({index,op:step[0],status:'pass'});
      } catch (err) {
        failure = {index,op:step[0],status:'fail',error:err.name};
        diagnostics.steps.push(failure);
      }
      const layout = await page.evaluate(() => ({
        width: innerWidth, height:innerHeight,
        overflow: document.documentElement.scrollWidth > innerWidth + 1,
        clipped: [...document.querySelectorAll('button,a,input,select')].filter(el => {
          const r = el.getBoundingClientRect();
          return r.width && r.height && r.left < innerWidth && r.right > 0 && (r.left < -1 || r.right > innerWidth+1);
        }).length
      }));
      diagnostics.layout.push(layout);
      const shot = prefix + '-' + index + '.png';
      await page.screenshot({path:path.join(dir,shot),mask:[page.locator('input,textarea,[contenteditable], [data-qc-private]'),...(config.mask || []).map(s=>page.locator(s))]});
      evidence.push(shot);
      if (journey.baselineSteps?.includes(index)) {
        const file = [row.id,platform,browser,device || 'desktop',row.locale,index].join('-').replace(/[^A-Za-z0-9_-]/g,'_') + '.png';
        const baseline = path.join(settings.root,'qc-baselines',file);
        const status = !fs.existsSync(baseline) ? 'missing' :
          fs.readFileSync(baseline).equals(fs.readFileSync(path.join(dir,shot))) ? 'match' : 'different';
        diagnostics.visual.push({file,status});
      }
      if (failure) break;
    }
    diagnostics.timing = await page.evaluate(() => performance.getEntriesByType('navigation').map(n => Math.round(n.domContentLoadedEventEnd)));
    await page.waitForTimeout(config.settleMs ?? 250);
    // Wait, within a bound, for dataLayer events still on their way to Node.
    for (const open of ctx.pages()) {
      await open.waitForFunction(() => !window.__qcPending, null, {timeout: config.drainMs ?? 5000})
        .catch(() => diagnostics.errors.push('Event capture did not finish'));
    }
    const file = prefix + '.json';
    fs.writeFileSync(path.join(dir,file),JSON.stringify(diagnostics,null,2));
    evidence.push(file);
    const visualMissing = diagnostics.visual.some(v=>v.status==='missing');
    const issue = diagnostics.visual.some(v=>v.status==='different') || diagnostics.layout.some(l=>l.overflow || l.clipped) || diagnostics.errors.length || diagnostics.requests.length;
    data.business = {status:failure ? 'fail':'pass',note:failure ? 'Failed step ' + (failure.index+1) : '',evidence};
    data.ui = {status:issue ? 'fail': failure || visualMissing ? 'blocked':'pass',note:issue ? 'Review layout, visual, console and network evidence':visualMissing ? 'Missing approved visual baseline':'',evidence};
    const log = prefix + '.log';
    fs.writeFileSync(path.join(dir,log),events.map(e=>'QC_EVENT '+JSON.stringify(e)).join('\n'));
    data.analytics = failure ? {note:'Incomplete journey'} : {log};
    return data;
  } catch (err) {
    return persist('Browser or fixture unavailable (' + err.name + '). Check installation, URL and profile.', err);
  } finally {
    if (instance) await instance.close();
  }
}
module.exports = {settings,readWeb,execute,isWeb,trustedHost};
