import { fail } from './errors.js';
import { keyword, schemaName, symbol } from './sql.js';

export const commentsTable = 'ORA_LITE_COMMENTS';
export const commentsDefinition = `
  CREATE TABLE IF NOT EXISTS ORA_LITE_COMMENTS (
    RELATION TEXT NOT NULL, COL TEXT NOT NULL, COMMENTS VARCHAR2(4000) NOT NULL,
    PRIMARY KEY (RELATION,COL)
  );
`;

const families = ['TAB_COMMENTS', 'COL_COMMENTS', 'MVIEW_COMMENTS'];
export const commentsCatalog = new Map(['USER', 'ALL', 'DBA'].flatMap(scope =>
  families.map(family => [scope + '_' + family, 'ORA_LITE_' + scope + '_' + family])));

export const commentsViews = {
  TAB_COMMENTS: {
    fields: 's.NAME TABLE_NAME, UPPER(s.type) TABLE_TYPE, n.COMMENTS',
    source: `FROM ORA_LITE_RELATIONS s LEFT JOIN ORA_LITE_COMMENTS n ON n.RELATION=s.PHYSICAL AND n.COL=''
      WHERE s.type IN ('table','view') AND NOT EXISTS (SELECT 1 FROM ORA_LITE_MVIEWS m WHERE m.PHYSICAL=s.PHYSICAL)`
  },
  COL_COMMENTS: {
    fields: 's.NAME TABLE_NAME, c.name COLUMN_NAME, n.COMMENTS',
    source: `FROM ORA_LITE_RELATIONS s JOIN pragma_table_info(s.PHYSICAL) c
      LEFT JOIN ORA_LITE_COMMENTS n ON n.RELATION=s.PHYSICAL AND n.COL=c.name WHERE s.type IN ('table','view')`
  },
  MVIEW_COMMENTS: {
    fields: 's.NAME MVIEW_NAME, n.COMMENTS',
    source: `FROM ORA_LITE_MVIEWS s LEFT JOIN ORA_LITE_COMMENTS n ON n.RELATION=s.PHYSICAL AND n.COL='' WHERE 1`
  }
};

export function commentPlan(tokens, session) {
  if (!keyword(tokens[1], 'ON')) fail(905);
  const onColumn = keyword(tokens[2], 'COLUMN');
  const onMaterialized = keyword(tokens[2], 'MATERIALIZED') && keyword(tokens[3], 'VIEW');
  if (!onColumn && !onMaterialized && !keyword(tokens[2], 'TABLE')) fail(900);
  const start = onMaterialized ? 4 : 3;
  const is = tokens.length - 2;
  if (!keyword(tokens[is], 'IS')) fail(905);
  const text = tokens[is + 1];
  if (text.kind !== 'string') fail(1780);
  if (Buffer.byteLength(text.value) > 4000) fail(1704);
  const end = is - (onColumn ? 2 : 0);
  const object = session.resolve(tokens.slice(0, end), start);
  if (object.end !== end) fail(933);
  const actual = session.directRelation(object.owner, object.logical);
  if (!actual) fail(942);
  if (object.owner !== session.user) session.security.require(session.permissions, 'COMMENT ANY TABLE');
  const materialized = session.materialized.find(object.unquoted);
  if (!onColumn && !onMaterialized && materialized) fail(12098);
  let column = '';
  if (onColumn) {
    if (!symbol(tokens[end], '.')) fail(1747);
    column = schemaName(tokens[end + 1]);
    if (!session.security.get('SELECT 1 FROM pragma_table_info(?) WHERE name=?', object.unquoted, column)) fail(904);
  }
  return { physical: object.unquoted, column, text: text.value };
}

export function saveComment(security, { physical, column, text }) {
  if (text === '') security.run('DELETE FROM ORA_LITE_COMMENTS WHERE RELATION=? AND COL=?', physical, column);
  else security.run('INSERT OR REPLACE INTO ORA_LITE_COMMENTS VALUES (?,?,?)', physical, column, text);
}

export function removeComments(security, physical) {
  security.run('DELETE FROM ORA_LITE_COMMENTS WHERE RELATION=?', physical);
}
