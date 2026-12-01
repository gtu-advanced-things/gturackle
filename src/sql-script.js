import { keyword, symbol, tokenize } from './sql.js';

const programKinds = ['PROCEDURE', 'FUNCTION', 'TRIGGER', 'PACKAGE', 'TYPE'];

function programStart(tokens, first) {
  const token = tokens[first];
  if (['BEGIN', 'DECLARE'].some(word => keyword(token, word))) return true;
  if (!keyword(token, 'CREATE')) return false;
  let index = first + 1;
  if (keyword(tokens[index], 'OR') && keyword(tokens[index + 1], 'REPLACE')) index += 2;
  if (['EDITIONABLE', 'NONEDITIONABLE'].some(word => keyword(tokens[index], word))) index++;
  return programKinds.some(word => keyword(tokens[index], word));
}

function lineNumber(source, offset) {
  return source.slice(0, offset).split('\n').length;
}

export function decodeSql(bytes) {
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
    : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
  return new TextDecoder(encoding, { fatal: true }).decode(bytes);
}

export function* scriptStatements(source) {
  let tokens;
  try {
    tokens = tokenize(source);
  } catch (error) {
    error.scriptLine = lineNumber(source, Math.max(0, error.offset - 1));
    throw error;
  }
  let first = null;
  let program = false;
  let lastStart = 0;
  let line = 1;
  const position = offset => {
    line += source.slice(lastStart, offset).split('\n').length - 1;
    lastStart = offset;
    return line;
  };
  for (const [index, token] of tokens.entries()) {
    const at = token.offset - 1;
    let slash = false;
    if (symbol(token, '/')) {
      const lineStart = source.lastIndexOf('\n', at - 1) + 1;
      const newline = source.indexOf('\n', at);
      slash = source.slice(lineStart, newline < 0 ? undefined : newline).trim() === '/';
    }
    if (slash || symbol(token, ';') && !program) {
      if (first !== null) yield { sql: source.slice(first, at).trimEnd(), line: position(first) };
      first = null;
      program = false;
    } else if (first === null) {
      first = at;
      program = programStart(tokens, index);
    }
  }
  if (first !== null) yield { sql: source.slice(first).trimEnd(), line: position(first) };
}

export function executeScript(session, source, label, onResult = () => {}) {
  let line = 1;
  try {
    for (const statement of scriptStatements(source)) {
      line = statement.line;
      onResult(session.execute(statement.sql));
    }
    session.commit();
  } catch (error) {
    session.rollback();
    throw new Error(`${label}:${error.scriptLine ?? line}: ${error.message}`, { cause: error });
  }
}
