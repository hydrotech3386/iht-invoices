'use strict';
// Runs the script of index.html in a sandbox with a minimal stand-in for the page, so the
// app's own functions can be tested without a browser. Nothing is contacted: firebase is
// absent and what the app would save is collected in `saved`.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function element() {
  const classes = new Set();
  const el = {
    value: '', innerHTML: '', textContent: '', checked: false, disabled: false, style: {}, dataset: {}, options: [],
    classList: {
      add: c => classes.add(c), remove: c => classes.delete(c), contains: c => classes.has(c),
      toggle: (c, on = !classes.has(c)) => { classes[on ? 'add' : 'delete'](c); return on; },
    },
    addEventListener() {}, setAttribute() {}, removeAttribute() {}, appendChild() {}, focus() {}, blur() {},
    querySelector: () => element.shared, querySelectorAll: () => [],
  };
  return el;
}
element.shared = element();

// today: 'YYYY-MM-DD', the date the app sees as today.
function loadApp({ today, html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8') } = {}) {
  const script = html.match(/<script>\r?\n([\s\S]*?)\r?\ninit\(\);\r?\n<\/script>/)[1];
  const els = {};
  const store = {};
  const saved = [];
  class FixedDate extends Date {
    constructor(...a) { if (a.length) super(...a); else super(today + 'T10:00:00'); }
  }
  const storage = { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); }, removeItem: k => { delete store[k]; } };
  const ctx = vm.createContext({
    console, Date: today ? FixedDate : Date, URLSearchParams, setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    localStorage: storage, sessionStorage: storage, location: { hostname: 'localhost', search: '' }, navigator: { userAgent: '' },
    alert() {}, confirm: () => true, addEventListener() {}, innerWidth: 1200,
    document: {
      getElementById: id => (els[id] = els[id] || element()), querySelector: () => null, querySelectorAll: () => [],
      createElement: element, addEventListener() {}, body: element(),
    },
  });
  ctx.window = ctx;
  vm.runInContext(script, ctx, { filename: 'index.html' });
  ctx.__save = async v => { saved.push(v); };
  vm.runInContext('fbReady = true; fbRef = { set: __save }; logNotification = notifyRoles = notifySalesman = () => {};', ctx);
  const run = code => vm.runInContext(code, ctx);
  return {
    run, saved, el: id => ctx.document.getElementById(id),
    // Values cross the sandbox as JSON so they compare as ordinary objects.
    get: code => { const j = run(`JSON.stringify(${code})`); return j === undefined ? undefined : JSON.parse(j); },
    signIn: (role, name = 'Test ' + role) => run(`session = ${JSON.stringify({ uid: 'uid-' + role, role, name, salesman: role === 'salesman' ? 'Chris' : undefined })}`),
    setInvoices: invs => run(`state.invoices = ${JSON.stringify(invs)}; state.salesmen = ['Chris', 'Pat'];`),
  };
}
module.exports = { loadApp };
