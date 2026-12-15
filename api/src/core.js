// Quote register logic. Storage: Azure SQL Database (see ../sql/schema.sql).
//   dbo.Quote         one row per quote revision, PK (QuoteKey, Rev); the quote itself
//                     (builder state + computed summary) is JSON in the Doc column
//   dbo.QuoteCounter  last quote number issued per entity prefix and financial year
// Every function takes `db`, an open mssql ConnectionPool.

const sql = require('mssql');

const PREFIX = { BCT: 'BCT', SDC: '3SD' };
const EDITABLE = ['DRAFT', 'REJECTED'];
const DUPLICATE_KEY = [2627, 2601];

// Columns for list views: everything except the (large) Doc
const COLS = 'QuoteKey, Rev, Number, Status, Entity, Customer, Value, OwnerEmail, OwnerName, CreatedAt, UpdatedAt, SubmittedAt, DecidedBy, DecidedAt, Note, Issues';

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

// Indian financial year (April–March), e.g. "26-27"
function finYear(d = new Date()) {
  const y = d.getMonth() >= 3 ? d.getFullYear() : d.getFullYear() - 1;
  return `${String(y).slice(2)}-${String(y + 1).slice(2)}`;
}

// Run a parameterised query. `params` is { name: value } or { name: [sqlType, value] }.
async function run(target, text, params = {}) {
  const req = target.request();
  for (const [k, v] of Object.entries(params)) Array.isArray(v) ? req.input(k, v[0], v[1]) : req.input(k, v);
  return req.query(text);
}

const iso = d => (d ? new Date(d).toISOString() : null);

function view(r, withDoc) {
  const v = {
    key: r.QuoteKey, number: r.Number, rev: r.Rev, status: r.Status, entity: r.Entity,
    customer: r.Customer, value: Number(r.Value) || 0, owner: r.OwnerEmail, ownerName: r.OwnerName,
    createdAt: iso(r.CreatedAt), updatedAt: iso(r.UpdatedAt), submittedAt: iso(r.SubmittedAt),
    decidedBy: r.DecidedBy || null, decidedAt: iso(r.DecidedAt), note: r.Note || '',
    issues: r.Issues ? JSON.parse(r.Issues) : []
  };
  if (withDoc) v.doc = r.Doc ? JSON.parse(r.Doc) : null;
  return v;
}

function validateDoc(doc) {
  if (!doc || typeof doc !== 'object' || !doc.state || !doc.summary) throw new HttpError(400, 'Body must be { state, summary }');
  if (!PREFIX[doc.state.ent]) throw new HttpError(400, 'Unknown entity');
  if (!Array.isArray(doc.state.items)) throw new HttpError(400, 'state.items must be an array');
  if (JSON.stringify(doc).length > 900000) throw new HttpError(413, 'Quote too large');
}

// Fields copied out of the doc into their own columns, for listing and searching
function meta(doc) {
  const t = doc.summary.totals || {};
  return {
    customer: String(doc.state.cust?.name || '').slice(0, 200),
    value: [sql.Decimal(18, 2), Number(t.quoteValue) || 0],
    issues: [sql.NVarChar(sql.MAX), JSON.stringify(Array.isArray(doc.summary.issues) ? doc.summary.issues.slice(0, 50) : [])],
    doc: [sql.NVarChar(sql.MAX), JSON.stringify(doc)]
  };
}

const fmt = (pre, fy, v) => ({
  number: `${pre}/Q/${fy}/${String(v).padStart(4, '0')}`,
  key: `${pre}-${fy.replace('-', '')}-${String(v).padStart(4, '0')}`
});

// Takes the next number for the entity and financial year. Must run inside a transaction:
// UPDLOCK + HOLDLOCK keep the counter row (or the gap where it will go) locked until commit,
// so two reps creating quotes at the same moment never get the same number.
async function nextNumber(tx, entity) {
  const pre = PREFIX[entity], fy = finYear();
  const r = await run(tx, `
    DECLARE @v int;
    UPDATE dbo.QuoteCounter WITH (UPDLOCK, HOLDLOCK) SET @v = LastValue = LastValue + 1
      WHERE Prefix = @pre AND FinYear = @fy;
    IF @@ROWCOUNT = 0
    BEGIN
      INSERT dbo.QuoteCounter (Prefix, FinYear, LastValue) VALUES (@pre, @fy, 1);
      SET @v = 1;
    END
    SELECT @v AS v;`, { pre: [sql.VarChar(8), pre], fy: [sql.Char(5), fy] });
  return fmt(pre, fy, r.recordset[0].v);
}

async function getRow(db, key, rev) {
  const r = await run(db, 'SELECT * FROM dbo.Quote WHERE QuoteKey = @key AND Rev = @rev', { key: [sql.VarChar(32), key], rev: [sql.Int, rev] });
  if (!r.recordset.length) throw new HttpError(404, 'Quote not found');
  return r.recordset[0];
}
function canSee(me, r) { return me.approver || r.OwnerEmail === me.email; }
function mustSee(me, r) { if (!canSee(me, r)) throw new HttpError(404, 'Quote not found'); }
function mustApprover(me) { if (!me.approver) throw new HttpError(403, 'Only the approver can do this'); }

// UPDATE that only applies while the quote is still in one of `fromStatuses`.
// If someone else changed it in the meantime, nothing is written and we report a conflict.
async function transition(db, key, rev, fromStatuses, setSql, params) {
  const allowed = fromStatuses.map((_, i) => `@s${i}`).join(', ');
  const statusParams = Object.fromEntries(fromStatuses.map((s, i) => [`s${i}`, [sql.VarChar(12), s]]));
  const r = await run(db, `UPDATE dbo.Quote SET ${setSql}, UpdatedAt = SYSUTCDATETIME()
    WHERE QuoteKey = @key AND Rev = @rev AND Status IN (${allowed})`,
    { key: [sql.VarChar(32), key], rev: [sql.Int, rev], ...statusParams, ...params });
  if (r.rowsAffected[0] !== 1) throw new HttpError(409, 'This quote was changed by someone else. Reload and try again.');
}

// ---------- operations ----------

async function list(db, me) {
  const r = await run(db, `
    SELECT ${COLS} FROM (
      SELECT ${COLS}, ROW_NUMBER() OVER (PARTITION BY QuoteKey ORDER BY Rev DESC) AS rn
      FROM dbo.Quote WHERE @all = 1 OR OwnerEmail = @email
    ) x WHERE rn = 1
    ORDER BY UpdatedAt DESC`, { all: [sql.Bit, me.approver ? 1 : 0], email: [sql.NVarChar(320), me.email] });
  return r.recordset.map(row => view(row));
}

async function create(db, me, doc) {
  validateDoc(doc);
  const m = meta(doc);
  // A deadlock (1205) or a lost race creating the year's first counter row (2627) is
  // harmless here: the transaction rolls back and we simply try again.
  for (let attempt = 1; ; attempt++) {
    try { return await createOnce(db, me, doc, m); }
    catch (e) { if (attempt >= 4 || ![1205, ...DUPLICATE_KEY].includes(e.number)) throw e; }
  }
}

async function createOnce(db, me, doc, m) {
  const tx = new sql.Transaction(db);
  await tx.begin();
  let key;
  try {
    const n = await nextNumber(tx, doc.state.ent);
    key = n.key;
    await run(tx, `
      INSERT dbo.Quote (QuoteKey, Rev, Number, Status, Entity, Customer, Value, OwnerEmail, OwnerName, CreatedAt, UpdatedAt, Issues, Doc)
      VALUES (@key, 0, @number, 'DRAFT', @entity, @customer, @value, @ownerEmail, @ownerName, SYSUTCDATETIME(), SYSUTCDATETIME(), @issues, @doc)`,
      { key: [sql.VarChar(32), n.key], number: [sql.VarChar(40), n.number], entity: [sql.VarChar(8), doc.state.ent],
        customer: m.customer, value: m.value, issues: m.issues, doc: m.doc,
        ownerEmail: [sql.NVarChar(320), me.email], ownerName: [sql.NVarChar(200), String(me.name || me.email).slice(0, 200)] });
    await tx.commit();
  } catch (e) {
    await tx.rollback().catch(() => {});
    throw e;
  }
  return get(db, me, key, 0);
}

async function get(db, me, key, rev) {
  const r = await getRow(db, key, rev); mustSee(me, r); return view(r, true);
}

async function update(db, me, key, rev, doc) {
  validateDoc(doc);
  const r = await getRow(db, key, rev); mustSee(me, r);
  if (!EDITABLE.includes(r.Status)) throw new HttpError(409, `A ${r.Status.toLowerCase()} quote cannot be edited; create a new revision`);
  if (doc.state.ent !== r.Entity) throw new HttpError(400, 'Entity cannot change after the quote number is issued');
  const m = meta(doc);
  await transition(db, key, rev, EDITABLE,
    `Status = 'DRAFT', Customer = @customer, Value = @value, Issues = @issues, Doc = @doc`,
    { customer: m.customer, value: m.value, issues: m.issues, doc: m.doc });
  return get(db, me, key, rev);
}

async function submit(db, me, key, rev) {
  const r = await getRow(db, key, rev); mustSee(me, r);
  if (!EDITABLE.includes(r.Status)) throw new HttpError(409, 'Only a draft can be submitted');
  if (!String(r.Customer || '').trim()) throw new HttpError(400, 'Add the customer before submitting');
  await transition(db, key, rev, EDITABLE, `Status = 'SUBMITTED', SubmittedAt = SYSUTCDATETIME(), Note = N''`, {});
  return get(db, me, key, rev);
}

async function decide(db, me, key, rev, approve, note) {
  mustApprover(me);
  const r = await getRow(db, key, rev);
  if (r.Status !== 'SUBMITTED') throw new HttpError(409, 'Only a submitted quote can be approved or rejected');
  if (!approve && !String(note || '').trim()) throw new HttpError(400, 'Give a reason when rejecting');
  await transition(db, key, rev, ['SUBMITTED'],
    'Status = @status, DecidedBy = @by, DecidedAt = SYSUTCDATETIME(), Note = @note',
    { status: [sql.VarChar(12), approve ? 'APPROVED' : 'REJECTED'],
      by: [sql.NVarChar(200), String(me.name || me.email).slice(0, 200)],
      note: [sql.NVarChar(1000), String(note || '').slice(0, 1000)] });
  return get(db, me, key, rev);
}

async function revise(db, me, key, rev) {
  const r = await getRow(db, key, rev); mustSee(me, r);
  if (r.Status !== 'APPROVED') throw new HttpError(409, 'Only an approved quote needs a new revision; edit drafts directly');
  const doc = JSON.parse(r.Doc); doc.state.rev = rev + 1;
  const m = meta(doc);
  try {
    await run(db, `
      INSERT dbo.Quote (QuoteKey, Rev, Number, Status, Entity, Customer, Value, OwnerEmail, OwnerName, CreatedAt, UpdatedAt, Issues, Doc)
      VALUES (@key, @rev, @number, 'DRAFT', @entity, @customer, @value, @ownerEmail, @ownerName, SYSUTCDATETIME(), SYSUTCDATETIME(), @issues, @doc)`,
      { key: [sql.VarChar(32), key], rev: [sql.Int, rev + 1], number: [sql.VarChar(40), r.Number], entity: [sql.VarChar(8), r.Entity],
        customer: m.customer, value: m.value, issues: m.issues, doc: m.doc,
        ownerEmail: [sql.NVarChar(320), r.OwnerEmail], ownerName: [sql.NVarChar(200), r.OwnerName] });
  } catch (e) {
    if (DUPLICATE_KEY.includes(e.number)) throw new HttpError(409, `Revision R${rev + 1} already exists`);
    throw e;
  }
  return get(db, me, key, rev + 1);
}

async function exportAll(db, me) {
  mustApprover(me);
  const r = await run(db, 'SELECT * FROM dbo.Quote ORDER BY Number, Rev');
  return r.recordset.map(row => view(row, true));
}

// ---------- approvers ----------
// Approvers = the emails in the APPROVER_EMAILS setting (passed in as `envEmails`, the fallback,
// only changeable in the Azure portal) + the emails in dbo.Approver (managed in the app).
// There must always be at least one approver.

const APPROVER_DDL = `IF OBJECT_ID('dbo.Approver', 'U') IS NULL
CREATE TABLE dbo.Approver (
  Email   nvarchar(320) NOT NULL CONSTRAINT PK_Approver PRIMARY KEY,
  AddedBy nvarchar(320) NOT NULL,
  AddedAt datetime2(3)  NOT NULL CONSTRAINT DF_Approver_AddedAt DEFAULT SYSUTCDATETIME()
);`;
const INVALID_OBJECT = 208;
const EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;
const normEmail = e => String(e || '').trim().toLowerCase();
const envList = envEmails => [...new Set((envEmails || []).map(normEmail).filter(Boolean))];

// Runs fn; if dbo.Approver doesn't exist yet (database set up before this feature), creates it and retries once.
async function withApproverTable(db, fn) {
  try { return await fn(); }
  catch (e) { if (e.number !== INVALID_OBJECT) throw e; await db.request().batch(APPROVER_DDL); return fn(); }
}

// Is this email an approver added in the app? (The settings list is checked by the caller.)
async function isApprover(db, email) {
  try {
    const r = await run(db, 'SELECT 1 AS x FROM dbo.Approver WHERE Email = @e', { e: [sql.NVarChar(320), normEmail(email)] });
    return r.recordset.length > 0;
  } catch (e) { if (e.number === INVALID_OBJECT) return false; throw e; }
}

async function listApprovers(db, me, envEmails) {
  mustApprover(me);
  const env = envList(envEmails);
  const r = await withApproverTable(db, () => run(db, 'SELECT Email, AddedBy, AddedAt FROM dbo.Approver ORDER BY Email'));
  const out = env.map(email => ({ email, source: 'settings' }));
  for (const row of r.recordset) {
    const email = normEmail(row.Email);
    if (!env.includes(email)) out.push({ email, source: 'app', addedBy: row.AddedBy, addedAt: iso(row.AddedAt) });
  }
  return out;
}

async function addApprover(db, me, envEmails, email) {
  mustApprover(me);
  const e = normEmail(email);
  if (e.length > 320 || !EMAIL_RE.test(e)) throw new HttpError(400, 'Enter a valid email address');
  if (envList(envEmails).includes(e)) throw new HttpError(409, `${e} is already an approver (set in APPROVER_EMAILS)`);
  try {
    await withApproverTable(db, () => run(db, 'INSERT dbo.Approver (Email, AddedBy) VALUES (@e, @by)',
      { e: [sql.NVarChar(320), e], by: [sql.NVarChar(320), me.email] }));
  } catch (x) {
    if (DUPLICATE_KEY.includes(x.number)) throw new HttpError(409, `${e} is already an approver`);
    throw x;
  }
  return listApprovers(db, me, envEmails);
}

async function removeApprover(db, me, envEmails, email) {
  mustApprover(me);
  const e = normEmail(email), env = envList(envEmails);
  if (env.includes(e)) throw new HttpError(409, `${e} is set in APPROVER_EMAILS in the Azure portal and can only be removed there`);
  for (let attempt = 1; ; attempt++) {
    try { await removeOnce(db, env, e); break; }
    catch (x) { if (attempt >= 4 || x.number !== 1205) throw x; }  // deadlock victim: harmless, try again
  }
  return listApprovers(db, me, envEmails);
}

async function removeOnce(db, env, e) {
  await withApproverTable(db, async () => {
    // UPDLOCK + HOLDLOCK lock every approver row until commit, so two approvers removing
    // each other at the same moment can't leave nobody: the second one waits, then sees the first removal.
    const tx = new sql.Transaction(db);
    await tx.begin();
    try {
      const r = await run(tx, 'SELECT Email FROM dbo.Approver WITH (UPDLOCK, HOLDLOCK)');
      const stored = r.recordset.map(x => normEmail(x.Email));
      if (!stored.includes(e)) throw new HttpError(404, `${e} is not an approver`);
      if (new Set([...env, ...stored]).size <= 1) throw new HttpError(409, 'There must always be at least one approver. Add another approver first.');
      await run(tx, 'DELETE dbo.Approver WHERE Email = @e', { e: [sql.NVarChar(320), e] });
      await tx.commit();
    } catch (x) {
      await tx.rollback().catch(() => {});
      throw x;
    }
  });
}

module.exports = { HttpError, finYear, list, create, get, update, submit, decide, revise, exportAll, isApprover, listApprovers, addApprover, removeApprover };
