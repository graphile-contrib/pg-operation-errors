// Reads out of the database what the error analysis walks: every routine's
// body, every relation's expressions, the triggers and the cascading foreign
// keys.
//
// The queries MUST run with an empty `search_path` in one transaction: the
// server prints a `BEGIN ATOMIC` body and a view definition against the
// current path and leaves a visible name unqualified, and the analysis reads
// only qualified names.
import type {
  Catalog,
  CatalogAttribute,
  CatalogCascade,
  CatalogFunction,
  CatalogRelation,
  CatalogTrigger,
  DetailKind,
  WriteEvent
} from './analyze.ts'

export type CatalogQuery = (text: string) => Promise<readonly Record<string, unknown>[]>

const NOT_SYSTEM = (alias: string): string =>
  `${alias}.nspname <> 'information_schema' AND ${alias}.nspname !~ '^pg_'`

// A type by the name a body writes it with: `schema.name` for the repository's
// own, the server's spelling for a built-in one.
const TYPE_NAME = (type: string, namespace: string): string =>
  `CASE WHEN ${namespace}.nspname = 'pg_catalog'
        THEN pg_catalog.format_type(${type}.oid, NULL)
        ELSE ${namespace}.nspname || '.' || ${type}.typname END`

const FUNCTIONS = `
SELECT n.nspname AS schema,
       p.proname AS name,
       l.lanname AS language,
       CASE WHEN l.lanname IN ('sql', 'plpgsql')
            THEN pg_catalog.pg_get_functiondef(p.oid)
       END AS definition,
       ARRAY(SELECT pg_catalog.json_build_object('name', a.name, 'type', ${TYPE_NAME('t', 'tn')})
               FROM unnest(p.proargnames, coalesce(p.proallargtypes, p.proargtypes::oid[]))
                    WITH ORDINALITY AS a(name, type, position)
               JOIN pg_catalog.pg_type t ON t.oid = a.type
               JOIN pg_catalog.pg_namespace tn ON tn.oid = t.typnamespace
              WHERE a.name <> ''
              ORDER BY a.position) AS parameters
  FROM pg_catalog.pg_proc p
  JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
  JOIN pg_catalog.pg_language l ON l.oid = p.prolang
 WHERE p.prokind IN ('f', 'p') AND ${NOT_SYSTEM('n')}
 ORDER BY 1, 2, p.oid`

const RELATIONS = `
SELECT n.nspname AS schema,
       c.relname AS name,
       CASE WHEN c.relkind IN ('v', 'm') THEN pg_catalog.pg_get_viewdef(c.oid) END AS definition,
       array_remove(
         ARRAY(SELECT pg_catalog.pg_get_expr(pol.polqual, pol.polrelid)
                    FROM pg_catalog.pg_policy pol
                   WHERE pol.polrelid = c.oid ORDER BY pol.polname)
         || ARRAY(SELECT pg_catalog.pg_get_expr(pol.polwithcheck, pol.polrelid)
                    FROM pg_catalog.pg_policy pol
                   WHERE pol.polrelid = c.oid ORDER BY pol.polname)
         || ARRAY(SELECT pg_catalog.pg_get_expr(def.adbin, def.adrelid)
                    FROM pg_catalog.pg_attrdef def
                   WHERE def.adrelid = c.oid ORDER BY def.adnum)
         || ARRAY(SELECT pg_catalog.pg_get_expr(con.conbin, con.conrelid)
                    FROM pg_catalog.pg_constraint con
                   WHERE con.conrelid = c.oid AND con.contype = 'c' ORDER BY con.conname),
         NULL
       ) AS expressions,
       ARRAY(SELECT pg_catalog.json_build_object('name', a.attname, 'type', ${TYPE_NAME('t', 'tn')})
               FROM pg_catalog.pg_attribute a
               JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
               JOIN pg_catalog.pg_namespace tn ON tn.oid = t.typnamespace
              WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
              ORDER BY a.attnum) AS columns
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
 WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f', 'c') AND ${NOT_SYSTEM('n')}
 ORDER BY 1, 2`

const TRIGGERS = `
SELECT n.nspname AS schema,
       c.relname AS relation,
       t.tgtype::int AS type,
       fn.nspname AS function_schema,
       p.proname AS function_name
  FROM pg_catalog.pg_trigger t
  JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_catalog.pg_proc p ON p.oid = t.tgfoid
  JOIN pg_catalog.pg_namespace fn ON fn.oid = p.pronamespace
 WHERE NOT t.tgisinternal AND ${NOT_SYSTEM('n')}
 ORDER BY 1, 2, t.tgname`

const CASCADES = `
SELECT pn.nspname AS schema,
       pc.relname AS relation,
       cn.nspname AS child_schema,
       cc.relname AS child_relation,
       con.confdeltype AS on_delete,
       con.confupdtype AS on_update,
       ARRAY(SELECT a.attname FROM unnest(con.confkey) WITH ORDINALITY AS k(attnum, position)
               JOIN pg_catalog.pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum
              ORDER BY k.position)::text[] AS columns,
       ARRAY(SELECT a.attname FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, position)
               JOIN pg_catalog.pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
              ORDER BY k.position)::text[] AS child_columns
  FROM pg_catalog.pg_constraint con
  JOIN pg_catalog.pg_class cc ON cc.oid = con.conrelid
  JOIN pg_catalog.pg_namespace cn ON cn.oid = cc.relnamespace
  JOIN pg_catalog.pg_class pc ON pc.oid = con.confrelid
  JOIN pg_catalog.pg_namespace pn ON pn.oid = pc.relnamespace
 WHERE con.contype = 'f'
   AND (con.confdeltype IN ('c', 'n', 'd') OR con.confupdtype IN ('c', 'n', 'd'))
 ORDER BY 1, 2, con.conname`

// A value of one of these comes out of jsonb exactly as it went in; a domain
// stands with the type it is over, an enum is its label.
const TYPES = `
WITH RECURSIVE resolved(oid, base) AS (
  SELECT t.oid, t.oid FROM pg_catalog.pg_type t WHERE t.typtype IN ('b', 'e')
  UNION ALL
  SELECT d.oid, r.base
    FROM pg_catalog.pg_type d
    JOIN resolved r ON r.oid = d.typbasetype
   WHERE d.typtype = 'd'
), kinds AS (
  SELECT ${TYPE_NAME('t', 'tn')} AS name,
         CASE WHEN b.typtype = 'e' OR b.typname IN ('text', 'varchar', 'bpchar', 'citext') THEN 'text'
              WHEN b.typname = 'uuid' THEN 'uuid'
              WHEN b.typname = 'bool' THEN 'boolean'
              WHEN b.typname IN ('int2', 'int4') THEN 'integer'
         END AS kind
    FROM resolved r
    JOIN pg_catalog.pg_type t ON t.oid = r.oid
    JOIN pg_catalog.pg_namespace tn ON tn.oid = t.typnamespace
    JOIN pg_catalog.pg_type b ON b.oid = r.base
)
SELECT name, kind FROM kinds WHERE kind IS NOT NULL ORDER BY 1`

const SCALARS = `
SELECT n.nspname || '.' || t.typname AS name
  FROM pg_catalog.pg_type t
  JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
 WHERE t.typtype IN ('d', 'e') AND ${NOT_SYSTEM('n')}
 ORDER BY 1`

// pg_trigger.tgtype bits.
const TRIGGER_EVENTS: readonly [number, WriteEvent][] = [
  [4, 'insert'],
  [8, 'delete'],
  [16, 'update'],
  [32, 'truncate']
]

export async function loadCatalog(query: CatalogQuery): Promise<Catalog> {
  const functions = (await query(FUNCTIONS)).map((row): CatalogFunction => ({
    schema: row['schema'] as string,
    name: row['name'] as string,
    language: row['language'] as string,
    definition: row['definition'] as string | null,
    parameters: row['parameters'] as CatalogAttribute[]
  }))
  const relations = (await query(RELATIONS)).map((row): CatalogRelation => ({
    schema: row['schema'] as string,
    name: row['name'] as string,
    definition: row['definition'] as string | null,
    expressions: row['expressions'] as string[],
    columns: row['columns'] as CatalogAttribute[]
  }))
  const triggers = (await query(TRIGGERS)).map((row): CatalogTrigger => {
    const type = row['type'] as number
    return {
      schema: row['schema'] as string,
      relation: row['relation'] as string,
      events: TRIGGER_EVENTS.filter(([bit]) => (type & bit) !== 0).map(([, event]) => event),
      functionSchema: row['function_schema'] as string,
      functionName: row['function_name'] as string
    }
  })
  const cascades: CatalogCascade[] = []
  for (const row of await query(CASCADES)) {
    const parent = {
      schema: row['schema'] as string,
      relation: row['relation'] as string,
      columns: row['columns'] as string[]
    }
    const child = {
      childSchema: row['child_schema'] as string,
      childRelation: row['child_relation'] as string,
      childColumns: row['child_columns'] as string[]
    }
    const onDelete = row['on_delete'] as string
    if (onDelete === 'c')
      cascades.push({ ...parent, ...child, event: 'delete', childEvent: 'delete' })
    else if (onDelete === 'n' || onDelete === 'd') {
      cascades.push({ ...parent, ...child, event: 'delete', childEvent: 'update' })
    }
    if (['c', 'n', 'd'].includes(row['on_update'] as string)) {
      cascades.push({ ...parent, ...child, event: 'update', childEvent: 'update' })
    }
  }
  const types = (await query(TYPES)).map((row) => ({
    name: row['name'] as string,
    kind: row['kind'] as DetailKind
  }))
  const scalars = (await query(SCALARS)).map((row) => row['name'] as string)
  return { functions, relations, triggers, cascades, types, scalars }
}
