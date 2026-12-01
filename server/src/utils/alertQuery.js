const parseSafeAlertQuery = (sql) => {
  if (typeof sql !== 'string' || sql.length > 500) return null;
  const match = sql.match(/^\s*SELECT\s+(COUNT|SUM|AVG|MIN|MAX)\s*\(\s*(\*|"?[A-Za-z_][A-Za-z0-9_]*"?)\s*(?:::\s*numeric)?\s*\)\s+FROM\s+dataset\s*;?\s*$/i);
  if (!match) return null;
  const aggregate = match[1].toUpperCase();
  const rawColumn = match[2];
  if (rawColumn === '*') {
    if (aggregate !== 'COUNT') return null;
    return { aggregate, column: '*' };
  }
  return { aggregate, column: rawColumn.replace(/^"|"$/g, '') };
};

module.exports = { parseSafeAlertQuery };
