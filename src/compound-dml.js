import { fail } from './errors.js';
import { applySequenceReferences, forceSequenceReferences } from './sequences.js';
import { identifier, keyword, quoteName, schemaName, splitTopLevel, symbol, translate, validateQuery } from './sql.js';

const word = value => ({ kind: 'word', value });
const star = { kind: 'symbol', value: '*' };
const rowParameter = '$ORA_LITE_SOURCE_ROW';

function rootIndex(tokens, words, start = 0) {
  let depth = 0;
  let cases = 0;
  for (let index = start; index < tokens.length; index++) {
    const token = tokens[index];
    if (symbol(token, '(')) depth++;
    if (symbol(token, ')')) depth--;
    if (keyword(token, 'CASE')) cases++;
    if (keyword(token, 'END')) cases--;
    if (!depth && !cases && words.some(value => keyword(token, value))) return index;
  }
  return tokens.length;
}

function parens(tokens, start) {
  if (!symbol(tokens[start], '(')) fail(907);
  let depth = 0;
  for (let index = start; index < tokens.length; index++) {
    if (symbol(tokens[index], '(')) depth++;
    if (symbol(tokens[index], ')') && --depth === 0) {
      return { body: tokens.slice(start + 1, index), end: index + 1 };
    }
  }
  fail(907);
}

function relation(tokens, start) {
  const qualified = symbol(tokens[start + 1], '.');
  if (qualified) schemaName(tokens[start]);
  const name = schemaName(tokens[start + (qualified ? 2 : 0)]);
  return { name, end: start + (qualified ? 3 : 1) };
}

function reference(tokens) {
  if (tokens.length === 1) return schemaName(tokens[0]);
  fail(933);
}

function required(tokens) {
  if (!tokens.length) fail(936);
  return tokens;
}

function insertClause(tokens, start) {
  let end = start;
  let names;
  let expressions;
  if (symbol(tokens[end], '(')) {
    const columns = parens(tokens, end);
    names = splitTopLevel(columns.body).map(reference);
    end = columns.end;
  }
  if (keyword(tokens[end], 'VALUES')) {
    const values = parens(tokens, end + 1);
    expressions = splitTopLevel(values.body).map(required);
    end = values.end;
  }
  return { names, expressions, end };
}

function updateClause(tokens, targetAlias) {
  if (!keyword(tokens[0], 'UPDATE') || !keyword(tokens[1], 'SET')) fail(905);
  const boundary = rootIndex(tokens, ['WHERE', 'DELETE'], 2);
  const assignments = splitTopLevel(tokens.slice(2, boundary)).map(part => {
    const qualified = symbol(part[1], '.');
    if (qualified && schemaName(part[0]) !== targetAlias) fail(904);
    const at = qualified ? 2 : 0;
    const column = schemaName(part[at]);
    if (!symbol(part[at + 1], '=')) fail(927, 'missing equal sign');
    return { column, expression: required(part.slice(at + 2)) };
  });
  let filter;
  const deletion = rootIndex(tokens, ['DELETE'], boundary);
  if (keyword(tokens[boundary], 'WHERE')) filter = required(tokens.slice(boundary + 1, deletion));
  let remove;
  if (deletion < tokens.length) {
    if (!keyword(tokens[deletion + 1], 'WHERE')) fail(905);
    remove = required(tokens.slice(deletion + 2));
  }
  return { assignments, filter, remove };
}

function mergeSyntax(tokens) {
  if (!keyword(tokens[1], 'INTO')) fail(905);
  const target = relation(tokens, 2);
  const using = rootIndex(tokens, ['USING'], target.end);
  if (using === tokens.length) fail(905);
  const targetAlias = using === target.end ? target.name : reference(tokens.slice(target.end, using));
  const start = using + 1;
  let source;
  let alias;
  let end;
  if (symbol(tokens[start], '(')) {
    const clause = parens(tokens, start);
    source = clause.body;
    alias = 'ORA_LITE_SOURCE';
    end = clause.end;
  } else {
    const input = relation(tokens, start);
    source = [word('SELECT'), star, word('FROM'), ...tokens.slice(start, input.end)];
    alias = input.name;
    end = input.end;
  }
  const on = rootIndex(tokens, ['ON'], end);
  if (on === tokens.length) fail(905);
  if (on > end) alias = reference(tokens.slice(end, on));
  if (alias === targetAlias) fail(918, 'column ambiguously defined');
  const condition = parens(tokens, on + 1);
  let update;
  let insert;
  for (let index = condition.end; index < tokens.length;) {
    if (!keyword(tokens[index++], 'WHEN')) fail(933);
    const unmatched = keyword(tokens[index], 'NOT');
    if (unmatched) index++;
    if (!keyword(tokens[index++], 'MATCHED') || !keyword(tokens[index++], 'THEN')) fail(905);
    const next = rootIndex(tokens, ['WHEN'], index);
    const clause = tokens.slice(index, next);
    if (unmatched) {
      if (insert || !keyword(clause[0], 'INSERT')) fail(933);
      insert = insertClause(clause, 1);
      if (!insert.expressions) fail(926);
      if (insert.end < clause.length) {
        if (!keyword(clause[insert.end], 'WHERE')) fail(933);
        insert.filter = required(clause.slice(insert.end + 1));
      }
    } else {
      if (update) fail(933);
      update = updateClause(clause, targetAlias);
    }
    index = next;
  }
  if (!update && !insert) fail(905);
  return { source, alias, targetAlias, on: required(condition.body), update, insert };
}

function multiInsertSyntax(tokens) {
  const first = keyword(tokens[1], 'FIRST');
  const sourceStart = rootIndex(tokens, ['SELECT', 'WITH'], 2);
  if (sourceStart === tokens.length) fail(928, 'missing SELECT keyword');
  const conditional = keyword(tokens[2], 'WHEN');
  if (first && !conditional) fail(905);
  const branches = [];
  const body = tokens.slice(0, sourceStart);
  let index = 2;
  let otherwise = false;
  while (index < body.length) {
    let predicate;
    if (conditional) {
      if (otherwise) fail(933);
      if (keyword(body[index], 'WHEN')) {
        const then = rootIndex(body, ['THEN'], index + 1);
        if (then === body.length) fail(905);
        predicate = required(body.slice(index + 1, then));
        index = then + 1;
      } else if (keyword(body[index], 'ELSE')) {
        otherwise = true;
        index++;
      } else fail(905);
    }
    const destinations = [];
    while (keyword(body[index], 'INTO')) {
      const offset = index + 1;
      const target = relation(body, offset);
      const clause = insertClause(body, target.end);
      destinations.push({ offset, ...clause });
      index = clause.end;
    }
    if (!destinations.length) fail(905);
    branches.push({ predicate, otherwise, destinations });
    if (!conditional && index !== body.length) fail(933);
  }
  if (!branches.length) fail(905);
  return { source: tokens.slice(sourceStart), branches, first };
}

function namedParameters(tokens, values) {
  let index = 0;
  const parameters = {};
  const rewritten = tokens.map(token => {
    if (token.kind !== 'bind') return token;
    const name = '$ORA_LITE_BIND_' + index;
    parameters[name] = values[index++];
    return { ...token, kind: 'fragment', value: name };
  });
  return { parameters, tokens: rewritten };
}

function prepared(session, sql, options, arrays = true) {
  const statement = session.prepareAccess(sql, options);
  statement.setAllowUnknownNamedParameters(true);
  statement.setReadBigInts(true);
  statement.setReturnArrays(arrays);
  return statement;
}

function sqlExpression(tokens, session) {
  return translate(session.rewriteSources(tokens), session.user);
}

function sourcePlan(tokens, alias, session) {
  validateQuery(tokens);
  const sql = translate(session.withQuerySequences(session.rewriteSources(tokens)), session.user, { query: true });
  const statement = prepared(session, sql);
  const names = statement.columns().map(column => column.name);
  if (new Set(names).size !== names.length) fail(918, 'column ambiguously defined');
  const parameters = names.map((_, index) => '$ORA_LITE_SOURCE_' + index);
  const definition = '(SELECT ' + names.map((name, index) => parameters[index] + ' AS ' + quoteName(name)).join(', ') + ')';
  const from = definition + ' ' + quoteName(alias);
  return {
    alias, from, names, statement,
    binds: (base, row, index) => Object.assign({ ...base, [rowParameter]: index },
      Object.fromEntries(parameters.map((name, column) => [name, row[column]])))
  };
}

function expressionPlan(session, expressions, aliases = []) {
  const references = expressions.flatMap(expression => session.resolveSequenceReferences(expression, undefined, undefined, aliases));
  const advances = new Set(references.filter(ref => ref.mode === 'NEXTVAL').map(ref => ref.row.ID));
  return {
    advance: row => {
      for (const id of advances) session.sequences.value(session, id, true, row[rowParameter]);
    },
    render: expression => {
      const offsets = new Set(expression.map(token => token.offset));
      const local = references.filter(ref => offsets.has(ref.offset));
      const rewritten = applySequenceReferences(expression, local, advances, rowParameter);
      return forceSequenceReferences(sqlExpression(rewritten, session), local, advances, rowParameter);
    }
  };
}

function predicate(tokens, session, aliases = []) {
  if (!tokens) return '1';
  if (session.resolveSequenceReferences(tokens, undefined, undefined, aliases).length) fail(2287, 'sequence number not allowed here');
  return sqlExpression(tokens, session);
}

function distinctColumns(names) {
  if (new Set(names).size !== names.length) fail(957);
  return names;
}

function insertPlan({ target, names, expressions, filter }, source, session, render) {
  if (target.table.type !== 'table') fail(1732, 'data manipulation operation not legal on this view');
  const columns = distinctColumns(names ?? [...target.metadata.keys()]);
  const incoming = expressions?.length ?? source.names.length;
  if (incoming !== columns.length) fail(incoming < columns.length ? 947 : 913);
  const projection = columns.map((column, index) => {
    target.checkColumn(column);
    target.require('INSERT', column);
    const expression = expressions?.[index];
    const useDefault = expression?.length === 1 && keyword(expression[0], 'DEFAULT');
    const sql = expression ? (useDefault ? target.metadata.get(column).defaultSql ?? 'NULL' : render(expression))
      : quoteName(source.alias) + '.' + quoteName(source.names[index]);
    return target.value('INSERT', sql, column, useDefault);
  });
  const accept = filter && prepared(session, `SELECT 1 FROM ${source.from} WHERE ${predicate(filter, session, [source.alias])}`);
  const sql = `INSERT INTO ${target.table.name} (${columns.map(quoteName).join(', ')})
    SELECT ${projection.join(', ')} FROM ${source.from}`;
  const statement = prepared(session, sql, { target: target.table, verb: 'INSERT', columns });
  return parameters => {
    if (accept && !accept.get(parameters)) return 0;
    target.checkQuota();
    return session.checkedDml('INSERT', () => Number(statement.run(parameters).changes));
  };
}

function multiInsert(tokens, session) {
  const syntax = multiInsertSyntax(tokens);
  const source = sourcePlan(syntax.source, 'ORA_LITE_SOURCE', session);
  const destinations = syntax.branches.flatMap(branch => branch.destinations);
  const { render, advance } = expressionPlan(session, destinations.flatMap(clause => clause.expressions ?? []));
  const branches = syntax.branches.map(({ predicate: condition, otherwise, destinations: clauses }) => ({
    otherwise,
    accept: condition ? prepared(session, `SELECT 1 FROM ${source.from} WHERE ${predicate(condition, session)}`) : null,
    write: clauses.map(clause => insertPlan({
      ...clause, target: session.writeTarget(tokens, clause.offset)
    }, source, session, render))
  }));
  return { source, apply: (rows, base) => {
    let count = 0;
    for (const [index, values] of rows.entries()) {
      const row = source.binds(base, values, BigInt(index + 1));
      advance(row);
      let matched = false;
      for (const branch of branches) {
        if ((branch.otherwise && matched) || (branch.accept && !branch.accept.get(row))) continue;
        matched = true;
        for (const write of branch.write) count += write(row);
        if (syntax.first) break;
      }
    }
    return count;
  } };
}

function targetColumns(tokens, targetAlias, target, source) {
  const columns = new Set();
  for (const [index, token] of tokens.entries()) {
    if (!identifier(token) || !target.metadata.has(token.value) || symbol(tokens[index + 1], '(')
        || symbol(tokens[index + 1], '.')) continue;
    if (symbol(tokens[index - 1], '.')) {
      if (tokens[index - 2]?.value === targetAlias) columns.add(token.value);
    } else if (!source.names.includes(token.value)) columns.add(token.value);
  }
  return columns;
}

function keySignature(keys) {
  return JSON.stringify(keys.map(value => value instanceof Uint8Array ? ['bytes', Buffer.from(value).toString('hex')]
    : value === null ? ['null'] : [typeof value, String(value)]));
}

function equalValue(a, b) {
  if (a instanceof Uint8Array && b instanceof Uint8Array) return Buffer.compare(a, b) === 0;
  if (typeof a === 'bigint' && typeof b === 'number' || typeof a === 'number' && typeof b === 'bigint') return a == b;
  return a === b;
}

function mergePlan(tokens, session) {
  const syntax = mergeSyntax(tokens);
  const source = sourcePlan(syntax.source, syntax.alias, session);
  const target = session.writeTarget(tokens, 2);
  if (target.table.type !== 'table') fail(1732, 'data manipulation operation not legal on this view');
  const aliases = [syntax.alias, syntax.targetAlias];
  const { render, advance } = expressionPlan(session, [...(syntax.update?.assignments.map(item => item.expression) ?? []),
    ...(syntax.insert?.expressions ?? [])], aliases);
  const keys = target.fields.filter(field => field.pk).sort((a, b) => a.pk - b.pk).map(field => field.name);
  if (!keys.length) {
    const hidden = ['ROWID', '_ROWID_', 'OID'].find(name => !target.fields.some(field => field.name.toUpperCase() === name));
    if (!hidden) fail(900);
    keys.push(hidden);
  }
  const alias = quoteName(syntax.targetAlias);
  const targetSource = `${target.table.name} ${alias}`;
  const keyFields = keys.map(quoteName);
  const keySource = keys.map(name => alias + '.' + quoteName(name));
  const indexParameters = keys.map((_, index) => '$ORA_LITE_KEY_' + index);
  const keyWhere = keySource.map((name, index) => name + ' IS ' + indexParameters[index]).join(' AND ');
  const readOptions = { readTarget: target.table };
  const match = prepared(session, `SELECT ${keySource.join(', ')} FROM ${targetSource} CROSS JOIN ${source.from}
    WHERE ${predicate(syntax.on, session, aliases)}`, readOptions);
  const writes = syntax.update ? updatePlan() : null;
  if (syntax.insert) {
    const readsTarget = expression => targetColumns(expression, syntax.targetAlias, target, source).size > 0;
    if (syntax.insert.expressions.some(readsTarget)) fail(38101, 'Invalid column in the INSERT VALUES Clause');
    if (syntax.insert.filter && readsTarget(syntax.insert.filter)) fail(38102, 'Invalid column in the INSERT WHERE Clause');
  }
  const insert = syntax.insert ? insertPlan({ ...syntax.insert, target }, source, session, render) : null;

  function updatePlan() {
    const { assignments, filter, remove } = syntax.update;
    const columns = distinctColumns(assignments.map(item => item.column));
    const onColumns = targetColumns(syntax.on, syntax.targetAlias, target, source);
    const expressions = assignments.map(({ column, expression }) => {
      target.checkColumn(column);
      if (onColumns.has(column)) fail(38104, 'Columns referenced in the ON Clause cannot be updated');
      target.require('UPDATE', column);
      const useDefault = expression.length === 1 && keyword(expression[0], 'DEFAULT');
      return target.value('UPDATE', useDefault ? target.metadata.get(column).defaultSql ?? 'NULL' : render(expression), column, useDefault);
    });
    const old = columns.map(name => alias + '.' + quoteName(name));
    const next = prepared(session, `SELECT ${old.join(', ')}, ${expressions.join(', ')}
      FROM ${targetSource} CROSS JOIN ${source.from} WHERE ${keyWhere} AND (${predicate(filter, session, aliases)})`, readOptions);
    const parameters = columns.map((_, index) => '$ORA_LITE_VALUE_' + index);
    const set = columns.map((name, index) => quoteName(name) + '=' + parameters[index]).join(', ');
    const update = prepared(session, `UPDATE ${target.table.name} AS ${alias} SET ${set} WHERE ${keyWhere} RETURNING ${keyFields.join(', ')}`,
      { target: target.table, verb: 'UPDATE', columns });
    let removeIf;
    let deleteRow;
    if (remove) {
      target.require('DELETE');
      removeIf = prepared(session, `SELECT 1 FROM ${targetSource} CROSS JOIN ${source.from}
        WHERE ${keyWhere} AND (${predicate(remove, session, aliases)})`, readOptions);
      deleteRow = prepared(session, `DELETE FROM ${target.table.name} AS ${alias} WHERE ${keyWhere}`,
        { target: target.table, verb: 'DELETE' });
    }
    return { next, parameters, length: columns.length, update, removeIf, deleteRow };
  }

  const scoped = (row, values) => Object.assign({ ...row },
    Object.fromEntries(indexParameters.map((name, index) => [name, values[index]])));
  return { source, apply: (rows, base, limits) => {
    const matchedRows = rows.map(values => {
      const keys = [];
      for (const key of match.iterate(source.binds(base, values, 0n))) {
        limits.add(key);
        keys.push(key);
      }
      return keys;
    });
    const changed = new Map();
    let count = 0;
    let rowNumber = 0n;
    for (const [index, sourceRow] of rows.entries()) {
      const matches = matchedRows[index];
      const nextRow = () => {
        const row = source.binds(base, sourceRow, ++rowNumber);
        advance(row);
        return row;
      };
      if (!matches.length) {
        if (insert) count += insert(nextRow());
        continue;
      }
      if (!writes) continue;
      for (const original of matches) {
        const row = nextRow();
        const id = keySignature(original);
        const previous = changed.get(id);
        if (previous?.deleted) fail(30926, 'unable to get a stable set of rows in the source tables');
        const values = scoped(row, previous?.keys ?? original);
        const proposed = writes.next.get(values);
        if (!proposed) continue;
        const replacements = proposed.slice(writes.length);
        const differs = replacements.some((value, i) => !equalValue(value, proposed[i]));
        if (previous?.differs) fail(30926, 'unable to get a stable set of rows in the source tables');
        for (const [i, name] of writes.parameters.entries()) values[name] = replacements[i];
        const updated = session.checkedDml('UPDATE', () => writes.update.get(values));
        if (!updated) continue;
        const after = scoped(row, updated);
        const deleted = Boolean(writes.removeIf?.get(after));
        if (deleted) session.checkedDml('DELETE', () => writes.deleteRow.run(after));
        changed.set(id, { keys: updated, differs: Boolean(previous?.differs || differs), deleted });
        count++;
      }
    }
    return count;
  } };
}

function workLimit() {
  let count = 0;
  let bytes = 0;
  return {
    add(row) {
      count++;
      for (const value of row) {
        bytes += typeof value === 'string' ? Buffer.byteLength(value) : value instanceof Uint8Array ? value.byteLength : 16;
      }
      if (count > 100_000 || bytes > 16 * 1024 * 1024) fail(4030, 'compound DML exceeds the supported working set');
    }
  };
}

export function isCompoundDml(tokens) {
  return keyword(tokens[0], 'MERGE') ||
    (keyword(tokens[0], 'INSERT') && (keyword(tokens[1], 'ALL') || keyword(tokens[1], 'FIRST')));
}

export function prepareCompoundDml(input, values, session) {
  const { tokens, parameters } = namedParameters(input, values);
  const plan = keyword(tokens[0], 'MERGE') ? mergePlan(tokens, session) : multiInsert(tokens, session);
  return () => {
    const limits = workLimit();
    const rows = [];
    for (const row of plan.source.statement.iterate(parameters)) {
      limits.add(row);
      rows.push(row);
    }
    session.rowSequences.clear();
    return plan.apply(rows, parameters, workLimit());
  };
}
