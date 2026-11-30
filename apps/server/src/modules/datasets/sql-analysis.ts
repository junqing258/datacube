/**
 * Shared SQL dependency checker for Web and MCP.
 *
 * Web accepts the broader read-only dialect used by existing charts (CTEs,
 * joins, subqueries, CASE and scalar functions) but must still prove which
 * dataset fields a statement touches. MCP only accepts the narrow read-only
 * subset documented in `docs/AI接入与MCP服务规划.md` §5.2.
 */

export type SqlDialect = 'sqlite' | 'mysql' | 'postgresql';

export interface SqlDependency {
  /** Physical tables/views referenced by statement, normalized to lower case. */
  tables: string[];
  /** Dataset field keys referenced anywhere in the statement. */
  fields: string[];
  /** Set when the statement aggregates the row set rather than only fields. */
  rowAggregate: boolean;
}

export interface SqlAnalysis {
  dependency: SqlDependency;
  /** All field keys the statement needs, including wildcard expansion. */
  requiredFields: string[];
}

export interface SqlAnalysisError {
  code: 'INVALID_QUERY' | 'UNSUPPORTED_SQL_SCOPE';
  message: string;
}

export interface AnalyzeOptions {
  /** Physical table bound to the dataset, optionally schema/database qualified. */
  table: string;
  /** Registered dataset field keys. */
  fields: string[];
  /** Enforce the MCP subset grammar. */
  subsetOnly?: boolean;
}

type TokenKind = 'word' | 'quoted' | 'string' | 'number' | 'param' | 'punct' | 'op';

interface Token {
  kind: TokenKind;
  value: string;
  upper: string;
}

const keywords = new Set(
  `select from where and or not in between group by order having limit offset as join inner left right full outer cross on using with recursive union all distinct case when then else end is null true false asc desc exists any some over partition window fetch first next returning values lateral apply`.split(
    ' ',
  ),
);

// Types appear inside CAST(...) and as column declarations; they never denote a dataset field.
const typeNames = new Set(
  `decimal numeric integer int bigint smallint tinyint varchar nvarchar char nchar text date datetime timestamp time float double real boolean bool blob json interval`.split(
    ' ',
  ),
);

const mcpFunctions = new Set(['sum', 'count', 'avg', 'min', 'max']);
const selectStarters = new Set(['select', 'with']);

function tokenize(
  statement: string,
  dialect: SqlDialect,
  error: (message: string) => never,
): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  while (index < statement.length) {
    const rest = statement.slice(index);
    const char = statement[index];
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }
    if (rest.startsWith('--')) {
      const end = statement.indexOf('\n', index + 2);
      index = end < 0 ? statement.length : end + 1;
      continue;
    }
    if (rest.startsWith('/*')) {
      const end = statement.indexOf('*/', index + 2);
      if (end < 0) error('查询中的注释未闭合。');
      index = end + 2;
      continue;
    }
    if (char === "'") {
      let cursor = index + 1;
      while (cursor < statement.length) {
        if (statement[cursor] === "'") {
          if (statement[cursor + 1] === "'") {
            cursor += 2;
            continue;
          }
          break;
        }
        if (statement[cursor] === '\\' && dialect === 'mysql') {
          cursor += 2;
          continue;
        }
        cursor += 1;
      }
      if (cursor >= statement.length) error('查询中的字符串未闭合。');
      tokens.push({ kind: 'string', value: statement.slice(index, cursor + 1), upper: '' });
      index = cursor + 1;
      continue;
    }
    if (char === '"' || char === '`' || char === '[') {
      const close = char === '[' ? ']' : char;
      let cursor = index + 1;
      let value = '';
      while (cursor < statement.length) {
        if (statement[cursor] === close) {
          if (close !== ']' && statement[cursor + 1] === close) {
            value += close;
            cursor += 2;
            continue;
          }
          break;
        }
        value += statement[cursor];
        cursor += 1;
      }
      if (cursor >= statement.length) error('查询中的标识符未闭合。');
      tokens.push({ kind: 'quoted', value, upper: '' });
      index = cursor + 1;
      continue;
    }
    const numeric = rest.match(/^[0-9]+(?:\.[0-9]+)?/);
    if (numeric) {
      tokens.push({ kind: 'number', value: numeric[0], upper: '' });
      index += numeric[0].length;
      continue;
    }
    if (char === ':' && statement[index + 1] !== ':' && statement[index + 1] !== '=') {
      const name = rest.slice(1).match(/^[A-Za-z_][A-Za-z0-9_]*/);
      if (name) {
        tokens.push({ kind: 'param', value: name[0], upper: '' });
        index += name[0].length + 1;
        continue;
      }
    }
    if (rest.startsWith('::')) {
      tokens.push({ kind: 'op', value: '::', upper: '' });
      index += 2;
      continue;
    }
    if (rest.startsWith('$') && /^\$\d+/.test(rest)) {
      error('查询参数须使用 :名称 占位符。');
    }
    const word = rest.match(/^[A-Za-z_][A-Za-z0-9_$]*/);
    if (word) {
      tokens.push({ kind: 'word', value: word[0], upper: word[0].toUpperCase() });
      index += word[0].length;
      continue;
    }
    const two = rest.slice(0, 2);
    if (two === '<=' || two === '>=' || two === '<>' || two === '!=' || two === '||') {
      tokens.push({ kind: 'op', value: two, upper: '' });
      index += 2;
      continue;
    }
    if ('(),.;*+-/%<>=!|&~^'.includes(char)) {
      tokens.push({ kind: 'punct', value: char, upper: '' });
      index += 1;
      continue;
    }
    error(`查询包含不支持的字符 ${char}。`);
  }
  return tokens;
}

function isIdentifier(token: Token | undefined): token is Token {
  return Boolean(token && (token.kind === 'word' || token.kind === 'quoted'));
}

function isKeyword(token: Token | undefined) {
  return Boolean(token && token.kind === 'word' && keywords.has(token.value.toLowerCase()));
}

function isFunction(token: Token | undefined, next: Token | undefined) {
  return Boolean(token && token.kind === 'word' && next?.value === '(');
}

/** Collects a qualified name starting at `start`; returns the consumed length. */
function qualifiedName(tokens: Token[], start: number) {
  const parts: string[] = [];
  let cursor = start;
  while (cursor < tokens.length) {
    const token = tokens[cursor];
    if (!isIdentifier(token) || isKeyword(token)) break;
    parts.push(token.value);
    if (tokens[cursor + 1]?.value === '.' && isIdentifier(tokens[cursor + 2])) {
      cursor += 2;
      continue;
    }
    cursor += 1;
    break;
  }
  return { parts, next: cursor };
}

function lastPart(value: string) {
  return value.split('.').at(-1)!.toLowerCase();
}

function fieldKeyOf(token: Token, fields: Map<string, string>) {
  return fields.get(token.value.toLowerCase());
}

export function analyzeSql(
  statement: string,
  options: AnalyzeOptions,
  dialect: SqlDialect = 'sqlite',
): { ok: true; analysis: SqlAnalysis } | { ok: false; error: SqlAnalysisError } {
  const trimmed = statement.trim().replace(/;$/, '').trim();
  if (!trimmed)
    return { ok: false, error: { code: 'INVALID_QUERY', message: '查询语句不能为空。' } };
  if (trimmed.length > 30_000) {
    return { ok: false, error: { code: 'INVALID_QUERY', message: '查询语句过长。' } };
  }

  let failure: SqlAnalysisError | undefined;
  const fail = (code: SqlAnalysisError['code'], message: string) => {
    failure = { code, message };
    throw new Error('sql-analysis');
  };
  const failSubset = (message: string) => fail('UNSUPPORTED_SQL_SCOPE', message);

  let tokens: Token[];
  try {
    tokens = tokenize(trimmed, dialect, (message) => fail('INVALID_QUERY', message));
  } catch {
    return { ok: false, error: failure! };
  }

  if (!tokens.length) {
    return { ok: false, error: { code: 'INVALID_QUERY', message: '查询语句不能为空。' } };
  }
  if (!isKeyword(tokens[0]) || !selectStarters.has(tokens[0].value.toLowerCase())) {
    return { ok: false, error: { code: 'INVALID_QUERY', message: '只允许 SELECT 查询。' } };
  }
  if (trimmed.includes(';')) {
    return { ok: false, error: { code: 'INVALID_QUERY', message: '只允许单条查询。' } };
  }

  const fieldMap = new Map<string, string>();
  for (const field of options.fields) {
    fieldMap.set(field.toLowerCase(), field);
    fieldMap.set(field, field);
  }
  const datasetTable = options.table.toLowerCase();
  const datasetLast = lastPart(options.table);
  const referencedTables = new Set<string>();
  const tableAliases = new Map<string, string>(); // alias -> physical/CTE name
  const cteNames = new Set<string>();
  const cteColumns = new Set<string>();
  const outputAliases = new Set<string>();
  const objectTokens = new Set<number>();
  const aliasTokens = new Set<number>();
  const dependencyFields = new Set<string>();
  let rowAggregate = false;
  let wildcard = false;
  let startsWithCte = isKeyword(tokens[0]) && tokens[0].value.toLowerCase() === 'with';

  try {
    // CTE names and declared output columns are local names, not dataset fields.
    if (startsWithCte) {
      if (options.subsetOnly) failSubset('MCP 执行不支持 WITH 语句。');
      let cursor = 1;
      if (tokens[cursor]?.value.toLowerCase() === 'recursive') cursor += 1;
      while (cursor < tokens.length) {
        const name = tokens[cursor];
        if (!isIdentifier(name) || isKeyword(name)) break;
        cteNames.add(name.value.toLowerCase());
        cursor += 1;
        if (tokens[cursor]?.value === '(') {
          cursor += 1;
          while (cursor < tokens.length && tokens[cursor]?.value !== ')') {
            if (isIdentifier(tokens[cursor])) cteColumns.add(tokens[cursor].value.toLowerCase());
            cursor += 1;
          }
          cursor += 1;
        }
        if (tokens[cursor]?.value.toLowerCase() !== 'as' || tokens[cursor + 1]?.value !== '(')
          break;
        cursor += 2;
        let depth = 1;
        while (cursor < tokens.length && depth > 0) {
          if (tokens[cursor]?.value === '(') depth += 1;
          else if (tokens[cursor]?.value === ')') depth -= 1;
          cursor += 1;
        }
        if (tokens[cursor]?.value === ',') {
          cursor += 1;
          continue;
        }
        break;
      }
    }

    // Projection aliases (`AS name`) and aliases retyped in CTE bodies.
    for (let index = 0; index < tokens.length - 1; index += 1) {
      if (
        tokens[index].value.toLowerCase() === 'as' &&
        isIdentifier(tokens[index + 1]) &&
        !isKeyword(tokens[index + 1])
      ) {
        outputAliases.add(tokens[index + 1].value.toLowerCase());
      }
    }

    // FROM/JOIN object bindings and their aliases.
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index];
      if (token.kind !== 'word') continue;
      const keyword = token.value.toLowerCase();
      if (keyword === 'from' || keyword === 'join') {
        if (options.subsetOnly && keyword === 'join') failSubset('MCP 执行不支持 JOIN。');
        let cursor = index + 1;
        const next = tokens[cursor];
        if (next?.value === '(') {
          // Derived table: its inner FROM is scanned normally; look for `) alias`.
          let depth = 1;
          cursor += 1;
          while (cursor < tokens.length && depth > 0) {
            if (tokens[cursor]?.value === '(') depth += 1;
            else if (tokens[cursor]?.value === ')') depth -= 1;
            cursor += 1;
          }
          if (
            isIdentifier(tokens[cursor]) &&
            !isKeyword(tokens[cursor]) &&
            tokens[cursor - 1]?.value === ')'
          ) {
            // Alias for derived table; unqualified columns cannot be resolved to fields.
            tableAliases.set(tokens[cursor].value.toLowerCase(), '<derived>');
          }
          continue;
        }
        const qualified = qualifiedName(tokens, cursor);
        if (!qualified.parts.length) {
          fail('INVALID_QUERY', '查询缺少 FROM 对象。');
        }
        for (let item = cursor; item < qualified.next; item += 1) objectTokens.add(item);
        const physical = qualified.parts.join('.');
        const normalized = physical.toLowerCase();
        const isDataset = normalized === datasetTable || lastPart(physical) === datasetLast;
        const isCte = cteNames.has(lastPart(physical));
        if (!isDataset && !isCte) {
          fail('INVALID_QUERY', `查询只能读取已登记的对象 ${options.table}。`);
        }
        referencedTables.add(isCte ? lastPart(physical) : physical);
        cursor = qualified.next;
        if (tokens[cursor]?.value.toLowerCase() === 'as') cursor += 1;
        if (
          isIdentifier(tokens[cursor]) &&
          !isKeyword(tokens[cursor]) &&
          tokens[cursor].value !== '('
        ) {
          tableAliases.set(
            tokens[cursor].value.toLowerCase(),
            isCte ? lastPart(physical) : physical,
          );
          aliasTokens.add(cursor);
          cursor += 1;
        } else {
          tableAliases.set(lastPart(physical), isCte ? lastPart(physical) : physical);
        }
        index = cursor - 1;
        continue;
      }
    }

    // Count FROM objects when the leading CTE body also contains one.
    const fromCount = tokens.filter(
      (item) => item.kind === 'word' && item.value.toLowerCase() === 'from',
    ).length;
    if (fromCount === 0) fail('INVALID_QUERY', '查询缺少 FROM 对象。');
    if (options.subsetOnly) {
      // The MCP subset reads exactly one base table (optionally aliased).
      const physicalRefs = [...tableAliases.values()].filter((item) => item !== '<derived>');
      if (referencedTables.size !== 1 || physicalRefs.length > 1) {
        failSubset('MCP 执行只支持单一基表。');
      }
      if (tableAliases.has('<derived>')) failSubset('MCP 执行不支持派生表或子查询。');
    }

    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index];
      const previous = tokens[index - 1];
      const next = tokens[index + 1];
      if (token.kind === 'punct' && token.value === '(') {
        if (isKeyword(next) && selectStarters.has(next.value.toLowerCase())) {
          if (options.subsetOnly) failSubset('MCP 执行不支持子查询。');
        }
      }
      if (token.kind === 'word' && token.value.toLowerCase() === 'case') {
        if (options.subsetOnly) failSubset('MCP 执行不支持 CASE 表达式。');
      }
      if (token.kind === 'word' && token.value.toLowerCase() === 'distinct') {
        if (options.subsetOnly) failSubset('MCP 执行不支持 COUNT(DISTINCT ...)。');
      }
      if (token.kind === 'word' && token.value.toLowerCase() === 'having') {
        if (options.subsetOnly) failSubset('MCP 执行不支持 HAVING。');
      }
      if (token.kind === 'word' && token.value.toLowerCase() === 'limit') {
        if (options.subsetOnly) failSubset('MCP 执行不支持 LIMIT。');
      }
      if (
        token.kind === 'word' &&
        ['union', 'intersect', 'except'].includes(token.value.toLowerCase())
      ) {
        if (options.subsetOnly) failSubset('MCP 执行不支持集合运算。');
      }
      if (token.kind === 'word' && ['over', 'partition'].includes(token.value.toLowerCase())) {
        if (options.subsetOnly) failSubset('MCP 执行不支持窗口函数。');
      }
      if (
        token.kind === 'op' &&
        ['+', '-', '/', '%', '||', '::', '&', '|', '^', '~'].includes(token.value)
      ) {
        if (options.subsetOnly) failSubset('MCP 执行不支持算术或字符串运算。');
      }
      if (token.kind === 'punct' && ['+', '-', '/', '%'].includes(token.value)) {
        if (options.subsetOnly) failSubset('MCP 执行不支持算术运算。');
      }
      if (token.kind === 'punct' && token.value === '*') {
        const beforeParen = tokens[index - 2];
        if (
          previous?.value === '(' &&
          beforeParen?.kind === 'word' &&
          beforeParen.value.toLowerCase() === 'count'
        ) {
          rowAggregate = true;
          if (options.subsetOnly) failSubset('MCP 执行不支持 COUNT(*)。');
          continue;
        }
        const projectionStar =
          previous?.value === ',' ||
          previous?.value === '(' ||
          previous?.value === '.' ||
          (previous?.kind === 'word' &&
            ['select', 'distinct'].includes(previous.value.toLowerCase()));
        if (projectionStar) {
          wildcard = true;
          if (options.subsetOnly) failSubset('MCP 执行不支持通配符列。');
        } else if (options.subsetOnly) {
          failSubset('MCP 执行不支持算术运算。');
        }
      }
      if (token.kind === 'word' && !isKeyword(token) && isFunction(token, next)) {
        const name = token.value.toLowerCase();
        if (options.subsetOnly && !mcpFunctions.has(name)) {
          failSubset(`MCP 执行不支持函数 ${token.value}。`);
        }
        index += 1; // Skip the opening parenthesis; arguments are scanned normally.
        continue;
      }
      if (!isIdentifier(token)) continue;
      if (objectTokens.has(index) || aliasTokens.has(index)) continue;
      if (isKeyword(token)) continue;
      const column = fieldKeyOf(token, fieldMap);
      if (
        !column &&
        typeNames.has(token.value.toLowerCase()) &&
        (next?.value === '(' || previous?.value.toLowerCase() === 'as')
      ) {
        continue;
      }
      if (token.value.toLowerCase() === 'null' || token.value.toLowerCase() === 'true') continue;
      if (token.value.toLowerCase() === 'false') continue;
      const isAlias = outputAliases.has(token.value.toLowerCase());
      const isCteName = cteNames.has(token.value.toLowerCase());
      const isCteColumn = cteColumns.has(token.value.toLowerCase());
      if (!column && (isAlias || isCteName || isCteColumn)) continue;

      // Qualified reference: `alias.column` or `table.column`.
      if (next?.value === '.' && isIdentifier(tokens[index + 2])) {
        const qualifier = token.value.toLowerCase();
        const target = tableAliases.get(qualifier);
        const columnToken = tokens[index + 2];
        const columnName = fieldKeyOf(columnToken, fieldMap);
        if (!target || target === '<derived>') {
          // Unknown/derived qualifier: only dataset fields can prove a dependency.
          if (columnName) {
            dependencyFields.add(columnName);
          } else {
            fail('INVALID_QUERY', `无法证明字段 ${columnToken.value} 的依赖。`);
          }
        } else if (target === datasetTable || lastPart(target) === datasetLast) {
          if (columnName) dependencyFields.add(columnName);
          else fail('INVALID_QUERY', `无法证明字段 ${columnToken.value} 的依赖。`);
        } else if (cteNames.has(lastPart(target))) {
          if (columnName) dependencyFields.add(columnName);
          // Synthetic CTE output columns (e.g. risk_order) are local aliases.
        } else {
          fail('INVALID_QUERY', `无法证明字段 ${columnToken.value} 的依赖。`);
        }
        continue;
      }
      // A bare qualifier preceding `.` is handled above; bare identifiers must match a field.
      if (column) {
        dependencyFields.add(column);
        continue;
      }
      // Identifiers that directly follow FROM/JOIN were consumed as object names above.
      if (previous?.value.toLowerCase() === 'from' || previous?.value.toLowerCase() === 'join') {
        continue;
      }
      if (previous?.value.toLowerCase() === 'as') {
        continue;
      }
      if (previous?.value.toLowerCase() === 'by') {
        // GROUP/ORDER identifiers must resolve to a field or projected alias.
        fail('INVALID_QUERY', `无法证明字段 ${token.value} 的依赖。`);
      }
      if (next?.value === '.') continue;
      fail('INVALID_QUERY', `无法证明标识符 ${token.value} 的依赖。`);
    }
  } catch (caught) {
    if (failure) return { ok: false, error: failure };
    if (caught instanceof Error && caught.message === 'sql-analysis') {
      return { ok: false, error: failure! };
    }
    throw caught;
  }

  if (wildcard) {
    for (const field of options.fields) dependencyFields.add(field);
    if (options.subsetOnly) {
      // Unreachable: wildcard already failed above; kept for clarity.
      return {
        ok: false,
        error: { code: 'UNSUPPORTED_SQL_SCOPE', message: 'MCP 执行不支持通配符列。' },
      };
    }
  }

  const dependency: SqlDependency = {
    tables: [...referencedTables],
    fields: [...dependencyFields].sort(),
    rowAggregate,
  };
  return { ok: true, analysis: { dependency, requiredFields: dependency.fields } };
}
