'use strict';
// Commission hold for deposit invoices. All people and data are synthetic.
const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { loadApp } = require('./app-harness');

const TODAY = '2026-12-31';
const HOLD_FIELDS = ['commHold', 'commHoldAt', 'commHoldReleasedAt', 'commHoldReleasedBy'];
// Profit is half the amount and it is paid in full after 10 days, so commission is 5% of the amount.
const invoice = (no, date, amount, extra = {}) => ({
  id: 'id-' + no, invoiceNo: no, invoiceDate: date, customer: 'Customer ' + no, salesman: 'Chris', amount, sst: 0,
  costItems: [{ desc: 'Parts', amount: amount / 2 }], cost: amount / 2,
  payments: [{ date: date.slice(0, 8) + '11', amount }], ...extra,
});
const held = (at, extra) => ({ commHold: true, commHoldAt: at, ...extra });
const RELEASED = { commHold: false, commHoldAt: '2026-10-02', commHoldReleasedAt: '2026-12-05', commHoldReleasedBy: 'Sam' };

let app;
beforeEach(() => { app = loadApp({ today: TODAY }); app.signIn('management', 'Sam'); });

function report(month, salesman = '') {
  app.el('commissionMonth').value = month;
  app.el('commissionSalesmanFilter').value = salesman;
  app.run("switchCommTab('commission')");
  const html = app.el('commissionContent').innerHTML;
  const at = html.indexOf('id="commHeldSection"');
  return {
    html, main: at < 0 ? html : html.slice(0, at), held: at < 0 ? '' : html.slice(at),
    grand: (html.match(/id="commGrandTotal">([^<]*)</) || [])[1],
    count: (html.match(/grand-comm-box">\s*<span[^>]*>(\d+) invoice/) || [])[1],
  };
}
const inv = no => app.get(`state.invoices.find(i => i.invoiceNo === '${no}')`);
const holdOf = i => Object.fromEntries(HOLD_FIELDS.filter(k => k in i).map(k => [k, i[k]]));
// Opens the cost modal, optionally changes the tickbox, and saves.
function saveModal(no, tick) {
  app.run(`openCostModal('id-${no}')`);
  if (tick !== undefined) app.el('fCommHold').checked = tick;
  app.run('saveCostModal()');
  return inv(no);
}

describe('Commission report', () => {
  test('a held invoice is left out of the totals and listed in the Held section', () => {
    app.setInvoices([invoice('A1', '2026-10-01', 1000), invoice('A2', '2026-10-01', 4000, held('2026-10-02'))]);
    const r = report('2026-10');
    assert.equal(r.grand, 'RM 50.00');
    assert.equal(r.count, '1');
    assert.match(r.main, /Chris — 1 invoice\(s\)/);
    assert.doesNotMatch(r.main, />A2</);
    assert.match(r.held, /Held – order not complete — 1 invoice/);
    assert.match(r.held, />A2</);
    assert.match(r.held, /RM 200\.00/);
    assert.doesNotMatch(r.held, />A1</);
  });

  test('without holds there is no Held section and the total is the full one', () => {
    app.setInvoices([invoice('A1', '2026-10-01', 1000), invoice('A2', '2026-10-01', 4000)]);
    const r = report('2026-10');
    assert.equal(r.grand, 'RM 250.00');
    assert.equal(r.count, '2');
    assert.equal(r.held, '');
  });

  test('a month with only held invoices still shows them, and only in their own month', () => {
    app.setInvoices([invoice('A1', '2026-10-01', 1000, held('2026-11-02')), invoice('B1', '2026-11-01', 1000)]);
    const oct = report('2026-10');
    assert.doesNotMatch(oct.html, /No invoices for this period/);
    assert.match(oct.held, />A1</);
    assert.equal(report('2026-11').held, '');
    assert.match(report('2026-09').html, /No invoices for this period/);
  });

  test('a shared held invoice shows each person\'s share, and the agent filter narrows it', () => {
    app.setInvoices([invoice('A1', '2026-10-01', 1000, held('2026-10-02', { commScheme: 'lap' }))]);
    const all = report('2026-10').held;
    for (const [who, amount] of [['Chris', '30.00'], ['Helmi', '10.00'], ['Faris', '10.00']]) {
      assert.match(all, new RegExp(`${who}</td>[\\s\\S]*?RM ${amount}`));
    }
    const one = report('2026-10', 'Helmi').held;
    assert.match(one, /Helmi/);
    assert.doesNotMatch(one, /Chris|Faris/);
    assert.equal(report('2026-10', 'Pat').held, '');
  });

  test('a saved adjustment still counts when the person\'s only invoice is held', () => {
    app.setInvoices([invoice('A1', '2026-10-01', 1000, held('2026-10-02'))]);
    app.run("appSettings.commAdjustments = { '2026-10': { Chris: { advance: { amount: 20 } } } }");
    const r = report('2026-10');
    assert.equal(r.grand, 'RM -20.00');
    assert.equal(r.count, '0');
  });

  test('a released invoice counts in its original month, at the same rate, with a Released tag', () => {
    app.setInvoices([invoice('A1', '2026-10-01', 1000, RELEASED)]);
    const r = report('2026-10');
    assert.equal(r.grand, 'RM 50.00');
    assert.equal(r.held, '');
    assert.match(r.main, /Released 05\/12\/2026/);
    assert.match(report('2026-12').html, /No invoices for this period/);
  });

  test('an invoice that is held again shows no Released tag', () => {
    app.setInvoices([invoice('A1', '2026-10-01', 1000, { ...RELEASED, commHold: true })]);
    assert.doesNotMatch(report('2026-10').html, /Released \d/);
  });

  test('the Summary tab still counts the sales of held invoices', () => {
    app.setInvoices([invoice('A1', '2026-10-01', 1000), invoice('A2', '2026-10-01', 4000, held('2026-10-02'))]);
    report('2026-10');
    app.run("switchCommTab('summary')");
    assert.match(app.el('commissionContent').innerHTML, /Total: RM 5,000\.00/);
  });
});

describe('Tickbox', () => {
  test('only admin and management see it', () => {
    app.setInvoices([invoice('A1', '2026-10-01', 1000)]);
    for (const [role, shown] of [['admin', true], ['management', true], ['account', false], ['salesman', false], ['staff', false]]) {
      app.signIn(role);
      app.run("openCostModal('id-A1')");
      assert.equal(app.el('commHoldSection').style.display, shown ? '' : 'none', role);
      assert.equal(app.el('commShareSection').style.display, shown ? '' : 'none', role);
    }
  });

  test('ticking holds, unticking releases, for management and admin', () => {
    for (const role of ['management', 'admin']) {
      app.signIn(role, 'Sam');
      app.setInvoices([invoice('A1', '2026-10-01', 1000)]);
      assert.deepEqual(holdOf(saveModal('A1', true)), { commHold: true, commHoldAt: TODAY });
      assert.deepEqual(holdOf(saveModal('A1', false)),
        { commHold: false, commHoldAt: TODAY, commHoldReleasedAt: TODAY, commHoldReleasedBy: 'Sam' });
    }
  });

  test('saving without changing it alters nothing', () => {
    app.setInvoices([invoice('A1', '2026-10-01', 1000), invoice('A2', '2026-10-01', 1000, held('2026-10-02')), invoice('A3', '2026-10-01', 1000, RELEASED)]);
    assert.deepEqual(holdOf(saveModal('A1')), {});
    assert.deepEqual(holdOf(saveModal('A2')), held('2026-10-02'));
    assert.deepEqual(holdOf(saveModal('A3')), RELEASED);
  });

  test('an untouched tickbox does not undo a hold set by someone else meanwhile', () => {
    app.setInvoices([invoice('A1', '2026-10-01', 1000)]);
    app.run("openCostModal('id-A1')");
    app.setInvoices([invoice('A1', '2026-10-01', 1000, held('2026-12-30'))]);
    app.run('saveCostModal()');
    assert.deepEqual(holdOf(inv('A1')), held('2026-12-30'));
  });

  test('account, salesman and staff cannot change it, and their save keeps the fields', () => {
    for (const role of ['account', 'salesman', 'staff']) {
      app.signIn(role);
      app.setInvoices([invoice('A1', '2026-10-01', 1000), invoice('A2', '2026-10-01', 1000, held('2026-10-02'))]);
      assert.deepEqual(holdOf(saveModal('A1', true)), {}, role);
      assert.deepEqual(holdOf(saveModal('A2', false)), held('2026-10-02'), role);
      assert.deepEqual(holdOf(saveModal('A2')), held('2026-10-02'), role);
    }
  });

  test('every other way of saving keeps the fields, also in what is sent to the database', () => {
    const original = { ...held('2026-10-02'), commHoldReleasedAt: '2026-09-01', commHoldReleasedBy: 'Sam' };
    const check = (what, role, code) => {
      app.signIn(role);
      app.setInvoices([invoice('A1', '2026-10-01', 1000, original)]);
      app.saved.length = 0;
      app.run(code);
      assert.equal(app.saved.length, 1, `${what} saves`);
      assert.deepEqual(holdOf(JSON.parse(JSON.stringify(app.saved[0])).invoices[0]), original, what);
    };
    check('inline cost', 'management', "saveCostInline('id-A1', '123')");
    check('invoice form', 'account',
      "openInvoiceModal('id-A1'); getSelectedSalesman = () => 'Chris'; document.getElementById('fNotes').value = 'x'; saveInvoice()");
    check('salesman comment', 'salesman', "state.invoices[0].comments = [{ text: 'hi' }]; persistComments(state.invoices[0])");
    check('staff comment', 'staff', "state.invoices[0].comments = [{ text: 'hi' }]; persistComments(state.invoices[0])");
    check('bulk sharing', 'management', `document.getElementById('bulkTagScheme').value = 'lap';
      document.querySelectorAll = () => [{ dataset: { id: 'id-A1' } }]; applyBulkCommTag(); document.querySelectorAll = () => []`);
    check('shared trip', 'management', `state.invoices.push(${JSON.stringify(invoice('B1', '2026-10-01', 500))});
      openCostModal('id-B1'); document.getElementById('tripEnabled').checked = true;
      tripInvShares = { 'id-B1': { amount: 10, ratio: .5 }, 'id-A1': { amount: 10, ratio: .5 } };
      document.querySelectorAll = q => q === '.trip-inv-cb:checked' ? [{ dataset: { id: 'id-A1' } }] : [];
      saveCostModal(); document.querySelectorAll = () => []; document.getElementById('tripEnabled').checked = false`);
    assert.ok(inv('A1').costItems.some(i => i.tripId), 'the shared trip reached the held invoice');
  });
});

describe('Invoice list', () => {
  test('badge and filter are for admin and management', () => {
    app.setInvoices([invoice('A1', '2026-10-01', 1000), invoice('A2', '2026-10-01', 1000, held('2026-10-02'))]);
    app.run('renderList()');
    assert.equal(app.el('invoiceList').innerHTML.match(/comm-held-badge/g).length, 1);
    app.run('toggleCommHeldFilter()');
    assert.deepEqual(app.get('getFilteredInvoices().map(i => i.invoiceNo)'), ['A2']);
    app.signIn('account');
    app.run('renderList()');
    assert.doesNotMatch(app.el('invoiceList').innerHTML, /comm-held-badge/);
    assert.equal(app.get('getFilteredInvoices().length'), 2);
  });
});

describe('All held', () => {
  const openHeld = () => { app.run("switchCommTab('held')"); return app.el('commissionContent').innerHTML; };

  test('lists every held invoice of every month, oldest invoice first', () => {
    app.setInvoices([
      invoice('N3', '2026-11-01', 1000, held('2026-11-02')), invoice('N1', '2025-08-01', 1000, held('2025-08-15')),
      invoice('X1', '2026-01-01', 1000), invoice('X2', '2026-01-01', 1000, RELEASED),
      invoice('N2', '2026-03-01', 1000, held(undefined)),
    ]);
    app.el('commissionSalesmanFilter').value = '';
    const html = openHeld();
    assert.deepEqual([...html.matchAll(/title="Go to invoice">([^<]*)</g)].map(m => m[1]), ['N1', 'N2', 'N3']);
    // Months held: 15 Aug 2025, invoice date 1 Mar 2026 (no commHoldAt) and 2 Nov 2026, up to 31 Dec 2026.
    assert.deepEqual([...html.matchAll(/<td class="c">([^<]*)</g)].map(m => m[1]), ['16', '9', '1']);
    assert.match(html, /RM 50\.00/);
  });

  test('months held are whole calendar months', () => {
    for (const [from, today, months] of [
      ['2026-10-15', '2026-10-15', 0], ['2026-10-15', '2026-11-14', 0], ['2026-10-15', '2026-11-15', 1],
      ['2025-12-31', '2026-12-30', 11], ['2025-12-31', '2026-12-31', 12], ['2026-01-31', '2026-02-28', 1],
      ['2026-12-31', '2026-12-01', 0],
    ]) {
      assert.equal(app.get(`monthsHeld({ commHoldAt: '${from}', invoiceDate: '2020-01-01' }, '${today}')`), months, `${from} to ${today}`);
    }
    assert.equal(app.get("monthsHeld({ invoiceDate: '2026-10-01' }, '2026-12-31')"), 2);
    assert.equal(app.get("monthsHeld({}, '2026-12-31')"), null);
  });

  test('is closed to every other role', () => {
    app.setInvoices([invoice('N1', '2026-10-01', 1000, held('2026-10-02'))]);
    for (const role of ['account', 'salesman', 'staff']) {
      app.signIn(role);
      assert.doesNotMatch(openHeld(), /allHeldTable/, role);
      assert.equal(app.el('commTabHeld').style.display, 'none', role);
      app.run("commTab = 'held'; renderCommission()");
      assert.equal(app.el('commissionContent').innerHTML, '', role);
    }
  });
});
