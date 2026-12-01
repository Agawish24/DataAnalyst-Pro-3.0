const prepareSafeDatasetQuery = (sql, datasetId) => {
  if (typeof sql !== 'string' || !sql.trim()) return { error: 'SQL is required' };
  if (sql.length > 100000 || sql.includes('\u0000')) return { error: 'Query is invalid or exceeds the maximum length' };
  if (!/^[1-9]\d*$/.test(String(datasetId))) return { error: 'A valid dataset ID is required' };

  const normalized = sql.replace(/\s+;\s*$/, '').trim();
  if (normalized.includes(';') || /--|\/\*/.test(normalized) ||
      !/^SELECT\b/i.test(normalized) ||
      /\bWITH\b|\bUNION\b|\bINTERSECT\b|\bEXCEPT\b|\bINTO\b|\bFOR\s+(UPDATE|SHARE)\b/i.test(normalized) ||
      /\bpg_[a-z0-9_]*\s*\(|\b(set_config|current_setting|nextval|currval|setval|dblink|lo_import|lo_export|pg_sleep)\s*\(/i.test(normalized) ||
      (normalized.match(/\bSELECT\b/gi) || []).length !== 1) {
    return { error: 'Only a single simple SELECT over the selected dataset is allowed' };
  }

  const relations = [...normalized.matchAll(/\b(?:FROM|JOIN)\s+([A-Za-z_][A-Za-z0-9_]*)/gi)];
  const fromClause = normalized.match(/\bFROM\s+dataset\b([\s\S]*?)(?=\bWHERE\b|\bGROUP\s+BY\b|\bORDER\s+BY\b|\bLIMIT\b|$)/i);
  if (relations.length !== 1 || relations[0][1].toLowerCase() !== 'dataset' ||
      !fromClause || /,|\bJOIN\b/i.test(fromClause[1])) {
    return { error: 'Queries may reference only the selected dataset without joins' };
  }

  const tableName = `"data_${Number(datasetId)}"`;
  const datasetSql = normalized.replace(/\bFROM\s+dataset\b/i, `FROM ${tableName}`);
  return { sql: `SELECT * FROM (${datasetSql}) AS safe_dataset_query LIMIT 10000`, datasetId: Number(datasetId) };
};

module.exports = { prepareSafeDatasetQuery };
