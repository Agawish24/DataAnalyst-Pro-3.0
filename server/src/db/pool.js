const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.NODE_ENV === 'production'
    ? { rejectUnauthorized: true }
    : { rejectUnauthorized: false },
  max: 20,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 2000,
});

// Apply statement_timeout to every connection to prevent runaway queries
pool.on('connect', (client) => {
  client.query("SET statement_timeout = '10s'").catch((e) => {
    console.error('Failed to set statement_timeout:', e.message);
  });
});

pool.on('error', (err) => {
  console.error('Unexpected error on idle client', err);
});

module.exports = pool;
