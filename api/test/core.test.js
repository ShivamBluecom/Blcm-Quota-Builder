// Runs the register logic against a real Azure SQL database.
// Uses SQL_CONNECTION_STRING_TEST (environment or local.settings.json).
// WARNING: it deletes every row in dbo.Quote and dbo.QuoteCounter, so it refuses to run
// unless the database name contains "test". Never point it at the live database.
const assert = require('assert');
const sql = require('mssql');
const core = require('../src/core');
const { connectionString, applySchema } = require('../scripts/init-db');

const rep = { email: 'rep@co.in', name: 'Rep', approver: false };
const rep2 = { email: 'other@co.in', name: 'Other', approver: false };
const boss = { email: 'boss@co.in', name: 'Boss', approver: true };
const doc = (ent = 'BCT', cust = 'Acme') => ({ state: { ent, cust: { name: cust }, items: [{ id: 1, cat: 'dev', f: { comps: 'x'.repeat(70000) } }] }, summary: { totals: { quoteValue: 1000 }, issues: ['Line 1: margin low'] } });
const rejects = async (p, status) => { try { await p; assert.fail('expected ' + status); } catch (e) { assert.strictEqual(e.status, status, e.message); } };

(async () => {
  const cfg = sql.ConnectionPool.parseConnectionString(connectionString('SQL_CONNECTION_STRING_TEST'));
  if (!/test/i.test(cfg.database || '')) throw new Error(`Refusing to run: database "${cfg.database}" does not look like a test database (name must contain "test")`);
  const db = await new sql.ConnectionPool({ ...cfg, connectionTimeout: 60000 }).connect();
  await applySchema(db);
  await db.request().batch('DELETE dbo.Quote; DELETE dbo.QuoteCounter;');
  const fy = core.finYear();

  const a = await core.create(db, rep, doc());
  assert.strictEqual(a.number, `BCT/Q/${fy}/0001`); assert.strictEqual(a.status, 'DRAFT');
  assert.strictEqual(a.doc.state.items[0].f.comps.length, 70000, 'large payload round-trips');
  assert.strictEqual(a.value, 1000); assert.deepStrictEqual(a.issues, ['Line 1: margin low']);
  const b = await core.create(db, rep, doc('SDC'));
  assert.strictEqual(b.number, `3SD/Q/${fy}/0001`, 'separate series per entity');
  const c = await core.create(db, rep2, doc());
  assert.strictEqual(c.number, `BCT/Q/${fy}/0002`);

  // parallel numbering never repeats
  const many = await Promise.all(Array.from({ length: 6 }, () => core.create(db, rep, doc())));
  assert.strictEqual(new Set(many.map(q => q.number)).size, 6, 'no duplicate numbers under concurrency');

  // visibility
  assert.ok((await core.list(db, rep)).every(q => q.owner === 'rep@co.in'));
  assert.strictEqual((await core.list(db, boss)).length, 9);
  await rejects(core.get(db, rep2, a.key, 0), 404);

  // edit, entity lock, submit
  const d2 = doc('BCT', 'Acme Two'); d2.state.items[0].f.comps = 'short';
  const u = await core.update(db, rep, a.key, 0, d2);
  assert.strictEqual(u.customer, 'Acme Two'); assert.strictEqual(u.doc.state.items[0].f.comps, 'short', 'doc replaced');
  await rejects(core.update(db, rep, a.key, 0, doc('SDC')), 400);
  await core.submit(db, rep, a.key, 0);
  await rejects(core.update(db, rep, a.key, 0, d2), 409);

  // only approver decides; reject needs a reason
  await rejects(core.decide(db, rep, a.key, 0, true), 403);
  await rejects(core.decide(db, boss, a.key, 0, false, ''), 400);
  const r = await core.decide(db, boss, a.key, 0, false, 'Margin too thin');
  assert.strictEqual(r.status, 'REJECTED'); assert.strictEqual(r.note, 'Margin too thin');
  await core.update(db, rep, a.key, 0, d2); await core.submit(db, rep, a.key, 0);
  const ok = await core.decide(db, boss, a.key, 0, true, '');
  assert.strictEqual(ok.status, 'APPROVED'); assert.strictEqual(ok.decidedBy, 'Boss');

  // approved is locked; revise creates R1 once
  await rejects(core.update(db, rep, a.key, 0, d2), 409);
  const r1 = await core.revise(db, rep, a.key, 0);
  assert.strictEqual(r1.rev, 1); assert.strictEqual(r1.status, 'DRAFT'); assert.strictEqual(r1.number, a.number);
  assert.strictEqual(r1.doc.state.rev, 1);
  await rejects(core.revise(db, rep, a.key, 0), 409);
  const l = (await core.list(db, rep)).find(q => q.key === a.key);
  assert.strictEqual(l.rev, 1, 'list shows latest revision');

  await rejects(core.exportAll(db, rep), 403);
  assert.strictEqual((await core.exportAll(db, boss)).length, 10);

  // approvers: settings list (fallback) + managed in the app; only approvers manage; never zero
  await db.request().batch("IF OBJECT_ID('dbo.Approver', 'U') IS NOT NULL DROP TABLE dbo.Approver;");
  const env = ['Boss@co.in'];
  assert.strictEqual(await core.isApprover(db, 'x@co.in'), false, 'missing table reads as no app approvers');
  await rejects(core.listApprovers(db, rep, env), 403);
  await rejects(core.addApprover(db, rep, env, 'x@co.in'), 403);
  let ap = await core.addApprover(db, boss, env, '  New@Co.in ');   // also creates the table
  assert.deepStrictEqual(ap.map(x => [x.email, x.source]), [['boss@co.in', 'settings'], ['new@co.in', 'app']]);
  assert.strictEqual(ap[1].addedBy, 'boss@co.in');
  assert.strictEqual(await core.isApprover(db, 'NEW@co.in'), true);
  await rejects(core.addApprover(db, boss, env, 'new@co.in'), 409);
  await rejects(core.addApprover(db, boss, env, 'boss@co.in'), 409);
  await rejects(core.addApprover(db, boss, env, 'not-an-email'), 400);
  await rejects(core.removeApprover(db, boss, env, 'boss@co.in'), 409);  // settings: portal only
  await rejects(core.removeApprover(db, boss, env, 'nobody@co.in'), 404);
  ap = await core.removeApprover(db, boss, env, 'new@co.in');
  assert.deepStrictEqual(ap.map(x => x.email), ['boss@co.in']);
  assert.strictEqual(await core.isApprover(db, 'new@co.in'), false);
  // with no settings list, the last app approver can't be removed, even by two approvers at once
  await core.addApprover(db, boss, [], 'a@co.in'); await core.addApprover(db, boss, [], 'b@co.in');
  const both = await Promise.allSettled([core.removeApprover(db, boss, [], 'a@co.in'), core.removeApprover(db, boss, [], 'b@co.in')]);
  assert.strictEqual(both.filter(x => x.status === 'fulfilled').length, 1, 'exactly one removal wins');
  assert.strictEqual(both.find(x => x.status === 'rejected').reason.status, 409);
  assert.strictEqual((await core.listApprovers(db, boss, [])).length, 1);

  await db.request().batch('DELETE dbo.Quote; DELETE dbo.QuoteCounter; DELETE dbo.Approver;');
  await db.close();
  console.log('All register tests passed');
})().catch(e => { console.error(e); process.exit(1); });
