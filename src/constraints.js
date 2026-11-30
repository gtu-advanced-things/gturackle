import { identifier, keyword, splitTopLevel, symbol, tokenize } from './sql.js';

const tableConstraint = token => ['CONSTRAINT', 'PRIMARY', 'FOREIGN', 'UNIQUE', 'CHECK']
  .some(word => keyword(token, word));

function parentheses(tokens, start) {
  if (!symbol(tokens[start], '(')) return [];
  let depth = 0;
  for (let index = start; index < tokens.length; index++) {
    if (symbol(tokens[index], '(')) depth++;
    if (symbol(tokens[index], ')') && --depth === 0) return tokens.slice(start + 1, index);
  }
  return [];
}

function columnsAt(tokens, start) {
  const entries = parentheses(tokens, start);
  return entries.length ? splitTopLevel(entries).flatMap(([column]) => identifier(column) ? [column.value] : []) : [];
}

function clause(tokens, word, start = 0) {
  let depth = 0;
  for (let index = start; index < tokens.length; index++) {
    if (depth === 0 && keyword(tokens[index], word)) return index;
    if (symbol(tokens[index], '(')) depth++;
    if (symbol(tokens[index], ')')) depth--;
  }
  return -1;
}

function references(tokens, from) {
  const start = clause(tokens, 'REFERENCES', from);
  if (start < 0 || !identifier(tokens[start + 1])) return {};
  const end = clause(tokens, 'CONSTRAINT', start + 2);
  const tail = tokens.slice(start + 2, end < 0 ? undefined : end);
  const on = tail.findIndex((token, index) => keyword(token, 'ON') && keyword(tail[index + 1], 'DELETE'));
  const cascade = on >= 0 && keyword(tail[on + 2], 'CASCADE');
  const setNull = on >= 0 && keyword(tail[on + 2], 'SET') && keyword(tail[on + 3], 'NULL');
  const deferrable = clause(tail, 'DEFERRABLE');
  return {
    parent: tokens[start + 1].value,
    parentColumns: columnsAt(tokens, start + 2),
    deleteRule: cascade ? 'CASCADE' : setNull ? 'SET NULL' : 'NO ACTION',
    deferrable: deferrable >= 0 && !keyword(tail[deferrable - 1], 'NOT'),
    deferred: tail.some((token, index) => keyword(token, 'INITIALLY') && keyword(tail[index + 1], 'DEFERRED'))
  };
}

export function constraintMetadata(sql, rootPage) {
  if (!sql) return '[]';
  const tokens = tokenize(sql);
  const entries = parentheses(tokens, tokens.findIndex(token => symbol(token, '(')));
  if (!entries.length) return '[]';
  const definitions = splitTopLevel(entries);
  const columns = new Set(definitions.filter(([first]) => identifier(first) && !tableConstraint(first)).map(([first]) => first.value));
  const result = [];
  for (const definition of definitions) {
    const inline = !tableConstraint(definition[0]);
    const column = inline ? definition[0].value : null;
    let depth = 0;
    let name;
    for (let index = inline ? 1 : 0; index < definition.length; index++) {
      const token = definition[index];
      if (symbol(token, '(')) depth++;
      if (symbol(token, ')')) depth--;
      if (depth !== 0) continue;
      if (keyword(token, 'CONSTRAINT')) {
        name = definition[++index]?.value;
        continue;
      }
      let type;
      let fields;
      if (keyword(token, 'PRIMARY') && keyword(definition[index + 1], 'KEY')) {
        type = 'P';
        fields = columnsAt(definition, index + 2);
      } else if (keyword(token, 'UNIQUE')) {
        type = 'U';
        fields = columnsAt(definition, index + 1);
      } else if ((!inline && keyword(token, 'FOREIGN')) || (inline && keyword(token, 'REFERENCES'))) {
        type = 'R';
        fields = inline ? [column] : columnsAt(definition, index + 2);
      } else if (keyword(token, 'CHECK')) {
        type = 'C';
        fields = [...new Set(parentheses(definition, index + 1)
          .filter(part => identifier(part) && columns.has(part.value)).map(part => part.value))];
      } else if (inline && keyword(token, 'NOT') && keyword(definition[index + 1], 'NULL')) {
        type = 'C';
        fields = [column];
      }
      if (!type) continue;
      if (name?.startsWith('ORA_LITE_')) {
        const defaultOnNull = name.startsWith('ORA_LITE_DON_') && type === 'C';
        name = undefined;
        if (!defaultOnNull) continue;
      }
      if (inline && fields.length === 0) fields = [column];
      const generated = name === undefined;
      result.push({
        name: name ?? ('SYS_C' + (BigInt(rootPage) * 16384n + BigInt(result.length))),
        type,
        columns: fields,
        generated,
        ...(type === 'R' ? references(definition, index) : {})
      });
      name = undefined;
    }
  }
  return JSON.stringify(result);
}

export function withoutReferences(sql, parent) {
  const tokens = tokenize(sql);
  const open = tokens.findIndex(token => symbol(token, '('));
  const contents = parentheses(tokens, open);
  const close = tokens[open + contents.length + 1];
  if (!close || !contents.length) return sql;
  let changed = false;
  const parts = [];
  for (const definition of splitTopLevel(contents)) {
    const reference = clause(definition, 'REFERENCES');
    const start = definition[0].offset - 1;
    const endToken = tokens[tokens.indexOf(definition.at(-1)) + 1];
    const end = endToken.offset - 1;
    if (reference < 0 || definition[reference + 1]?.value !== parent) {
      parts.push(sql.slice(start, end).trimEnd());
      continue;
    }
    changed = true;
    if (tableConstraint(definition[0])) continue;
    const named = keyword(definition[reference - 2], 'CONSTRAINT');
    const removedAt = definition[reference - (named ? 2 : 0)].offset - 1;
    let next = reference + 2;
    if (symbol(definition[next], '(')) next += parentheses(definition, next).length + 2;
    while (next < definition.length) {
      if (keyword(definition[next], 'ON') && ['DELETE', 'UPDATE'].some(word => keyword(definition[next + 1], word))) {
        next += keyword(definition[next + 2], 'SET') || keyword(definition[next + 2], 'NO') ? 4 : 3;
      } else if (keyword(definition[next], 'NOT') && keyword(definition[next + 1], 'DEFERRABLE')) next += 2;
      else if (keyword(definition[next], 'DEFERRABLE')) next++;
      else if (keyword(definition[next], 'INITIALLY')) next += 2;
      else break;
    }
    const suffix = definition[next]?.offset;
    parts.push(sql.slice(start, removedAt).trimEnd() + (suffix ? ' ' + sql.slice(suffix - 1, end).trim() : ''));
  }
  return changed ? sql.slice(0, tokens[open].offset) + parts.join(', ') + sql.slice(close.offset - 1) : sql;
}

export function hasExplicitNotNull(sql, column) {
  if (!sql) return false;
  const tokens = tokenize(sql);
  const contents = parentheses(tokens, tokens.findIndex(token => symbol(token, '(')));
  const definition = splitTopLevel(contents).find(([name]) => identifier(name) && name.value === column);
  if (!definition) return false;
  let depth = 0;
  return definition.some((token, index) => {
    if (symbol(token, '(')) depth++;
    if (symbol(token, ')')) depth--;
    return depth === 0 && keyword(token, 'NOT') && keyword(definition[index + 1], 'NULL');
  });
}

export function replaceColumnDefinition(sql, column, replacement) {
  const tokens = tokenize(sql);
  const contents = parentheses(tokens, tokens.findIndex(token => symbol(token, '(')));
  const definition = splitTopLevel(contents).find(([name]) => identifier(name) && name.value === column);
  if (!definition) return sql;
  const start = definition[0].offset - 1;
  const end = tokens[tokens.indexOf(definition.at(-1)) + 1].offset - 1;
  const next = typeof replacement === 'function' ? replacement(definition, end) : replacement;
  return sql.slice(0, start) + next + sql.slice(end);
}

export function withoutIdentity(sql, column) {
  return replaceColumnDefinition(sql, column, (tokens, end) => {
    const index = clause(tokens, 'DEFAULT');
    if (index < 0 || !symbol(tokens[index + 1], '(')) return sql.slice(tokens[0].offset - 1, end);
    const functionTokens = parentheses(tokens, index + 1);
    if (!functionTokens.some(token => keyword(token, 'ORA_LITE_SEQ_GENERATE'))) {
      return sql.slice(tokens[0].offset - 1, end);
    }
    const afterDefault = index + functionTokens.length + 3;
    const nullAt = clause(tokens, 'NOT', afterDefault);
    const first = sql.slice(tokens[0].offset - 1, tokens[index].offset - 1);
    if (nullAt < 0 || !keyword(tokens[nullAt + 1], 'NULL')) {
      return first + sql.slice((tokens[afterDefault]?.offset ?? end + 1) - 1, end);
    }
    const nullStart = keyword(tokens[nullAt - 2], 'CONSTRAINT') ? nullAt - 2 : nullAt;
    return first + sql.slice(tokens[afterDefault].offset - 1, tokens[nullStart].offset - 1) +
      sql.slice((tokens[nullAt + 2]?.offset ?? end + 1) - 1, end);
  });
}

export function defaultOnNullColumns(sql) {
  const columns = new Set();
  if (!sql?.includes('ORA_LITE_DON_')) return columns;
  const tokens = tokenize(sql);
  const contents = parentheses(tokens, tokens.findIndex(token => symbol(token, '(')));
  for (const definition of splitTopLevel(contents)) {
    if (definition.some((token, index) => keyword(token, 'CONSTRAINT') &&
        /^ORA_LITE_DON_\d+$/.test(definition[index + 1]?.value ?? ''))) columns.add(definition[0].value);
  }
  return columns;
}
