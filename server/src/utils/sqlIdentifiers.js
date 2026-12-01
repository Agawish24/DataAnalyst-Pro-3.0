const normalizeColumnNames = (columns, maxLength = 60) => {
  if (!Array.isArray(columns) || columns.length === 0) {
    throw new TypeError('columns must be a non-empty array');
  }
  if (!Number.isInteger(maxLength) || maxLength < 12 || maxLength > 120) {
    throw new RangeError('maxLength must be an integer between 12 and 120');
  }

  const used = new Set();
  return columns.map((raw, index) => {
    const source = String(raw ?? '');
    let base = source
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^A-Za-z0-9_]/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_+|_+$/g, '')
      .toLowerCase();
    if (!base) base = `column_${index + 1}`;
    if (/^[0-9]/.test(base)) base = `_${base}`;
    base = base.slice(0, maxLength);

    let candidate = base;
    let suffix = 2;
    while (used.has(candidate)) {
      const tail = `_${suffix++}`;
      candidate = `${base.slice(0, maxLength - tail.length)}${tail}`;
    }
    used.add(candidate);
    return candidate;
  });
};

const quoteIdentifier = (identifier) => {
  if (typeof identifier !== 'string' || !/^[a-z_][a-z0-9_]*$/.test(identifier)) {
    throw new TypeError('Invalid SQL identifier');
  }
  return `"${identifier}"`;
};

const quotePgIdentifier = (identifier) => {
  if (typeof identifier !== 'string' || !identifier || identifier.includes(String.fromCharCode(0)) || Buffer.byteLength(identifier, 'utf8') > 63) {
    throw new TypeError('Invalid PostgreSQL identifier');
  }
  return '"' + identifier.replace(/"/g, '""') + '"';
};

module.exports = { normalizeColumnNames, quoteIdentifier, quotePgIdentifier };
