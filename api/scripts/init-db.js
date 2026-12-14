// Creates the quote register tables in the database named by SQL_CONNECTION_STRING.
// Safe to run more than once.
//   npm run db:init
// Reads SQL_CONNECTION_STRING from the environment, or from local.settings.json.
const fs = require('fs');
const path = require('path');
const sql = require('mssql');

function connectionString(name = 'SQL_CONNECTION_STRING') {
  if (process.env[name]) return process.env[name];
  const f = path.join(__dirname, '..', 'local.settings.json');
  if (fs.existsSync(f)) {
    const v = JSON.parse(fs.readFileSync(f, 'utf8')).Values?.[name];
    if (v) return v;
  }
  throw new Error(`${name} is not set (environment or api/local.settings.json)`);
}

async function applySchema(pool) {
  const text = fs.readFileSync(path.join(__dirname, '..', 'sql', 'schema.sql'), 'utf8');
  await pool.request().batch(text);
}

module.exports = { connectionString, applySchema };

if (require.main === module) {
  (async () => {
    const pool = await new sql.ConnectionPool({ ...sql.ConnectionPool.parseConnectionString(connectionString()), connectionTimeout: 60000 }).connect();
    await applySchema(pool);
    const r = await pool.request().query("SELECT name FROM sys.tables WHERE name IN ('Quote', 'QuoteCounter') ORDER BY name");
    console.log('Tables ready:', r.recordset.map(t => t.name).join(', '));
    await pool.close();
  })().catch(e => { console.error(e.message); process.exit(1); });
}
