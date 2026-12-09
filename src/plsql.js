import { OracleError, fail } from './errors.js';
import { decimal, scaleTo } from './number.js';
import { identifier, keyword, quoteName, requireName, splitTopLevel, symbol, tokenize } from './sql.js';

export const programTable = 'ORA_LITE_PROGRAMS';
export const programPrivileges = ['CREATE PROCEDURE', 'CREATE ANY PROCEDURE', 'ALTER ANY PROCEDURE',
  'DROP ANY PROCEDURE', 'EXECUTE ANY PROCEDURE'];
export const programDefinition = `
  CREATE TABLE IF NOT EXISTS ORA_LITE_PROGRAMS (
    OWNER TEXT NOT NULL, NAME TEXT NOT NULL, KIND TEXT NOT NULL,
    AUTHID TEXT NOT NULL, SOURCE TEXT NOT NULL, PLAN TEXT NOT NULL, PRIMARY KEY (OWNER,NAME)
  );
`;

const catalogRoutines = `(
  SELECT OWNER,NAME,KIND,AUTHID,PLAN,rowid OBJECT_ID,NULL PACKAGE_NAME,1 SUBPROGRAM_ID
  FROM ORA_LITE_PROGRAMS WHERE KIND IN ('PROCEDURE','FUNCTION')
  UNION ALL
  SELECT p.OWNER,json_extract(j.value,'$.name'),json_extract(j.value,'$.routineKind'),
    p.AUTHID,json_extract(j.value,'$.plan'),p.rowid,p.NAME,j.key+1
  FROM ORA_LITE_PROGRAMS p,json_each(p.PLAN,'$.spec.declarations') j
  WHERE p.KIND='PACKAGE' AND json_extract(j.value,'$.kind')='routine'
)`;

export const programViews = ['USER', 'ALL', 'DBA'].map(scope => {
  const owner = scope === 'USER' ? '' : 'p.OWNER,';
  const visible = (packageName = 'p.NAME') => scope === 'USER' ? 'p.OWNER=ORA_LITE_USER()'
    : scope === 'ALL' ? `ORA_LITE_PROGRAM_VISIBLE(p.OWNER,${packageName})` : '1';
  return `
    CREATE VIEW ${scope}_PROCEDURES AS
      SELECT ${owner} COALESCE(p.PACKAGE_NAME,p.NAME) OBJECT_NAME,
        CASE WHEN p.PACKAGE_NAME IS NOT NULL THEN p.NAME END PROCEDURE_NAME,
        CASE WHEN p.PACKAGE_NAME IS NOT NULL THEN 'PACKAGE' ELSE p.KIND END OBJECT_TYPE,
        p.OBJECT_ID,p.SUBPROGRAM_ID,NULL OVERLOAD,p.AUTHID,
        'NO' AGGREGATE,'NO' PIPELINED,'NO' PARALLEL,NULL INTERFACE,'NO' DETERMINISTIC,'NO' RESULT_CACHE
      FROM ${catalogRoutines} p WHERE ${visible('COALESCE(p.PACKAGE_NAME,p.NAME)')}
      UNION ALL SELECT ${owner} p.NAME,NULL,'PACKAGE',p.rowid,0,NULL,p.AUTHID,
        'NO','NO','NO',NULL,'NO','NO' FROM ORA_LITE_PROGRAMS p
      WHERE p.KIND='PACKAGE' AND ${visible()};
    CREATE VIEW ${scope}_ARGUMENTS AS
      SELECT ${owner.replace('p.', '')} NAME OBJECT_NAME,OBJECT_ID,PACKAGE_NAME,ARGUMENT_NAME,POSITION,SEQUENCE,
        0 DATA_LEVEL,CASE WHEN PLS_TYPE='PLS_INTEGER' THEN 'BINARY_INTEGER'
          WHEN PLS_TYPE='BOOLEAN' THEN 'PL/SQL BOOLEAN' WHEN PLS_TYPE='VARCHAR' THEN 'VARCHAR2'
          WHEN PLS_TYPE IN ('INTEGER','INT') THEN 'NUMBER' ELSE PLS_TYPE END DATA_TYPE,
        DEFAULTED,IN_OUT,
        CASE PLS_TYPE WHEN 'NUMBER' THEN 22 WHEN 'DATE' THEN 7 END DATA_LENGTH,
        NULL DATA_PRECISION,NULL DATA_SCALE,CASE WHEN PLS_TYPE NOT IN ('VARCHAR','VARCHAR2','CHAR') THEN 0 END CHAR_LENGTH,
        CASE WHEN PLS_TYPE='NCLOB' THEN 'NCHAR_CS'
          WHEN PLS_TYPE IN ('VARCHAR','VARCHAR2','CHAR','CLOB') THEN 'CHAR_CS' END CHARACTER_SET_NAME,
        PLS_TYPE,SUBPROGRAM_ID,NULL OVERLOAD FROM (
        SELECT p.OWNER,p.NAME,p.PACKAGE_NAME,p.OBJECT_ID,p.SUBPROGRAM_ID,j.key+1 POSITION,
          1+(p.KIND='FUNCTION')+j.key SEQUENCE,
          json_extract(j.value,'$.name') ARGUMENT_NAME,json_extract(j.value,'$.type.name') PLS_TYPE,
          REPLACE(json_extract(j.value,'$.mode'),' ','/') IN_OUT,
          CASE WHEN json_type(j.value,'$.initial')='array' THEN 'Y' ELSE 'N' END DEFAULTED
        FROM ${catalogRoutines} p,json_each(p.PLAN,'$.parameters') j
        WHERE ${visible('COALESCE(p.PACKAGE_NAME,p.NAME)')}
        UNION ALL
        SELECT p.OWNER,p.NAME,p.PACKAGE_NAME,p.OBJECT_ID,p.SUBPROGRAM_ID,0,1,NULL,
          json_extract(p.PLAN,'$.result.name'),'OUT','N' FROM ${catalogRoutines} p
        WHERE p.KIND='FUNCTION' AND ${visible('COALESCE(p.PACKAGE_NAME,p.NAME)')}
      ) args;
    CREATE VIEW ${scope}_SOURCE AS SELECT ${owner} p.NAME,p.KIND TYPE,j.key+1 LINE,j.value TEXT
      FROM ORA_LITE_PROGRAMS p,json_each(p.SOURCE) j WHERE ${visible()}
      UNION ALL SELECT ${owner} p.NAME,'PACKAGE BODY',j.key+1,j.value
      FROM ORA_LITE_PROGRAMS p,json_each(p.PLAN,'$.bodySource') j WHERE p.KIND='PACKAGE' AND ${visible()}
      UNION ALL SELECT ${owner} p.NAME,'TRIGGER',j.key+1,j.value
      FROM ORA_LITE_TRIGGERS p,json_each(p.SOURCE) j WHERE ${scope === 'USER' ? 'p.OWNER=ORA_LITE_USER()' :
        scope === 'ALL' ? '(p.OWNER=ORA_LITE_USER() OR ORA_LITE_VISIBLE(p.BASE_OWNER,p.BASE_NAME))' : '1'};
  `;
}).join('');

const kinds = ['PROCEDURE', 'FUNCTION', 'PACKAGE'];
const parameterTypes = new Set(['NUMBER', 'INTEGER', 'INT', 'PLS_INTEGER', 'BINARY_INTEGER', 'VARCHAR2', 'VARCHAR', 'CHAR', 'BOOLEAN', 'DATE', 'TIMESTAMP', 'RAW', 'CLOB', 'NCLOB', 'BLOB', 'SYS_REFCURSOR']);
const dml = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE']);
const predefined = new Map(Object.entries({
  NO_DATA_FOUND: 1403, TOO_MANY_ROWS: 1422, ZERO_DIVIDE: 1476, DUP_VAL_ON_INDEX: 1, VALUE_ERROR: 6502,
  INVALID_NUMBER: 1722, PROGRAM_ERROR: 6501, STORAGE_ERROR: 6500
}));

const problem = token => fail(6550, undefined, token?.offset);

function topLevel(tokens, start, match) {
  let depth = 0;
  let cases = 0;
  for (let index = start; index < tokens.length; index++) {
    const token = tokens[index];
    if (depth === 0 && cases === 0 && match(token)) return index;
    if (symbol(token, '(')) depth++;
    if (symbol(token, ')')) depth--;
    if (keyword(token, 'CASE')) cases++;
    if (keyword(token, 'END') && cases) cases--;
  }
  return -1;
}

export function programArguments(tokens) {
  if (!tokens.length) return [];
  let named = false;
  const seen = new Set();
  return splitTopLevel(tokens).map(part => {
    const name = symbol(part[1], '=>') ? requireName(part[0], 6550) : null;
    const expr = name === null ? part : part.slice(2);
    if (!expr.length || (name === null && named) || seen.has(name)) problem(part[0]);
    if (name !== null) {
      named = true;
      seen.add(name);
    }
    return { name, expr };
  });
}

class Parser {
  constructor(tokens, trigger = false) {
    this.trigger = trigger;
    this.tokens = tokens;
    this.index = 0;
    this.depth = 0;
    this.loops = 0;
  }

  get next() { return this.tokens[this.index]; }
  at(...words) { return words.some(word => keyword(this.next, word)); }
  take(word) {
    if (!this.at(word)) return false;
    this.index++;
    return true;
  }
  expect(word) {
    if (!this.take(word)) problem(this.next);
  }
  punct(value) {
    if (!symbol(this.next, value)) return false;
    this.index++;
    return true;
  }
  require(value) {
    if (!this.punct(value)) problem(this.next);
  }
  name() { return requireName(this.tokens[this.index++], 6550); }
  qualified() {
    const first = this.name();
    if (!this.punct('.')) return { owner: null, name: first };
    const second = this.name();
    if (this.punct('.')) return { schema:first, owner: second, name: this.name(), system:first==='SYS' };
    return { owner: first, name: second };
  }
  finish() {
    if (this.next) problem(this.next);
  }
  until(...stops) {
    const at = topLevel(this.tokens, this.index, token => stops.some(stop => keyword(token, stop) || symbol(token, stop)));
    if (at < 0) problem(this.next);
    const expr = this.tokens.slice(this.index, at);
    this.index = at;
    return expr;
  }
  expression(...stops) {
    const expr = this.until(...stops);
    if (!expr.length) problem(this.next);
    return expr;
  }
  type({ constrained = true } = {}) {
    let name = this.name();
    const path = [name];
    while (this.punct('.')) path.push(this.name());
    if (this.punct('%')) {
      const anchor = this.name();
      if (!['TYPE','ROWTYPE'].includes(anchor)) problem();
      return {name:'ANCHOR', path, row:anchor==='ROWTYPE'};
    }
    if(name==='SYS_REFCURSOR')return {name:'REFCURSOR'};
    if (path.length>1)return {name:'NAMED',path};
    if (!parameterTypes.has(name)) return {name:'NAMED',reference:name};
    const limits = [];
    if (this.punct('(')) {
      if (!constrained || !['NUMBER', 'VARCHAR2', 'VARCHAR', 'CHAR', 'RAW', 'TIMESTAMP'].includes(name)) problem(this.next);
      do {
        const negative = this.punct('-');
        const size = this.tokens[this.index++];
        if (size?.kind !== 'number' || !/^\d+$/.test(size.value)) problem(size);
        limits.push(Number(size.value) * (negative ? -1 : 1));
      } while (this.punct(','));
      this.require(')');
      const [size, scale] = limits;
      if (size < (name === 'TIMESTAMP' ? 0 : 1) || size > (name === 'NUMBER' ? 38 : name === 'TIMESTAMP' ? 9 : 32767)
          || (limits.length > 1 && (name !== 'NUMBER' || limits.length !== 2 || scale < -84 || scale > 127))) problem(this.next);
    }
    if (name === 'TIMESTAMP' && this.take('WITH')) {
      const local = this.take('LOCAL');
      this.expect('TIME');
      this.expect('ZONE');
      name = local ? 'TIMESTAMPLTZ' : 'TIMESTAMPTZ';
    }
    const notNull = constrained && this.take('NOT');
    if (notNull) this.expect('NULL');
    return { name, limits, notNull };
  }
  initializer(...stops) {
    return this.take('DEFAULT') || this.punct(':=') ? this.expression(...stops) : null;
  }
  declarations(stops = ['BEGIN']) {
    const variables = [];
    const names = new Set();
    while (!this.at(...stops)) {
      if (this.take('PRAGMA')) {
        this.expect('EXCEPTION_INIT');this.require('(');
        const name=this.name();this.require(',');const negative=this.punct('-');
        const token=this.tokens[this.index++];
        if(token?.kind!=='number'||!/^\d+$/.test(token.value))problem(token);
        const code=Number(token.value)*(negative?-1:1);
        if(code!==100&&(code>=0||code<=-10000000||code===-1403))problem(token);
        this.require(')');this.require(';');
        const declaration=variables.find(v=>v.name===name&&v.type?.name==='EXCEPTION');
        if(!declaration)problem();declaration.type.code=code===100?1403:-code;
        continue;
      }
      if(this.at('PROCEDURE','FUNCTION')) {
        const kind=this.tokens[this.index++].value,name=this.name(),parameters=this.parameters();
        const result=kind==='FUNCTION'?(this.expect('RETURN'),this.type({constrained:false})):null;
        let block=null;
        if(!this.punct(';')){if(!this.take('IS'))this.expect('AS');block=this.block(this.declarations(),name);}
        variables.push({kind:'routine',name,routineKind:kind,plan:{parameters,result,block}});continue;
      }
      if (this.take('TYPE')) {
        const name = this.name(); if(names.has(name))problem(); names.add(name);this.expect('IS');
        let type;
        if(this.take('REF')) {
          this.expect('CURSOR');type={name:'REFCURSOR'};
        } else if(this.take('RECORD')) {
          this.require('(');const fields=[];
          do {const name=this.name(),type=this.type(),initial=this.initializer(',',')');fields.push({name,type,initial});}while(this.punct(','));
          this.require(')');type={name:'RECORD',fields};
        } else {
          let limit=null;
          if(this.take('VARRAY')||this.take('VARYING')) {
            this.take('ARRAY');this.require('(');limit=Number(this.tokens[this.index++]?.value);this.require(')');
          } else this.expect('TABLE');
          this.expect('OF');const element=this.type();let key=null;
          if(this.take('INDEX')){this.expect('BY');key=this.type();}
          type={name:'COLLECTION',element,key,limit};
        }
        this.require(';');variables.push({kind:'type',name,type});continue;
      }
      if (this.take('CURSOR')) {
        const name = this.name();
        if (names.has(name)) problem(); names.add(name);
        const parameters = this.parameters(); this.expect('IS');
        const query = this.expression(';'); this.require(';');
        variables.push({name, type:{name:'CURSOR'}, parameters, query});
        continue;
      }
      const name = this.name();
      if (names.has(name)) problem(this.next);
      names.add(name);
      const constant = this.take('CONSTANT');
      const type = this.take('EXCEPTION') ? { name: 'EXCEPTION' } : this.type();
      const initial = this.initializer(';');
      if ((constant || type.notNull) && !initial || type.name === 'EXCEPTION' && (constant || initial)) problem(this.next);
      if (['VARCHAR2', 'VARCHAR', 'RAW'].includes(type.name) && !type.limits.length) problem(this.next);
      this.require(';');
      variables.push({ name, type, initial, constant });
    }
    return variables;
  }
  parameters() {
    if (!this.punct('(')) return [];
    const parameters = [];
    const names = new Set();
    if (this.punct(')')) return parameters;
    do {
      const name = this.name();
      if (names.has(name)) problem(this.next);
      names.add(name);
      let mode = 'IN';
      if (this.take('IN')) {
        if (this.take('OUT')) mode = 'IN OUT';
      } else if (this.take('OUT')) mode = 'OUT';
      const type = this.type({ constrained: false });
      const initial = this.initializer(',', ')');
      if (initial && mode !== 'IN') problem(this.next);
      parameters.push({ name, mode, type, initial });
    } while (this.punct(','));
    this.require(')');
    return parameters;
  }
  block(variables, label = null) {
    this.expect('BEGIN');
    const body = this.list('EXCEPTION', 'END');
    const handlers = [];
    if (this.take('EXCEPTION')) {
      const seen = new Set();
      do {
        this.expect('WHEN');
        const names = [this.name()];
        while (this.take('OR')) names.push(this.name());
        if (seen.has('OTHERS') || (names.includes('OTHERS') && names.length !== 1)) problem(this.next);
        for (const name of names) {
          if (seen.has(name)) problem(this.next);
          seen.add(name);
        }
        this.expect('THEN');
        handlers.push({ names, body: this.list('WHEN', 'END') });
      } while (this.at('WHEN'));
    }
    this.expect('END');
    if (label !== null && this.next?.value === label && identifier(this.next)) this.index++;
    this.require(';');
    return { variables, body, handlers };
  }
  list(...stops) {
    const body = [];
    if (++this.depth > 64) problem(this.next);
    while (!this.at(...stops)) body.push(this.statement());
    this.depth--;
    if (!body.length) problem(this.next);
    return body;
  }
  conditional() {
    const branches = [];
    do {
      const condition = this.expression('THEN');
      this.expect('THEN');
      branches.push({ condition, body: this.list('ELSIF', 'ELSE', 'END') });
    } while (this.take('ELSIF'));
    const otherwise = this.take('ELSE') ? this.list('END') : [];
    this.expect('END');
    this.expect('IF');
    return { kind: 'if', branches, otherwise };
  }
  caseStatement() {
    const selector = this.at('WHEN') ? null : this.expression('WHEN');
    const branches = [];
    while (this.take('WHEN')) {
      const condition = this.expression('THEN'); this.expect('THEN');
      branches.push({ condition, body: this.list('WHEN', 'ELSE', 'END') });
    }
    const otherwise = this.take('ELSE') ? this.list('END') : null;
    this.expect('END'); this.expect('CASE');
    return { kind: 'case', selector, branches, otherwise };
  }
  dynamicStatement() {
    this.expect('IMMEDIATE');
    const sql = this.expression('BULK','INTO', 'USING', ';');
    const bulk=this.take('BULK');if(bulk)this.expect('COLLECT');
    const targets = this.take('INTO') ? splitTopLevel(this.expression('USING', ';')) : [];
    const using = this.take('USING') ? splitTopLevel(this.expression(';')).map(part => {
      let mode = 'IN';
      if (keyword(part[0], 'IN')) {part = part.slice(1); if (keyword(part[0], 'OUT')) {mode = 'IN OUT';part = part.slice(1);}}
      else if (keyword(part[0], 'OUT')) {mode = 'OUT';part = part.slice(1);}
      if (!part.length) problem();
      return { mode, expr: part };
    }) : [];
    return { kind: 'dynamic', sql, targets, using, bulk };
  }
  loop() {
    let condition = null;
    let range = null;
    if (this.take('WHILE')) condition = this.expression('LOOP');
    if (this.take('FOR')) {
      const name = this.name();
      this.expect('IN');
      const reverse = this.take('REVERSE');
      const lower = this.expression('..','LOOP');
      if (this.punct('..')) {
        const upper = this.expression('LOOP'); range = { name, reverse, lower, upper };
      } else {
        if (reverse) problem();
        range = {name, cursor:lower};
      }
    }
    this.expect('LOOP');
    this.loops++;
    const body = this.list('END');
    this.loops--;
    this.expect('END');
    this.expect('LOOP');
    return { kind: 'loop', condition, range, body };
  }
  statement() {
    if (this.at('DECLARE', 'BEGIN')) return {
      kind: 'block', block: this.block(this.take('DECLARE') ? this.declarations() : [])
    };
    let statement;
    if (this.next?.kind === 'bind' && this.trigger) {
      const alias = this.tokens[this.index++].value;
      this.require('.');
      const name = this.name();
      this.require(':=');
      statement = { kind: 'rowAssign', alias, name, expression: this.expression(';') };
    } else if (this.next?.kind === 'bind') {
      const name = this.tokens[this.index++].value;
      this.require(':=');
      statement = { kind: 'bindAssign', name, expression: this.expression(';') };
    } else if (this.take('NULL')) statement = { kind: 'null' };
    else if (this.take('OPEN')) {
      const target=this.next?.kind==='bind'?[this.tokens[this.index++]]:[this.tokens[this.index++]];
      if(!target[0] || target[0].kind!=='bind'&&!identifier(target[0]))problem();
      const name=target[0].value;
      if(this.take('FOR')) {
        const query=this.expression('USING',';');
        const using=this.take('USING')?programArguments(this.expression(';')):[];
        statement={kind:'cursorOpenFor',target,query,using};this.require(';');return statement;
      }
      const args = this.punct('(') ? programArguments(this.until(')')) : [];
      if (symbol(this.next, ')')) this.require(')');
      statement = {kind:'cursorOpen', name, args};
    } else if (this.take('CLOSE')) statement = {kind:'cursorClose',name:this.name()};
    else if (this.take('FETCH')) {
      const name = this.name();const bulk=this.take('BULK');if(bulk)this.expect('COLLECT');this.expect('INTO');
      const targets=splitTopLevel(this.expression('LIMIT',';'));
      const limit=this.take('LIMIT')?this.expression(';'):null;
      statement = {kind:'cursorFetch',name,targets,bulk,limit};
    }
    else if (this.take('FORALL')) {
      const name=this.name();this.expect('IN');let lower=null,upper=null,bounds=null;
      if(this.at('INDICES','VALUES')){
        const kind=this.tokens[this.index++].value;this.expect('OF');const collection=this.name();
        bounds={kind,collection};
        if(kind==='INDICES'&&this.take('BETWEEN')){lower=this.expression('AND');this.expect('AND');upper=this.expression('INSERT','UPDATE','DELETE','MERGE','SAVE');}
      }else{lower=this.expression('..');this.require('..');upper=this.expression('INSERT','UPDATE','DELETE','MERGE','SAVE');}
      const save=this.take('SAVE');if(save)this.expect('EXCEPTIONS');
      const sql=this.expression(';');if(!dml.has(sql[0]?.value))problem();
      statement={kind:'forall',name,lower,upper,bounds,save,sql};
    }
    else if (this.take('CASE')) statement = this.caseStatement();
    else if (this.take('EXECUTE')) statement = this.dynamicStatement();
    else if (this.take('IF')) statement = this.conditional();
    else if (this.at('WHILE', 'FOR', 'LOOP')) statement = this.loop();
    else if (this.at('EXIT', 'CONTINUE')) {
      if (!this.loops) problem(this.next);
      const kind = this.tokens[this.index++].value.toLowerCase();
      statement = { kind, condition: this.take('WHEN') ? this.expression(';') : null };
    } else if (this.take('RETURN')) statement = { kind: 'return', expression: this.until(';') };
    else if (this.take('RAISE')) statement = { kind: 'raise', name: symbol(this.next, ';') ? null : this.name() };
    else if (this.at('COMMIT', 'ROLLBACK')) {
      const command = this.tokens[this.index++].value;
      this.take('WORK');
      statement = { kind: 'transaction', command };
    } else if (this.at('SELECT', 'WITH')) {
      const select = this.expression('INTO', 'BULK', ';');
      const bulk=this.take('BULK');if(bulk)this.expect('COLLECT');this.expect('INTO');
      const targets = splitTopLevel(this.expression('FROM'));
      if (!this.at('FROM')) problem(this.next);
      statement = { kind: 'select', targets, bulk, sql: [...select, ...this.expression(';')] };
    } else if (this.next?.kind === 'word' && dml.has(this.next.value)) {
      statement = { kind: 'dml', sql: this.expression(';') };
    } else {
      const start=this.index,left=this.expression(':=',';');
      if(this.punct(':=')){
        statement={kind:'targetAssign',target:left,expression:this.expression(';')};
        this.require(';');return statement;
      }
      this.index=start;
      const reference = this.qualified();
      if (this.punct(':=')) {
        statement = { kind: 'assign', name: reference.name, reference, expression: this.expression(';') };
      } else {
        const args = this.punct('(') ? programArguments(this.until(')')) : null;
        if (args) this.require(')');
        if (args && this.punct(':=')) {
          if(args.length!==1||args[0].name!==null)problem();
          statement={kind:'elementAssign',reference,index:args[0].expr,expression:this.expression(';')};
        } else statement = { kind: 'call', reference, args: args ?? [] };
      }
    }
    this.require(';');
    return statement;
  }
}

export function anonymousProgram(tokens, { trigger = false, label = null } = {}) {
  const parser = new Parser(tokens, trigger);
  const variables = parser.take('DECLARE') ? parser.declarations() : [];
  const program = parser.block(variables, label);
  parser.finish();
  return program;
}

export function programCommand(tokens, sql) {
  const parser = new Parser(tokens);
  if (parser.take('CALL')) {
    const reference = parser.qualified();
    parser.require('(');
    const args = programArguments(parser.until(')'));
    parser.require(')');
    if (parser.next) fail(933, undefined, parser.next.offset);
    return { verb: 'CALL', reference, args };
  }
  if (!parser.at('CREATE', 'ALTER', 'DROP')) return null;
  const verb = tokens[parser.index++].value;
  const replace = verb === 'CREATE' && parser.take('OR');
  if (replace && !parser.take('REPLACE')) return null;
  const start = parser.index;
  if (!parser.at(...kinds)) return null;
  const kind = tokens[parser.index++].value;
  const body=kind==='PACKAGE'&&parser.take('BODY');
  const reference = parser.qualified();
  if (verb === 'ALTER') {parser.expect('COMPILE');if(kind==='PACKAGE'){parser.take('BODY')||parser.take('SPECIFICATION');}parser.take('DEBUG');}
  if (verb !== 'CREATE') {
    if (parser.next) fail(933, undefined, parser.next.offset);
    return { verb, kind, reference, body };
  }
  if (tokens.some(token => token.kind === 'bind')) fail(1027, 'bind variables not allowed for data definition operations');
  if(kind==='PACKAGE') {
    let authid='DEFINER';
    if(parser.take('AUTHID')){authid=parser.name();if(!['DEFINER','CURRENT_USER'].includes(authid))problem();}
    if(!parser.take('AS'))parser.expect('IS');
    const declarations=parser.declarations(body?['BEGIN','END']:['END']);let init=null;
    if(body&&parser.at('BEGIN'))init=parser.block([],reference.name);
    else {parser.expect('END');if(parser.next?.value===reference.name)parser.index++;parser.require(';');}
    parser.finish();
    if(!body&&declarations.some(d=>d.kind==='routine'&&d.plan.block))problem();
    const source=sql.slice(tokens[start].offset-1).match(/[^\n]*\n|[^\n]+$/g);
    return {verb,kind,body,replace,reference,authid,source,plan:{declarations,init}};
  }
  const parameters = parser.parameters();
  const result = kind === 'FUNCTION' ? (parser.expect('RETURN'), parser.type({ constrained: false })) : null;
  let authid = 'DEFINER';
  if (parser.take('AUTHID')) {
    authid = parser.name();
    if (!['DEFINER', 'CURRENT_USER'].includes(authid)) problem(parser.next);
  }
  if (!parser.take('AS')) parser.expect('IS');
  const block = parser.block(parser.declarations(), reference.name);
  parser.finish();
  const source = sql.slice(tokens[start].offset - 1).match(/[^\n]*\n|[^\n]+$/g);
  return { verb, kind, replace, reference, authid, source, plan: { parameters, result, block } };
}

class Frame {
  constructor(parent = null) {
    this.parent = parent;
    this.slots = new Map();
    this.types = new Map();
    this.routines = new Map();
  }
  findRoutine(name) {return this.routines.get(name) ?? this.parent?.findRoutine(name);}
  findType(name) {return this.types.get(name) ?? this.parent?.findType(name);}
  find(name) {
    return this.slots.get(name) ?? this.parent?.find(name);
  }
}

function mappedArguments(parameters, actual, code) {
  const values = new Map();
  actual.forEach(({ name, ...value }, index) => {
    const parameter = name === null ? parameters[index] : parameters.find(parameter => parameter.name === name);
    if (!parameter || values.has(parameter.name)) fail(code);
    values.set(parameter.name, value);
  });
  if (parameters.some(({ name, initial }) => !values.has(name) && !initial)) fail(code);
  return values;
}

function roundedIndex(value) {
  if (value === null) fail(6502);
  const index = scaleTo(decimal(value), 0);
  if (index < -2147483648n || index > 2147483647n) fail(1426);
  return index;
}

function routineCandidates(routine) {return [routine,...routine.overloads??[]];}

export function selectRoutine(routine,actual,frame=null) {
  if(!routine.overloads?.length)return routine;
  const family=type=>['VARCHAR','VARCHAR2','CHAR','NCHAR','NVARCHAR2','CLOB'].includes(type)?'TEXT'
    :['NUMBER','INTEGER','INT','PLS_INTEGER','BINARY_INTEGER','BINARY_FLOAT','BINARY_DOUBLE'].includes(type)?'NUMBER':type;
  const matches=[];
  for(const candidate of routineCandidates(routine)){
    const plan=JSON.parse(candidate.PLAN);let mapped;
    try{mapped=mappedArguments(plan.parameters,actual,6550);}catch(e){if(e instanceof OracleError)continue;throw e;}
    let score=0;
    for(const parameter of plan.parameters){
      const argument=mapped.get(parameter.name);if(!argument)continue;
      const expr=argument.expr;let type;
      if(expr?.length===1){
        type=expr[0].kind==='string'?'TEXT':expr[0].kind==='number'?'NUMBER':frame?.find(expr[0].value)?.type.name;
      }else if(Object.hasOwn(argument,'value')&&argument.value!==null){
        type=typeof argument.value==='string'?'TEXT':['number','bigint'].includes(typeof argument.value)?'NUMBER':null;
      }
      if(type&&family(type)===family(parameter.type.name))score++;
    }
    matches.push({candidate,score});
  }
  matches.sort((a,b)=>b.score-a.score);
  if(!matches.length||matches[1]?.score===matches[0].score)fail(6550,'wrong or ambiguous subprogram arguments');
  return matches[0].candidate;
}

export function programResultType(routine, names, actual=null) {
  routine=selectRoutine(routine,actual??names.map(name=>({name})));
  const { parameters, result } = JSON.parse(routine.PLAN);
  mappedArguments(parameters, names.map(name => ({ name })), 6553);
  if (parameters.some(({ mode }) => mode !== 'IN')) fail(6572, 'Function has out arguments');
  return result;
}

export class ProgramRuntime {
  constructor(session, bindings, { sql = false, trigger = null } = {}) {
    this.session = session;
    this.bindings = bindings;
    this.writtenBindings = new Set();
    this.sql = sql;
    this.trigger = trigger;
    this.steps = 0;
    this.rowCount = null;
    this.depth = 0;
  }

  step() {
    if (++this.steps > 100000) fail(1013);
  }

  bindingSlot(name) {
    if (!this.bindings.has(name)) fail(1008);
    const bindings = this.bindings;
    const written = this.writtenBindings;
    return { binding: true, constant: false, type: { name: 'BIND' },
      get value() { return bindings.get(name); },
      set value(value) { bindings.set(name, value); written.add(name); } };
  }

  expression(tokens, frame, error = null) {
    if(tokens.length===1 && identifier(tokens[0])) {const local=frame.find(tokens[0].value);if(['RECORD','COLLECTION','CURSOR'].includes(local?.type.name))return local.value;}
    if(['RECORD','COLLECTION'].includes(frame.find(tokens[0]?.value)?.type.name)){
      const access=this.access(tokens,0,frame,error,false);
      if(access.end===tokens.length-1&&['RECORD','COLLECTION'].includes(access.slot.type.name))return access.slot.value;
    }
    const open=tokens.findIndex(token=>symbol(token,'('));
    if(open>0 && symbol(tokens.at(-1),')') && tokens.slice(0,open).every((token,index)=>index%2?symbol(token,'.'):identifier(token))) {
      const names=tokens.slice(0,open).filter(identifier).map(token=>token.value);
      let type=names.length===1?frame.findType(names[0]):null;
      if(names.length>=2){const package_=names.length===3?this.session.program(names[0],names[1]):this.session.findProgram(null,names[0]);
        if(package_?.KIND==='PACKAGE'&&JSON.parse(package_.PLAN).spec.declarations.some(d=>d.kind==='type'&&d.name===names.at(-1)))type=this.packageState(package_).frame.findType(names.at(-1));}

      if(type && ['COLLECTION','RECORD'].includes(type.name)) {
        const args=programArguments(tokens.slice(open+1,-1));
        if(args.some(a=>a.name!==null))problem();
        const values=args.map(({expr})=>this.expression(expr,frame,error));
        if(type.name==='COLLECTION'){
          if(type.key)problem();if(type.limit!==null&&values.length>type.limit)fail(6532);
          return {type,items:new Map(values.map((value,index)=>[BigInt(index+1),this.typedValue(type.element,value)])),extent:values.length};
        }
        if(values.length!==type.fields.length)problem();
        return new Map(type.fields.map((field,index)=>[field.name,{type:field.type,constant:false,value:this.typedValue(field.type,values[index])}]));
      }
      if(this.closeParen(tokens,open)===tokens.length-1){
        const local=names.length===1?frame.findRoutine(names[0]):null;
        const routine=local??(names.length===3?this.session.packageMember(this.session.program(names[0],names[1]),names[2]):this.session.findProgram(names.length===2?names[0]:null,names.at(-1)));
        if(routine?.KIND==='FUNCTION'){
          if(!local&&!this.session.canExecuteProgram(routine.OWNER,routine.NAME))problem();
          return this.localInvoke(routine,programArguments(tokens.slice(open+1,-1)),frame,error);
        }
      }
    }
    const { sql, values } = this.bind(tokens, frame, new Set(), error);
    return this.session.programExpression(sql, values);
  }

  bind(tokens, frame, columns = new Set(), error = null) {
    const values = [];
    const sql = [];
    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index];
      let value;
      const local = identifier(token) ? frame.find(token.value) : null;
      const localRoutine=identifier(token)?frame.findRoutine(token.value):null;
      const qualified=identifier(token)&&symbol(tokens[index+1],'.')&&identifier(tokens[index+2]);
      const triple=qualified&&symbol(tokens[index+3],'.')&&identifier(tokens[index+4]);
      const package_=qualified&&!local?(triple?this.session.program(token.value,tokens[index+2].value):this.session.findProgram(null,token.value)):null;
      if(package_?.KIND==='PACKAGE'){
        const memberIndex=index+(triple?4:2),member=tokens[memberIndex].value;
        if(symbol(tokens[memberIndex+1],'(')){
          const close=this.closeParen(tokens,memberIndex+1),routine=this.session.packageMember(package_,member);
          if(routine?.KIND!=='FUNCTION')problem();
          value=this.localInvoke(routine,programArguments(tokens.slice(memberIndex+2,close)),frame,error);index=close;
        } else {
          const routine=this.session.packageMember(package_,member);
          value=routine?.KIND==='FUNCTION'?this.localInvoke(routine,[],frame,error):this.packageVariable(package_,member).value;
          index=memberIndex;
        }
      } else if(localRoutine && symbol(tokens[index+1],'(')) {
        const close=this.closeParen(tokens,index+1),args=programArguments(tokens.slice(index+2,close));
        value=this.localInvoke(localRoutine,args,frame,error);index=close;
      } else if(localRoutine?.KIND==='FUNCTION') {
        value=this.localInvoke(localRoutine,[],frame,error);
      } else if(['COLLECTION','RECORD'].includes(local?.type.name) && (symbol(tokens[index+1],'(')||symbol(tokens[index+1],'.'))){
        const access=this.access(tokens,index,frame,error,false);index=access.end;
        if(access.slot.type.name==='COLLECTION'&&symbol(tokens[index+1],'.')){
          const method=requireName(tokens[index+2]);let end=index+2,args=[];
          if(symbol(tokens[index+3],'(')){end=this.closeParen(tokens,index+3);args=programArguments(tokens.slice(index+4,end)).map(a=>this.expression(a.expr,frame,error));}
          value=this.collectionMethod(access.slot,method,args,false);index=end;
        }else value=access.slot.value;
      } else if (local?.type.name === 'CURSOR' && symbol(tokens[index+1], '%')) {
        const attribute = tokens[index+2]?.value;
        if (!['ROWCOUNT','FOUND','NOTFOUND','ISOPEN'].includes(attribute)) problem();
        const cursor = local.value;
        if (attribute !== 'ISOPEN' && !cursor.open) fail(1001);
        value = attribute === 'ISOPEN' ? BigInt(cursor.open) : attribute === 'ROWCOUNT' ? BigInt(cursor.count)
          : cursor.found === null ? null : BigInt(attribute === 'FOUND' ? cursor.found : !cursor.found);
        index += 2;
      } else if (local?.type.name === 'RECORD' && symbol(tokens[index+1], '.')) {
        const field = local.value.get(requireName(tokens[index+2]));
        if (!field) problem(tokens[index+2]); value = field.value;index += 2;
      } else if (this.trigger && token.kind === 'bind' && ['OLD', 'NEW'].includes(token.value) && symbol(tokens[index + 1], '.')) {
        value = this.trigger.get(token.value, requireName(tokens[index + 2]));
        index += 2;
      } else if (this.trigger && ['INSERTING', 'UPDATING', 'DELETING'].some(word => keyword(token, word))) {
        const event = { INSERTING: 'INSERT', UPDATING: 'UPDATE', DELETING: 'DELETE' }[token.value];
        let matches = this.trigger.event === event;
        if (event === 'UPDATE' && symbol(tokens[index + 1], '(')) {
          const column = tokens[index + 2];
          if (column?.kind !== 'string' || !symbol(tokens[index + 3], ')')) problem(column);
          matches &&= !this.trigger.columns || this.trigger.columns.includes(column.value.toUpperCase());
          index += 3;
        }
        value = BigInt(matches);
      } else if (keyword(token, 'SQL') && symbol(tokens[index + 1], '%')) {
        const attribute = tokens[index + 2]?.value;
        if(attribute==='BULK_ROWCOUNT'&&symbol(tokens[index+3],'(')){
          const end=this.closeParen(tokens,index+3),key=roundedIndex(this.expression(tokens.slice(index+4,end),frame,error));
          value=this.bulkRowCounts?.get(key)??0n;index=end;
          values.push(value);sql.push({...token,kind:'bind'});continue;
        }
        if(attribute==='BULK_EXCEPTIONS'){
          const errors=this.bulkExceptions??[];
          if(symbol(tokens[index+3],'.')&&keyword(tokens[index+4],'COUNT')){
            value=BigInt(errors.length);index+=4;
          }else{
            if(!symbol(tokens[index+3],'('))problem();
            const end=this.closeParen(tokens,index+3);
            const key=roundedIndex(this.expression(tokens.slice(index+4,end),frame,error));
            const member=tokens[end+2]?.value;
            if(!symbol(tokens[end+1],'.')||!['ERROR_INDEX','ERROR_CODE'].includes(member))problem();
            if(key<1n||key>BigInt(errors.length))fail(6533);
            value=errors[Number(key)-1][member];index=end+2;
          }
          values.push(value);sql.push({...token,kind:'bind'});continue;
        }
        if (!['ROWCOUNT', 'FOUND', 'NOTFOUND', 'ISOPEN'].includes(attribute)) problem(tokens[index + 2]);
        value = attribute === 'ISOPEN' ? 0n :
          this.rowCount === null ? null : attribute === 'ROWCOUNT' ? BigInt(this.rowCount) :
            BigInt(attribute === 'FOUND' ? this.rowCount > 0 : this.rowCount === 0);
        index += 2;
      } else if (token.kind === 'bind') {
        if (!this.bindings.has(token.value)) fail(1008);
        value = this.bindings.get(token.value);
      } else if (identifier(token) && !columns.has(token.value) && !symbol(tokens[index - 1], '.')
          && !symbol(tokens[index + 1], '.') && !symbol(tokens[index + 1], '(')) {
        const slot = frame.find(token.value);
        if (slot && slot.type.name !== 'EXCEPTION') value = slot.value;
        else if (keyword(token, 'TRUE')) value = 1n;
        else if (keyword(token, 'FALSE')) value = 0n;
        else if (keyword(token, 'SQLCODE')) value = BigInt(error?.exception && !error.exception.type.code ? 1 : error?.number === 1403 ? 100 : -(error?.number ?? 0));
        else if (keyword(token, 'SQLERRM')) value = error?.message ?? 'ORA-00000: normal, successful completion';
      }
      if (value === undefined && token.kind !== 'bind') sql.push(token);
      else {
        values.push(value ?? null);
        sql.push({ ...token, kind: 'bind' });
      }
    }
    return { sql, values };
  }

  store(slot, value) {
    if (!slot || slot.constant || slot.type.name === 'EXCEPTION') problem();
    slot.value = this.typedValue(slot.type, value);
  }

  block(block, parent, currentError = null, ready = null) {
    const frame = new Frame(parent);
    for(const declaration of block.variables.filter(d=>d.kind==='routine')){
      if(declaration.plan.block){
        const routine={OWNER:this.session.user,NAME:declaration.name,KIND:declaration.routineKind,AUTHID:'CURRENT_USER',PLAN:JSON.stringify(declaration.plan),localFrame:frame};
        const prior=frame.routines.get(declaration.name);
        if(prior)(prior.overloads??=[]).push(routine);else frame.routines.set(declaration.name,routine);
      }
    }
    for (const declaration of block.variables) {
      if(declaration.kind==='routine')continue;
      const {name, initial, constant} = declaration;
      let type = declaration.type;
      if(declaration.kind==='type'){frame.types.set(name,this.resolveType(type,frame));continue;}
      type=this.resolveType(type,frame);
      if (type.name === 'REFCURSOR') {frame.slots.set(name,{type:{name:'CURSOR',ref:true},constant:false,value:{open:false,count:0,found:null}});continue;}
      if (type.name === 'CURSOR') {
        frame.slots.set(name,{type,constant:false,value:{open:false,count:0,found:null, declaration,frame}});continue;
      }
      if(type.name==='RECORD'||type.name==='COLLECTION') {
        const value=initial?this.expression(initial,frame,currentError):this.emptyValue(type,frame,currentError);
        frame.slots.set(name,{type,constant,value:this.typedValue(type,value)});continue;
      }
      const value = initial ? this.session.programValue(type, this.expression(initial, frame, currentError)) : null;
      frame.slots.set(name, { type, value, constant });
    }
    ready?.(frame);
    try {
      return this.run(block.body, frame, currentError);
    } catch (error) {
      if (!(error instanceof OracleError) || error.number === 1013) throw error;
      const handler = block.handlers.find(({ names }) => names.some(name => name === 'OTHERS' ||
        (frame.find(name)?.type.name === 'EXCEPTION' ? frame.find(name) === error.exception || frame.find(name).type.code === error.number : predefined.get(name) === error.number)));
      if (!handler) throw error;
      return this.run(handler.body, frame, error);
    }
  }

  packageState(package_) {
    if(!package_||package_.KIND!=='PACKAGE'||!this.session.canExecuteProgram(package_.OWNER,package_.NAME))problem();
    const states=this.session.packageStates??=new Map(),key=package_.OWNER+'.'+package_.NAME;
    let state=states.get(key);
    if(state&&state.source!==package_.PLAN){states.delete(key);fail(4068,'existing state of packages has been discarded');}
    if(state)return state;
    const plan=JSON.parse(package_.PLAN);
    if(!plan.body&&plan.spec.declarations.some(d=>d.kind==='routine'))fail(4067,'package body does not exist');
    state={source:package_.PLAN,frame:null};states.set(key,state);
    const variables=[...plan.spec.declarations.filter(d=>d.kind!=='routine'),...(plan.body?.declarations??[])];
    const init=plan.body?.init??{body:[{kind:'null'}],handlers:[]};
    try {
      this.session.inProgramContext(package_,()=>this.block({...init,variables},null,null,frame=>{
        state.frame=frame;
        for(const first of frame.routines.values())for(const routine of routineCandidates(first)){routine.OWNER=package_.OWNER;routine.AUTHID=package_.AUTHID;}
      }));
      return state;
    } catch(error){states.delete(key);throw error;}
  }

  packageRoutine(package_,name) {
    const state=this.packageState(package_);
    const routine=state.frame.findRoutine(name);
    if(!routine)problem();return routine;
  }

  packageVariable(package_,name) {
    const plan=package_&&JSON.parse(package_.PLAN);
    if(!plan?.spec.declarations.some(d=>d.kind!=='routine'&&d.kind!=='type'&&d.name===name))problem();
    const slot=this.packageState(package_).frame.find(name);if(!slot)problem();return slot;
  }

  localInvoke(routine,args,frame,error) {
    routine=selectRoutine(routine,args,frame);
    const mapped=mappedArguments(JSON.parse(routine.PLAN).parameters,args,6550);
    for(const arg of mapped.values()){arg.frame=frame;arg.error=error;}
    return this.invoke(routine,mapped,frame);
  }

  procedure(reference, args, frame, error, fromSql = false) {
    const local=!reference.owner&&frame?.findRoutine(reference.name);
    if(local){if(local.KIND!=='PROCEDURE')problem();this.localInvoke(local,args,frame,error);return;}
    const path=[reference.schema,reference.owner,reference.name].filter(Boolean);
    const collection=path.length>1&&frame?.find(path[0])?this.target(tokenize(path.slice(0,-1).join('.')),frame):null;
    if(collection?.type.name==='COLLECTION'){
      if(collection.constant)problem();
      this.collectionMethod(collection,reference.name,args.map(a=>this.expression(a.expr,frame,error)),true,frame,error);return;
    }
    if (reference.owner === 'DBMS_OUTPUT'&&(!reference.schema||reference.schema==='SYS')) {
      const state = this.session.dbmsOutput ??= { enabled: false, limit: 20000, lines: [], pending: '', bytes: 0 };
      const name = reference.name;
      const parameters = { ENABLE: ['BUFFER_SIZE'], DISABLE: [], PUT: ['A'], PUT_LINE: ['A'], NEW_LINE: [], GET_LINE: ['LINE', 'STATUS'], GET_LINES:['LINES','NUMLINES'] }[name];
      if (!parameters) problem();
      const supplied = mappedArguments(parameters.map(name => ({ name, initial: reference.name === 'ENABLE' ? [] : null })), args, 6550);
      const value = key => supplied.has(key) ? this.expression(supplied.get(key).expr, frame, error) : null;
      if (name === 'ENABLE') {
        state.enabled = true;
        state.limit = supplied.size ? value('BUFFER_SIZE') : 20000;
        if (state.limit !== null) state.limit = Math.max(2000, Math.min(1000000, Number(state.limit)));
      } else if (name === 'DISABLE') {
        Object.assign(state, { enabled: false, lines: [], pending: '', bytes: 0 });
      } else if(name==='GET_LINES'){
        const lines=this.target(supplied.get('LINES').expr,frame),count=this.target(supplied.get('NUMLINES').expr,frame);
        if(lines.type.name!=='COLLECTION'||lines.type.element.name!=='VARCHAR2')problem();
        const requested=Number(roundedIndex(count.value));
        const batch=state.lines.splice(0,Math.max(0,requested));
        state.bytes-=batch.reduce((sum,line)=>sum+Buffer.byteLength(line)+1,0);
        const items=new Map(batch.map((line,i)=>[BigInt(i+1),line||null]));
        // CHARARR receives the final unsuccessful GET_LINE's NULL as well;
        // NUMLINES counts only successfully retrieved lines.
        if(batch.length<requested)items.set(BigInt(batch.length+1),null);
        this.store(lines,{type:lines.type,items,extent:items.size});
        if(count.binding)count.value=BigInt(batch.length);else this.store(count,BigInt(batch.length));
        state.retrieved=true;
      } else if (name === 'GET_LINE') {
        const targets = parameters.map(key => {
          const expr = supplied.get(key)?.expr;
          const target = expr?this.target(expr,frame):null;
          if (!target || target.constant) problem();
          return target;
        });
        const line = state.lines.shift();
        targets[0].value = line === '' ? null : line ?? null;
        targets[1].value = line === undefined ? 1n : 0n;
        if (line !== undefined) state.bytes -= Buffer.byteLength(line) + 1;
        state.retrieved=true;
      } else if (state.enabled) {
        if(state.retrieved){state.bytes-=state.lines.reduce((sum,line)=>sum+Buffer.byteLength(line)+1,0);state.lines=[];state.retrieved=false;}
        const text = name === 'NEW_LINE' ? '' : String(value('A') ?? '');
        if (Buffer.byteLength(state.pending + text) > 32767) fail(20000, 'ORU-10028: line length overflow, limit of 32767 bytes per line');
        const added = Buffer.byteLength(text) + (name === 'PUT' ? 0 : 1);
        if (state.limit !== null && state.bytes + added > state.limit) fail(20000, 'ORU-10027: buffer overflow, limit of ' + state.limit + ' bytes');
        state.bytes += added;
        state.pending += text;
        if (name !== 'PUT') { state.lines.push(state.pending); state.pending = ''; }
      }
      return;
    }
    if (reference.owner === 'DBMS_STATS' && reference.name === 'GATHER_TABLE_STATS') {
      const supplied = mappedArguments([{ name: 'OWNNAME' }, { name: 'TABNAME' }], args, 6550);
      const value = name => this.expression(supplied.get(name).expr, frame, error);
      const owner = value('OWNNAME') ?? this.session.schema;
      const table = value('TABNAME');
      if (owner !== this.session.user && !this.session.permissions.system.has('ANALYZE ANY')) fail(1031);
      const target = this.session.lookupRelation(owner, table, false);
      if (!target || target.type !== 'table') fail(942);
      this.session.assertWritable();
      this.session.connection.exec('ANALYZE ' + quoteName(target.unquoted));
      return;
    }
    if (!reference.owner && reference.name === 'RAISE_APPLICATION_ERROR' && !fromSql) {
      if (args.length < 2 || args.length > 3 || args.some(arg => arg.name !== null)) problem();
      const [code, message] = args.map(({ expr }) => this.expression(expr, frame, error));
      const number = Number(roundedIndex(code));
      if (number > -20000 || number < -20999) fail(21000, 'error number argument to raise_application_error is out of range');
      fail(-number, String(message ?? '').slice(0, 2048));
    }
    if (reference.owner === 'DBMS_MVIEW' && reference.name === 'REFRESH') {
      if (this.trigger) fail(4092, 'cannot COMMIT in a trigger');
      if (this.sql) fail(14552, 'cannot perform a DDL, commit or rollback inside a query or DML');
      const values = mappedArguments([{ name: 'LIST' }, { name: 'METHOD', initial: true }], args, 6550);
      const value = name => values.has(name) ? this.expression(values.get(name).expr, frame, error) : null;
      this.session.assertWritable();
      this.session.programSavepoint();
      this.session.materialized.refresh(value('LIST'), value('METHOD'));
      this.session.programTransaction('COMMIT');
      return;
    }
    let routine = reference.schema ? this.session.packageMember(this.session.program(reference.schema,reference.owner),reference.name) : this.session.findProgram(reference.owner, reference.name);
    if(routine)routine=selectRoutine(routine,args,frame);
    const code = fromSql ? 6576 : 6550;
    if (!routine || routine.KIND !== 'PROCEDURE' || !this.session.canExecuteProgram(routine.OWNER, routine.NAME)) fail(code);
    const mapped = mappedArguments(JSON.parse(routine.PLAN).parameters, args, code);
    for (const value of mapped.values()) {
      value.frame = frame;
      value.error = error;
    }
    this.invoke(routine, mapped, frame);
  }

  function(routine, names, values) {
    routine=selectRoutine(routine,values.map((value,index)=>({name:names[index],value})));
    const mapped = mappedArguments(JSON.parse(routine.PLAN).parameters, values.map((value, index) => ({ name: names[index], value })), 6553);
    return this.invoke(routine, mapped, null);
  }

  invoke(routine, args, caller) {
    if(routine.package){
      const signature=JSON.parse(routine.PLAN).parameters.map(p=>[p.name,p.type,p.mode]);
      routine=routineCandidates(this.packageRoutine(routine.package,routine.member)).find(candidate=>JSON.stringify(JSON.parse(candidate.PLAN).parameters.map(p=>[p.name,p.type,p.mode]))===JSON.stringify(signature));
      if(!routine)problem();
    }
    this.step();
    if (this.depth >= 64) fail(6500, 'PL/SQL: storage error');
    this.depth++;
    try {
      return this.invokeFrame(routine, args, caller);
    } finally {
      this.depth--;
    }
  }

  invokeFrame(routine, args, caller) {
    const { parameters, result, block } = JSON.parse(routine.PLAN);
    const frame = new Frame(routine.localFrame ?? null);
    const outputs = [];
    const copy = parameters.map(parameter => {
      const supplied = args.get(parameter.name);
      const arg = supplied?.expr;
      if (parameter.mode === 'IN') return { supplied, value: arg ? this.expression(arg, supplied.frame, supplied.error) : supplied?.value };
      const target = arg&&caller ? this.target(arg,caller) : null;
      if (!target || target.constant || target.type.name === 'EXCEPTION') problem(arg?.[0]);
      outputs.push({ name: parameter.name, target });
      return { supplied, value: parameter.mode === 'OUT' ? null : target.value };
    });
    const answer = this.session.inProgramContext(routine, () => {
      parameters.forEach(({ name, type, mode, initial }, index) => {
        const { supplied, value } = copy[index];
        type=this.resolveType(type,frame);
        const actual=mode==='OUT'?this.emptyValue(type,frame):supplied ? value : this.expression(initial, frame);
        frame.slots.set(name, { type, constant: mode === 'IN', value: this.typedValue(type,actual) });
      });
      const returned = this.block(block, frame);
      if (result && returned?.kind !== 'return') fail(6503, 'PL/SQL: Function returned without value');
      if (returned?.kind === 'return' && Boolean(result) !== returned.hasValue) problem();
      return result ? this.typedValue(this.resolveType(result,frame), returned.value) : null;
    });
    const next = outputs.map(({ name, target }) => {
      const slot=frame.find(name);
      if(target.binding&&slot.type.name==='CURSOR')return slot.value?.open?{cursor:{columns:slot.value.columns,rows:slot.value.rows.slice(slot.value.offset)}}:null;
      return target.binding ? slot.value : this.typedValue(target.type,slot.value);
    });
    outputs.forEach(({ target }, index) => { target.value = next[index]; });
    return answer;
  }

  loop(statement, frame, error) {
    const { range, condition, body } = statement;
    let index;
    let end;
    const direction = range?.reverse ? -1n : 1n;
    const scope = new Frame(frame);
    if (range?.cursor) return this.cursorLoop(statement, frame, error);
    if (range) {
      const low = roundedIndex(this.expression(range.lower, frame, error));
      const high = roundedIndex(this.expression(range.upper, frame, error));
      [index, end] = range.reverse ? [high, low] : [low, high];
      scope.slots.set(range.name, { type: { name: 'PLS_INTEGER' }, value: null, constant: true });
    }
    while (true) {
      this.step();
      if (range) {
        if ((end - index) * direction < 0n) break;
        scope.find(range.name).value = index;
        index += direction;
      } else if (condition && !this.truth(condition, scope, error)) break;
      const signal = this.run(body, scope, error);
      if (signal?.kind === 'exit') break;
      if (signal?.kind === 'return') return signal;
    }
  }

  resolveType(type, frame) {
    if(type.name==='REFCURSOR')return {name:'CURSOR',ref:true};
    if(type.name==='NAMED'){
      if(['DBMS_OUTPUT.CHARARR','SYS.DBMS_OUTPUT.CHARARR'].includes(type.path?.join('.')))return {name:'COLLECTION',key:{name:'PLS_INTEGER'},limit:null,element:{name:'VARCHAR2',limits:[32767]}};
      let found;
      if(type.path){const parts=[...type.path],name=parts.pop(),packageName=parts.pop();
        const package_=parts.length?this.session.program(parts[0],packageName):this.session.findProgram(null,packageName);
        const publicType=package_&&JSON.parse(package_.PLAN).spec?.declarations.some(d=>d.kind==='type'&&d.name===name);
        if(!publicType)problem();found=this.packageState(package_).frame.findType(name);
      }else found=frame.findType(type.reference);
      if(!found)problem();return found;
    }
    if(type.name==='ANCHOR')return this.session.programAnchorType(type,frame);
    if(type.name==='RECORD')return {...type,fields:type.fields.map(field=>({...field,type:this.resolveType(field.type,frame)}))};
    if(type.name==='COLLECTION')return {...type,element:this.resolveType(type.element,frame)};
    return type;
  }

  emptyValue(type,frame,error) {
    if(type.name==='CURSOR')return {open:false,count:0,found:null};
    if(type.name==='RECORD')return new Map(type.fields.map(field=>[field.name,{type:field.type,constant:false,value:field.initial?this.expression(field.initial,frame,error):this.emptyValue(field.type,frame,error)}]));
    if(type.name==='COLLECTION' && type.key)return {type,items:new Map(),extent:0};
    return null;
  }

  typedValue(type,value) {
    if(type.name==='CURSOR')return value;
    if(type.name==='RECORD'){
      if(!(value instanceof Map))problem();
      return new Map(type.fields.map(field=>{
        const source=value.get(field.name);if(!source)problem();
        return [field.name,{type:field.type,constant:false,value:this.typedValue(field.type,source.value)}];
      }));
    }
    if(type.name==='COLLECTION'){
      if(value===null)return null;
      if(!value?.items || value.type.name!=='COLLECTION')problem();
      return {type,extent:value.extent,items:new Map([...value.items].map(([key,value])=>[key,this.typedValue(type.element,value)]))};
    }
    return this.session.programValue(type,value);
  }

  closeParen(tokens,open) {
    let depth=0;
    for(let i=open;i<tokens.length;i++){if(symbol(tokens[i],'('))depth++;if(symbol(tokens[i],')')&&--depth===0)return i;}
    problem();
  }

  collectionKey(type,value) {
    if(value===null)fail(6502);
    return ['VARCHAR2','VARCHAR','CHAR'].includes(type.key?.name)?String(value):roundedIndex(value);
  }

  collectionElement(slot,value,write,frame=null,error=null) {
    if(slot?.type.name!=='COLLECTION'||write&&slot.constant)problem();
    const collection=slot.value;if(!collection)fail(6531,'Reference to uninitialized collection');
    const key=this.collectionKey(slot.type,value);
    if(!slot.type.key && (key<1n || key>BigInt(collection.extent)))fail(key<1n?6532:6533);
    if(!write&&!collection.items.has(key))fail(1403);
    if(write&&!collection.items.has(key)&&slot.type.element.name==='RECORD')collection.items.set(key,this.emptyValue(slot.type.element,frame,error));
    const runtime=this;
    return {type:slot.type.element,constant:false,get value(){return collection.items.get(key)??null;},set value(value){collection.items.set(key,runtime.typedValue(slot.type.element,value));}};
  }

  collectionMethod(slot,name,args,write,frame=null,error=null) {
    const value=slot.value;
    if(name==='EXISTS')return BigInt(Boolean(value?.items.has(this.collectionKey(slot.type,args[0]))));
    if(!value)fail(6531,'Reference to uninitialized collection');
    const keys=[...value.items.keys()].sort((a,b)=>a<b?-1:a>b?1:0);
    const key=args.length?this.collectionKey(slot.type,args[0]):null;
    if(!write){
      if(name==='COUNT'&&!args.length)return BigInt(keys.length);
      if(name==='FIRST'&&!args.length)return keys[0]??null;
      if(name==='LAST'&&!args.length)return keys.at(-1)??null;
      if(name==='LIMIT'&&!args.length)return slot.type.limit===null?null:BigInt(slot.type.limit);
      if(name==='NEXT'&&args.length===1)return keys.find(k=>k>key)??null;
      if(name==='PRIOR'&&args.length===1)return keys.findLast(k=>k<key)??null;
      problem();
    }
    if(name==='DELETE'&&args.length<=2 && slot.type.limit===null){
      if(!args.length){value.items.clear();value.extent=0;return;}
      const end=args.length===2?this.collectionKey(slot.type,args[1]):key;
      for(const k of keys)if(k>=key&&k<=end)value.items.delete(k);return;
    }
    if(slot.type.key)problem();
    if(name==='EXTEND'&&args.length<=2){
      const count=args.length?Number(roundedIndex(args[0])):1;
      if(count<0||count>100000)fail(6532);
      if(slot.type.limit!==null&&value.extent+count>slot.type.limit)fail(6532);
      const original=args.length===2?this.collectionElement(slot,args[1],false).value:this.emptyValue(slot.type.element,frame,error);
      for(let i=0;i<count;i++)value.items.set(BigInt(++value.extent),this.typedValue(slot.type.element,original));return;
    }
    if(name==='TRIM'&&args.length<=1){
      const count=args.length?Number(roundedIndex(args[0])):1;if(count<0||count>value.extent)fail(6533);
      for(let i=0;i<count;i++)value.items.delete(BigInt(value.extent--));return;
    }
    problem();
  }

  target(tokens, frame) {
    if(frame.find(tokens?.[0]?.value)){
      const access=this.access(tokens,0,frame,null,true);
      if(access.end!==tokens.length-1||access.slot.constant||access.slot.type.name==='EXCEPTION')problem();
      return access.slot;
    }
    if (tokens?.length === 3 && identifier(tokens[0]) && symbol(tokens[1], '.')) {
      const record = frame.find(tokens[0].value);
      if(!record){const package_=this.session.findProgram(null,tokens[0].value);return this.packageVariable(package_,requireName(tokens[2]));}
      if (record?.type.name !== 'RECORD' || record.constant) problem();
      const field = record.value.get(requireName(tokens[2]));
      if (!field) problem();return field;
    }
    if(tokens?.length>=4 && identifier(tokens[0]) && symbol(tokens[1],'(') && symbol(tokens.at(-1),')')){
      return this.collectionElement(frame.find(tokens[0].value),this.expression(tokens.slice(2,-1),frame),true);
    }
    if (tokens?.length !== 1) problem(tokens?.[0]);
    const token = tokens[0];
    const slot = token.kind === 'bind' ? this.bindingSlot(token.value) : frame.find(token.value);
    if (!slot || slot.constant || slot.type.name === 'EXCEPTION') problem(token);
    return slot;
  }

  access(tokens,start,frame,error,write) {
    let slot=frame.find(tokens[start]?.value),end=start;
    if(!slot||write&&slot.constant)problem();
    while(true){
      if(slot.type.name==='RECORD'&&symbol(tokens[end+1],'.')){
        slot=slot.value.get(requireName(tokens[end+2]));if(!slot)problem();end+=2;
      }else if(slot.type.name==='COLLECTION'&&symbol(tokens[end+1],'(')){
        const close=this.closeParen(tokens,end+1);
        slot=this.collectionElement(slot,this.expression(tokens.slice(end+2,close),frame,error),write,frame,error);end=close;
      }else break;
    }
    return {slot,end};
  }

  cursorOpen(slot, args, frame, error) {
    if (slot?.type.name !== 'CURSOR') problem();
    const cursor = slot.value;
    if (cursor.open) fail(6511, 'PL/SQL: cursor already open');
    const scope = new Frame(cursor.frame);
    const mapped = mappedArguments(cursor.declaration.parameters, args, 6550);
    for (const parameter of cursor.declaration.parameters) {
      const arg = mapped.get(parameter.name);
      const value = this.expression(arg?.expr ?? parameter.initial, arg ? frame : scope, error);
      scope.slots.set(parameter.name,{type:parameter.type,constant:true,value:this.session.programValue(parameter.type,value)});
    }
    const {sql,values} = this.bind(cursor.declaration.query, scope, this.session.programColumns(cursor.declaration.query), error);
    const result = this.session.programQuery(sql,values);
    Object.assign(cursor,{open:true,count:0,found:null,offset:0,rows:result.rows,columns:result.columns});
  }

  cursorFetch(slot, targets) {
    if (slot?.type.name !== 'CURSOR') problem();
    const cursor = slot.value;
    if (!cursor.open) fail(1001);
    const row = cursor.rows[cursor.offset++];cursor.found=Boolean(row);
    if (!row) return;
    cursor.count++;
    if (targets.length === 1 && targets[0].type.name === 'RECORD') {
      const fields = [...targets[0].value.values()];
      if (fields.length !== row.length) problem();
      fields.forEach((slot,index)=>this.store(slot,row[index]));return;
    }
    if (row.length !== targets.length) problem();
    targets.forEach((slot,index)=>this.store(slot,row[index]));
  }

  bulkRows(targets, rows, columns) {
    if(targets.some(slot=>slot.type.name!=='COLLECTION'||slot.constant))problem();
    const record=targets.length===1&&targets[0].type.element.name==='RECORD';
    if(!record&&columns.length!==targets.length)problem();
    targets.forEach((slot,column)=>{
      const items=new Map(rows.map((row,index)=>{
        const value=record ? new Map(slot.type.element.fields.map((field,i)=>[field.name,{type:field.type,constant:false,value:row[i]}])) : row[column];
        return [BigInt(index+1),this.typedValue(slot.type.element,value)];
      }));
      slot.value={type:slot.type,items,extent:rows.length};
    });
  }

  forall(statement, frame, error) {
    const scope=new Frame(frame);
    let indices;
    if(statement.bounds){
      const slot=frame.find(statement.bounds.collection);
      if(slot?.type.name!=='COLLECTION')problem();
      if(!slot.value)fail(6531);
      const entries=[...slot.value.items.entries()].sort(([a],[b])=>a<b?-1:a>b?1:0);
      if(entries.some(([key])=>typeof key!=='bigint'))problem();
      indices=entries.map(([key,value])=>statement.bounds.kind==='INDICES'?key:roundedIndex(value));
      if(statement.lower){const low=roundedIndex(this.expression(statement.lower,frame,error)),high=roundedIndex(this.expression(statement.upper,frame,error));indices=indices.filter(i=>i>=low&&i<=high);}
      if(statement.bounds.kind==='VALUES'&&!indices.length)fail(22160,'element at index does not exist');
    }else{
      const low=roundedIndex(this.expression(statement.lower,frame,error)),high=roundedIndex(this.expression(statement.upper,frame,error));
      // Generate lazily so the execution budget also bounds very large ranges.
      indices=(function*(){for(let i=low;i<=high;i++)yield i;})();
    }
    scope.slots.set(statement.name,{type:{name:'PLS_INTEGER'},constant:true,value:null});
    const counts=new Map(),errors=[];let total=0,iteration=0n;
    for(const i of indices){
      this.step();iteration++;scope.find(statement.name).value=i;
      const {sql,values}=this.bind(statement.sql,scope,this.session.programColumns(statement.sql),error);
      try{const count=this.session.programDml(sql,values);counts.set(i,(counts.get(i)??0n)+BigInt(count));total+=count;}
      catch(e){if(!statement.save||!(e instanceof OracleError))throw e;errors.push({ERROR_INDEX:iteration,ERROR_CODE:BigInt(e.number)});if(!counts.has(i))counts.set(i,0n);}
    }
    this.bulkRowCounts=counts;this.bulkExceptions=errors;this.rowCount=total;
    if(errors.length)fail(24381,'error(s) in array DML');
  }

  cursorLoop(statement, frame, error) {
    const tokens = statement.range.cursor;
    let slot;
    if (symbol(tokens[0],'(') && symbol(tokens.at(-1),')')) {
      slot={type:{name:'CURSOR'},value:{open:false,declaration:{parameters:[],query:tokens.slice(1,-1)},frame}};
    } else {
      slot=frame.find(requireName(tokens[0]));
    }
    const args = symbol(tokens[1],'(') ? programArguments(tokens.slice(2,-1)) : [];
    this.cursorOpen(slot,args,frame,error);
    const cursor=slot.value;
    const scope = new Frame(frame);
    const record = {type:{name:'RECORD'},constant:false,value:new Map(cursor.columns.map(column=>[column.name,{type:this.session.programColumnType(column),constant:false,value:null}]))};
    scope.slots.set(statement.range.name,record);
    try {
      while(true){this.step();this.cursorFetch(slot,[record]);if(!cursor.found)break;
        const signal=this.run(statement.body,scope,error);
        if(signal?.kind==='exit')break;
        if(signal?.kind==='return')return signal;
      }
    } finally {cursor.open=false;cursor.rows=[];}
  }

  dynamic(statement, frame, error) {
    const sql = this.expression(statement.sql, frame, error);
    if (typeof sql !== 'string' || !sql.trim()) fail(6502);
    const verb = tokenize(sql)[0]?.value;
    if (this.sql && ['INSERT','UPDATE','DELETE','MERGE'].includes(verb)) fail(14551);
    if (['CREATE','ALTER','DROP','TRUNCATE','COMMENT'].includes(verb)) {
      if (this.sql) fail(14552);
      if (this.trigger) fail(4092);
      this.session.programTransaction('COMMIT');
    } else if (['INSERT','UPDATE','DELETE','MERGE','BEGIN','DECLARE','CALL'].includes(verb)) this.session.programSavepoint();
    const values = statement.using.map(({ mode, expr }) => mode === 'OUT' ? null : this.expression(expr, frame, error));
    const result = this.session.execute(sql, values, { returnBinds: true, rawRows: true });
    this.rowCount = result.columns.length ? Math.min(result.rows.length, 1) : result.count;
    if(statement.bulk){
      this.bulkRows(statement.targets.map(tokens=>this.target(tokens,frame)),result.rows,result.columns);
      this.rowCount=result.rows.length;return;
    }
    if (statement.targets.length) {
      if (result.rows.length === 0) fail(1403);
      if (result.rows.length > 1) fail(1422);
      if (result.rows[0].length !== statement.targets.length) problem();
      const targets = statement.targets.map(tokens => this.target(tokens, frame));
      targets.forEach((slot, index) => slot.binding ? slot.value = result.rows[0][index] : this.store(slot, result.rows[0][index]));
    }
    if (result.outBinds) statement.using.forEach(({mode,expr}, index) => {
      if (mode !== 'IN') {const slot = this.target(expr, frame);if(slot.binding)slot.value=result.outBinds[index];else this.store(slot,result.outBinds[index]);}
    });
  }

  truth(tokens, frame, error) {
    const value = this.expression(tokens, frame, error);
    return value !== null && decimal(value).coefficient !== 0n;
  }

  run(body, frame, currentError) {
    const expression = tokens => this.expression(tokens, frame, currentError);
    for (const statement of body) {
      this.step();
      let signal;
      switch (statement.kind) {
        case 'null': break;
        case 'targetAssign': this.store(this.target(statement.target,frame),expression(statement.expression));break;
        case 'assign': {
          const reference=statement.reference;
          const tokens=reference?.owner ? tokenize(reference.owner+'.'+reference.name) : tokenize(statement.name);
          this.store(this.target(tokens,frame),expression(statement.expression));break;
        }
        case 'elementAssign': {
          if(statement.reference.owner)problem();
          const slot=this.collectionElement(frame.find(statement.reference.name),expression(statement.index),true);
          this.store(slot,expression(statement.expression));break;
        }
        case 'cursorOpenFor': {
          const target=this.target(statement.target,frame);
          if(!target.binding&&target.type.name!=='CURSOR')problem();
          let sql,values;
          if(['SELECT','WITH'].some(word=>keyword(statement.query[0],word))){
            ({sql,values}=this.bind(statement.query,frame,this.session.programColumns(statement.query),currentError));
          } else {sql=tokenize(expression(statement.query));values=statement.using.map(a=>expression(a.expr));}
          const result=this.session.programQuery(sql,values);
          const cursor={open:true,count:0,found:null,offset:0,rows:result.rows,columns:result.columns};
          target.value=target.binding?{cursor:result}:cursor;
          break;
        }
        case 'cursorOpen': this.cursorOpen(frame.find(statement.name),statement.args,frame,currentError);break;
        case 'cursorClose': {
          const slot=frame.find(statement.name);if(slot?.type.name!=='CURSOR')problem();
          if(!slot.value.open)fail(1001);slot.value.open=false;slot.value.rows=[];break;
        }
        case 'cursorFetch': {
          const slot=frame.find(statement.name),targets=statement.targets.map(tokens=>this.target(tokens,frame));
          if(!statement.bulk){this.cursorFetch(slot,targets);break;}
          if(slot?.type.name!=='CURSOR'||!slot.value.open)fail(1001);
          const cursor=slot.value;
          const limit=statement.limit?Number(roundedIndex(expression(statement.limit))):cursor.rows.length;
          if(limit<1&&statement.limit)fail(6502);
          const rows=cursor.rows.slice(cursor.offset,cursor.offset+limit);cursor.offset+=rows.length;cursor.count+=rows.length;cursor.found=rows.length>0;
          this.bulkRows(targets,rows,cursor.columns);break;
        }
        case 'forall': this.forall(statement,frame,currentError);break;
        case 'bindAssign': this.bindingSlot(statement.name).value = expression(statement.expression); break;
        case 'rowAssign': this.trigger.set(statement.alias, statement.name, expression(statement.expression)); break;
        case 'block': signal = this.block(statement.block, frame, currentError); break;
        case 'if': {
          const branch = statement.branches.find(({ condition }) => this.truth(condition, frame, currentError));
          signal = this.run(branch?.body ?? statement.otherwise, frame, currentError);
          break;
        }
        case 'case': {
          const selector = statement.selector ? expression(statement.selector) : null;
          const branch = statement.branches.find(({ condition }) => statement.selector
            ? Number(this.session.programExpression(tokenize(':a=:b'), [selector, expression(condition)])) === 1
            : this.truth(condition, frame, currentError));
          if (!branch && statement.otherwise === null) fail(6592, 'CASE not found while executing CASE statement');
          signal = this.run(branch?.body ?? statement.otherwise, frame, currentError);
          break;
        }
        case 'dynamic': this.dynamic(statement, frame, currentError); break;
        case 'loop': signal = this.loop(statement, frame, currentError); break;
        case 'continue':
        case 'exit':
          if (!statement.condition || this.truth(statement.condition, frame, currentError)) signal = { kind: statement.kind };
          break;
        case 'return':
          return { kind: 'return', hasValue: Boolean(statement.expression.length),
            value: statement.expression.length ? expression(statement.expression) : null };
        case 'raise': {
          if (!statement.name) {
            if (!currentError) problem();
            throw currentError;
          }
          const slot = frame.find(statement.name);
          if (slot?.type.name === 'EXCEPTION') {
            const exception = new OracleError(slot.type.code??6510, slot.type.code?undefined:'PL/SQL: unhandled user-defined exception');
            exception.exception = slot;
            throw exception;
          }
          if (!predefined.has(statement.name)) problem();
          fail(predefined.get(statement.name));
          break;
        }
        case 'transaction':
          if (this.trigger) fail(4092, `cannot ${statement.command} in a trigger`);
          if (this.sql) fail(14552, 'cannot perform a DDL, commit or rollback inside a query or DML');
          this.session.programTransaction(statement.command);
          break;
        case 'select':
        case 'dml': {
          const isDml = statement.kind === 'dml';
          if (isDml && this.sql) fail(14551, 'cannot perform a DML operation inside a query');
          const columns = this.session.programColumns(statement.sql);
          const { sql, values } = this.bind(statement.sql, frame, columns, currentError);
          if (isDml) this.rowCount = this.session.programDml(sql, values);
          else {
            if(statement.bulk){
              const result=this.session.programQuery(sql,values);
              this.bulkRows(statement.targets.map(target=>this.target(typeof target==='string'?tokenize(target):target,frame)),result.rows,result.columns);
              this.rowCount=result.rows.length;break;
            }
            const result = this.session.programSelect(sql, values);
            this.rowCount = Math.min(result.length, 1);
            if (result.length === 0) fail(1403);
            if (result.length > 1) fail(1422, 'exact fetch returns more than requested number of rows');
            const targets=statement.targets.map(target=>this.target(typeof target==='string'?tokenize(target):target,frame));
            if(targets.length===1&&targets[0].type.name==='RECORD'){
              const fields=[...targets[0].value.values()];if(fields.length!==result[0].length)problem();
              fields.forEach((slot,index)=>this.store(slot,result[0][index]));
            }else{
              if (result[0].length !== targets.length) problem();
              targets.forEach((target,index)=>this.store(target,result[0][index]));
            }
          }
          break;
        }
        case 'call': this.procedure(statement.reference, statement.args, frame, currentError); break;
      }
      if (signal) return signal;
    }
  }

  runTrigger(plan, condition) {
    if (condition.length && !this.truth(condition, new Frame(), null)) return;
    this.block(plan, null);
  }

  call({ reference, args }) {
    this.procedure(reference, args, new Frame(), null, true);
  }
}
