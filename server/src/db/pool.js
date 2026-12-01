const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  // Production TLS must validate server certificates. Configure DATABASE_URL/CA
  // rather than silently disabling certificate verification.
  ssl: process.env.NODE_ENV === 'production' ? true : false,
  max: 20,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
  statement_timeout: 30000,
});

pool.on('error', (err) => {
  console.error('Unexpected error on idle client', err);
});

module.exports = pool;
