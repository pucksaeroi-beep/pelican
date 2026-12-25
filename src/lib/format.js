// SQL formatting. Loaded the first time someone formats a query.
import { formatDialect, postgresql, mysql, sqlite, db2 } from 'sql-formatter';

const DIALECT = { pg: postgresql, mysql, sqlite, db2 };
export function formatSql(sql, dialect) {
  // :name parameters are Pelican's own, so the formatter is told about them
  return formatDialect(sql, { dialect: DIALECT[dialect] || postgresql, keywordCase: 'upper', tabWidth: 2, linesBetweenQueries: 1, paramTypes: { named: [':'] } }) + (sql.endsWith('\n') ? '\n' : '');
}
