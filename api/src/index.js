const { app } = require('@azure/functions');
const sql = require('mssql');
const core = require('./core');

// One connection pool per Functions instance, opened on first use.
// Azure SQL serverless (and the free offer) pauses when idle; the first connection after a
// pause can take up to a minute while the database resumes, hence the long timeout and retry.
let poolPromise = null;
function db() {
  if (!poolPromise) {
    const conn = process.env.SQL_CONNECTION_STRING;
    if (!conn) throw new Error('SQL_CONNECTION_STRING is not set');
    poolPromise = connect(conn).catch(e => { poolPromise = null; throw e; });
  }
  return poolPromise;
}
async function connect(conn, attempts = 3) {
  for (let i = 1; ; i++) {
    const cfg = sql.ConnectionPool.parseConnectionString(conn);
    const pool = new sql.ConnectionPool({
      ...cfg,
      connectionTimeout: Math.max(cfg.connectionTimeout || 0, 60000),
      requestTimeout: Math.max(cfg.requestTimeout || 0, 30000)
    });
    try {
      await pool.connect();
      pool.on('error', () => { poolPromise = null; });
      return pool;
    } catch (e) {
      if (i >= attempts) throw e;
      await new Promise(r => setTimeout(r, 5000));
    }
  }
}

// Static Web Apps puts the signed-in user in this header. Requests without it never
// reach the API because staticwebapp.config.json requires sign-in for /api/*.
function identity(req) {
  const raw = req.headers.get('x-ms-client-principal');
  if (!raw) throw new core.HttpError(401, 'Not signed in');
  const p = JSON.parse(Buffer.from(raw, 'base64').toString('utf8'));
  const email = String(p.userDetails || '').toLowerCase();
  if (!email) throw new core.HttpError(401, 'Not signed in');
  const name = (p.claims || []).find(c => c.typ === 'name')?.val || email;
  return { email, name, roles: p.userRoles || [] };
}

// Fallback approvers from the APPROVER_EMAILS setting. Approvers added in the app are in dbo.Approver.
const envApprovers = () => String(process.env.APPROVER_EMAILS || '').toLowerCase().split(/[,;\s]+/).filter(Boolean);

async function principal({ email, name, roles }, pool) {
  const approver = envApprovers().includes(email) || roles.includes('approver') || await core.isApprover(pool, email);
  return { email, name, approver };
}

function handler(fn) {
  return async (req, ctx) => {
    try {
      const id = identity(req); // rejects unsigned requests before touching the database
      const pool = await db();
      const me = await principal(id, pool);
      const body = ['POST', 'PUT'].includes(req.method) ? await req.json().catch(() => ({})) : null;
      const out = await fn({ me, req, body, p: req.params, db: pool });
      return { status: 200, jsonBody: out };
    } catch (e) {
      if (e instanceof core.HttpError) return { status: e.status, jsonBody: { error: e.message } };
      ctx.error(e);
      return { status: 500, jsonBody: { error: 'Something went wrong. Try again.' } };
    }
  };
}
const rev = p => { const r = parseInt(p.rev, 10); if (!(r >= 0)) throw new core.HttpError(400, 'Bad revision'); return r; };

app.http('me', { route: 'me', methods: ['GET'], handler: handler(({ me }) => me) });

app.http('quotes', {
  route: 'quotes', methods: ['GET', 'POST'],
  handler: handler(({ me, req, body, db }) => req.method === 'GET' ? core.list(db, me) : core.create(db, me, body))
});

app.http('quote', {
  route: 'quotes/{key}/{rev}', methods: ['GET', 'PUT'],
  handler: handler(({ me, req, body, p, db }) => req.method === 'GET' ? core.get(db, me, p.key, rev(p)) : core.update(db, me, p.key, rev(p), body))
});

app.http('quoteAction', {
  route: 'quotes/{key}/{rev}/{action}', methods: ['POST'],
  handler: handler(({ me, body, p, db }) => {
    const r = rev(p);
    switch (p.action) {
      case 'submit': return core.submit(db, me, p.key, r);
      case 'approve': return core.decide(db, me, p.key, r, true, body?.note);
      case 'reject': return core.decide(db, me, p.key, r, false, body?.note);
      case 'revise': return core.revise(db, me, p.key, r);
      default: throw new core.HttpError(404, 'Unknown action');
    }
  })
});

app.http('export', { route: 'export', methods: ['GET'], handler: handler(({ me, db }) => core.exportAll(db, me)) });

// GET lists approvers, POST { email } adds one, DELETE ?email= removes one. Approvers only.
app.http('approvers', {
  route: 'approvers', methods: ['GET', 'POST', 'DELETE'],
  handler: handler(({ me, req, body, db }) => {
    const env = envApprovers();
    if (req.method === 'POST') return core.addApprover(db, me, env, body?.email);
    if (req.method === 'DELETE') return core.removeApprover(db, me, env, req.query.get('email'));
    return core.listApprovers(db, me, env);
  })
});
