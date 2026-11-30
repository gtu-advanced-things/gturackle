import { fail } from './errors.js';
import { identifier, keyword, splitTopLevel, symbol } from './sql.js';

const aggregates = new Set(['AVG', 'COUNT', 'LISTAGG', 'MAX', 'MIN', 'STDDEV', 'SUM', 'VARIANCE']);

export function transactionMode(tokens) {
  if (!keyword(tokens[0], 'SET') || !keyword(tokens[1], 'TRANSACTION')) return null;
  let index = 2;
  let readOnly = false;
  if (keyword(tokens[index], 'READ')) {
    if (!keyword(tokens[index + 1], 'ONLY') && !keyword(tokens[index + 1], 'WRITE')) fail(2178, 'correct syntax is: SET TRANSACTION READ { ONLY | WRITE }');
    readOnly = keyword(tokens[index + 1], 'ONLY');
    index += 2;
  } else if (keyword(tokens[index], 'ISOLATION')) {
    const error = 'valid options: ISOLATION LEVEL { SERIALIZABLE | READ COMMITTED }';
    if (!keyword(tokens[index + 1], 'LEVEL')) fail(2179, error);
    index += 2;
    if (keyword(tokens[index], 'SERIALIZABLE')) index++;
    else if (keyword(tokens[index], 'READ') && keyword(tokens[index + 1], 'COMMITTED')) index += 2;
    else fail(2179, error);
  }
  if (keyword(tokens[index], 'NAME')) {
    if (tokens[index + 1]?.kind !== 'string') fail(922, 'missing or invalid option');
    if (Buffer.byteLength(tokens[index + 1].value) > 255) fail(12038, 'string literal has unexpected length');
    index += 2;
  }
  if (index === 2) fail(900);
  if (index !== tokens.length) fail(933);
  return { readOnly };
}

function columnReference(tokens) {
  return tokens.length > 0 && tokens.length <= 5 && tokens.length % 2 === 1 &&
    tokens.every((token, index) => index % 2 === 0 ? identifier(token) : symbol(token, '.'));
}

function lockOptions(clauses) {
  let index = 0;
  let columns = [];
  if (keyword(clauses[0], 'OF')) {
    const end = clauses.findIndex(token => ['NOWAIT', 'WAIT', 'SKIP'].some(word => keyword(token, word)));
    columns = splitTopLevel(clauses.slice(1, end < 0 ? undefined : end));
    if (columns.some(tokens => !columnReference(tokens))) fail(904);
    index = end < 0 ? clauses.length : end;
  }
  if (keyword(clauses[index], 'WAIT')) {
    const timeout = clauses[index + 1];
    if (!timeout || symbol(timeout, '-')) fail(30005, 'missing or invalid WAIT interval');
    if (timeout.kind !== 'number' || !/^\d+$/.test(timeout.value)) fail(2017, 'integer value required');
    if (BigInt(timeout.value) > 0xffff_ffffn) fail(30005, 'missing or invalid WAIT interval');
    index += 2;
  } else if (keyword(clauses[index], 'NOWAIT')) index++;
  else if (keyword(clauses[index], 'SKIP') && keyword(clauses[index + 1], 'LOCKED')) index += 2;
  if (index !== clauses.length) fail(933);
  return columns;
}

export function queryLock(tokens) {
  let depth = 0;
  let from = -1;
  let order = -1;
  let limited = false;
  let grouped = false;
  let aggregate = false;
  let setOperator = false;
  for (const [index, token] of tokens.entries()) {
    if (symbol(token, '(')) depth++;
    else if (symbol(token, ')')) depth--;
    if (keyword(token, 'FOR') && keyword(tokens[index + 1], 'UPDATE')) {
      if (depth !== 0) fail(907);
      if (limited) fail(2014, 'cannot select FOR UPDATE from view with DISTINCT, GROUP BY, etc.');
      if (grouped || aggregate || setOperator) fail(1786, 'FOR UPDATE of this query expression is not allowed');
      return { tokens: tokens.slice(0, index), columns: lockOptions(tokens.slice(index + 2)),
        from, order: order < 0 ? index : order };
    }
    if (depth !== 0) continue;
    if (keyword(token, 'FROM') && from < 0) from = index;
    if (keyword(token, 'ORDER') && keyword(tokens[index + 1], 'BY')) order = index;
    if (['FETCH', 'OFFSET'].some(word => keyword(token, word))) limited = true;
    if (['GROUP', 'HAVING', 'DISTINCT', 'UNIQUE'].some(word => keyword(token, word))) grouped = true;
    if (['UNION', 'INTERSECT', 'MINUS', 'EXCEPT'].some(word => keyword(token, word))) setOperator = true;
    if (from < 0 && token.kind === 'word' && aggregates.has(token.value) && symbol(tokens[index + 1], '(')) aggregate = true;
  }
  return null;
}
