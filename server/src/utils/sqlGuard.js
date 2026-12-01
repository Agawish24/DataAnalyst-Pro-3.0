const maskSqlLiterals = (sql) => {
  let masked = '';
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (ch === '-' && next === '-') {
      return { ok: false, error: 'SQL comments are not allowed' };
    }
    if (ch === '/' && next === '*') {
      return { ok: false, error: 'SQL comments are not allowed' };
    }

    if (ch === "'") {
      masked += ' ';
      i++;
      let closed = false;
      while (i < sql.length) {
        if (sql[i] === "'" && sql[i + 1] === "'") { masked += '  '; i += 2; continue; }
        if (sql[i] === "'") { masked += ' '; i++; closed = true; break; }
        masked += sql[i] === '\n' ? '\n' : ' ';
        i++;
      }
      if (!closed) return { ok: false, error: 'Unterminated SQL string literal' };
      continue;
    }

    if (ch === '"') {
      masked += ' ';
      i++;
      let closed = false;
      while (i < sql.length) {
        if (sql[i] === '"' && sql[i + 1] === '"') { masked += '  '; i += 2; continue; }
        if (sql[i] === '"') { masked += ' '; i++; closed = true; break; }
        masked += sql[i] === '\n' ? '\n' : ' ';
        i++;
      }
      if (!closed) return { ok: false, error: 'Unterminated quoted identifier' };
      continue;
    }

    if (ch === '$') {
      const match = sql.slice(i).match(/^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/);
      if (match) {
        const delimiter = match[0];
        const end = sql.indexOf(delimiter, i + delimiter.length);
        if (end < 0) return { ok: false, error: 'Unterminated dollar-quoted string' };
        const literal = sql.slice(i, end + delimiter.length);
        masked += literal.replace(/[^\n]/g, ' ');
        i = end + delimiter.length;
        continue;
      }
    }

    masked += ch;
    i++;
  }
  return { ok: true, masked };
};

const hasTopLevelFromComma = (maskedSql) => {
  const fromMatch = /\bFROM\b/i.exec(maskedSql);
  if (!fromMatch) return false;
  const fromBody = maskedSql.slice(fromMatch.index + fromMatch[0].length);
  let depth = 0;
  for (let i = 0; i < fromBody.length; i++) {
    const ch = fromBody[i];
    if (ch === '(') { depth++; continue; }
    if (ch === ')') { depth = Math.max(0, depth - 1); continue; }
    if (depth !== 0) continue;
    if (ch === ',') return true;
    const tail = fromBody.slice(i);
    if (/^(?:WHERE|GROUP\s+BY|HAVING|ORDER\s+BY|LIMIT|OFFSET|FETCH|UNION|INTERSECT|EXCEPT)\b/i.test(tail)) {
      return false;
    }
  }
  return false;
};

const validateReadOnlySql = (input) => {
  if (typeof input !== 'string' || !input.trim()) return { ok: false, error: 'SQL is required' };
  if (input.length > 10000) return { ok: false, error: 'SQL exceeds the 10000 character limit' };
  if (input.includes('\0')) return { ok: false, error: 'SQL contains a null byte' };

  const scanned = maskSqlLiterals(input);
  if (!scanned.ok) return scanned;
  const masked = scanned.masked;
  const semicolons = [];
  for (let i = 0; i < masked.length; i++) if (masked[i] === ';') semicolons.push(i);
  if (semicolons.length > 1 || (semicolons.length === 1 && masked.slice(semicolons[0] + 1).trim())) {
    return { ok: false, error: 'Only one SQL statement is allowed' };
  }

  const sql = semicolons.length ? input.slice(0, semicolons[0]).trim() : input.trim();
  const normalized = (semicolons.length ? masked.slice(0, semicolons[0]) : masked).trim();
  if (!/^SELECT\b/i.test(normalized)) {
    return { ok: false, error: 'Only SELECT statements are allowed; WITH and other statement types are disabled' };
  }
  const tableRefs = [...masked.matchAll(/\b(?:FROM|JOIN)\s+?/gi)];
  const invalidTableReference = tableRefs.some((match) => {
    let position = match.index + match[0].length;
    while (/\s/.test(input[position] || '')) position++;
    if (input[position] === '"') return true; // quoted table names are intentionally unsupported
    const table = input.slice(position).match(/^([A-Za-z_][A-Za-z0-9_$]*)/);
    if (!table || table[1].toLowerCase() !== 'dataset') return true;
    position += table[1].length;
    while (/\s/.test(input[position] || '')) position++;
    return input[position] === '.'; // disallow schema-qualified references
  });
  if (invalidTableReference ||
      hasTopLevelFromComma(masked)) {
    return { ok: false, error: 'Queries may only read the selected dataset using FROM dataset or JOIN dataset' };
  }
  if (/\bINTO\b/i.test(normalized)) return { ok: false, error: 'SELECT INTO is not allowed' };
  if (/\b(?:pg_read_file|pg_read_binary_file|pg_ls_dir|pg_stat_file|pg_ls_logdir|pg_ls_waldir|lo_import|lo_export|dblink|pg_notify|pg_sleep|pg_advisory_lock|pg_try_advisory_lock|pg_advisory_xact_lock|pg_try_advisory_xact_lock|pg_cancel_backend|pg_terminate_backend|pg_reload_conf|pg_rotate_logfile|set_config|setval)\s*\(/i.test(normalized)) {
    return { ok: false, error: 'Privileged or side-effecting database functions are not allowed' };
  }
  if (/\bFOR\s+(?:UPDATE|SHARE|NO\s+KEY\s+UPDATE|KEY\s+SHARE)\b/i.test(normalized)) {
    return { ok: false, error: 'Row-locking SELECT clauses are not allowed' };
  }
  return { ok: true, sql };
};

const replaceDatasetAlias = (sql, datasetId) => {
  const scanned = maskSqlLiterals(sql);
  if (!scanned.ok) throw new Error(scanned.error);
  const pattern = /\b(FROM|JOIN)(\s+)dataset\b/gi;
  const replacements = [];
  let match;
  while ((match = pattern.exec(scanned.masked)) !== null) {
    const datasetStart = match.index + match[0].length - 'dataset'.length;
    replacements.push({ start: datasetStart, end: datasetStart + 'dataset'.length });
  }
  let output = sql;
  for (const item of replacements.reverse()) {
    output = output.slice(0, item.start) + `data_${datasetId}` + output.slice(item.end);
  }
  return output;
};

module.exports = { validateReadOnlySql, replaceDatasetAlias };
