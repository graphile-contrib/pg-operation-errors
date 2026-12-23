// The error analysis on functions written for the test: what a routine may
// raise is read from its text and from what it reaches, and nothing here needs
// a database.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  analyzeCatalog,
  type Catalog,
  type CatalogFunction,
  type CatalogRelation
} from '../src/OperationErrorsPlugin/analyze.ts'

const signature = (name: string, parameters: CatalogFunction['parameters']): string =>
  `CREATE FUNCTION m.${name}(${parameters.map((p) => `${p.name} ${p.type}`).join(', ')}) RETURNS void`

const plpgsql = (
  name: string,
  body: string,
  parameters: CatalogFunction['parameters'] = []
): CatalogFunction => ({
  schema: 'm',
  name,
  language: 'plpgsql',
  definition: `${signature(name, parameters)} LANGUAGE plpgsql AS $fn$ ${body} $fn$`,
  parameters
})

const sql = (name: string, body: string): CatalogFunction => ({
  schema: 'm',
  name,
  language: 'sql',
  definition: `${signature(name, [])} LANGUAGE sql ${body}`,
  parameters: []
})

const table = (name: string, columns: CatalogRelation['columns'] = []): CatalogRelation => ({
  schema: 'm',
  name,
  definition: null,
  expressions: [],
  columns
})

const TYPES: Catalog['types'] = [
  { name: 'text', kind: 'text' },
  { name: 'uuid', kind: 'uuid' },
  { name: 'integer', kind: 'integer' },
  { name: 'boolean', kind: 'boolean' },
  { name: 'm.code', kind: 'text' }
]

const catalog = (parts: Partial<Catalog>): Catalog => ({
  functions: [],
  relations: [],
  triggers: [],
  cascades: [],
  types: TYPES,
  scalars: ['m.code'],
  ...parts
})

const codes = async (given: Catalog, name: string): Promise<string[]> =>
  (await analyzeCatalog(given)).errorsOf('m', name)!.errors.map((error) => error.code)

test('a raise names its code, its SQLSTATE and the keys of its detail', async () => {
  const analysis = await analyzeCatalog(
    catalog({
      functions: [
        plpgsql(
          'door',
          `BEGIN
             -- RAISE EXCEPTION 'M.DOOR.COMMENTED';
             PERFORM 'RAISE EXCEPTION ''M.DOOR.QUOTED''';
             RAISE NOTICE 'M.DOOR.NOTICE';
             RAISE SQLSTATE 'KE001';
             RAISE division_by_zero;
             RAISE EXCEPTION 'M.DOOR.REFUSED'
               USING DETAIL = jsonb_build_object('a', 1, 'b', now())::text;
             RAISE EXCEPTION USING MESSAGE = 'M.DOOR.DEAD', ERRCODE = 'UNPRC';
           END`
        )
      ]
    })
  )
  assert.deepEqual(analysis.errorsOf('m', 'door'), {
    errors: [
      { code: 'M.DOOR.DEAD', sqlstates: ['UNPRC'], detail: {}, detailOpen: false },
      {
        code: 'M.DOOR.REFUSED',
        sqlstates: ['P0001'],
        detail: { a: 'integer', b: null },
        detailOpen: false
      }
    ],
    unread: []
  })
  assert.equal(analysis.errorsOf('m', 'absent'), null)
})

// The same code raised under two SQLSTATEs in two places of one schema: a
// function sees only the SQLSTATEs of the raises it reaches, so a code that
// one door raises as a business refusal and another raises as a defect is not
// answered as a value by the door that raises the defect.
test('the SQLSTATEs of a code are those of the raises the function reaches', async () => {
  const analysis = await analyzeCatalog(
    catalog({
      functions: [
        plpgsql('refusing', `BEGIN RAISE EXCEPTION 'M.SHARED.CODE'; END`),
        plpgsql('defective', `BEGIN RAISE EXCEPTION 'M.SHARED.CODE' USING ERRCODE = 'UNPRC'; END`),
        plpgsql('both', `BEGIN PERFORM m.refusing(); PERFORM m.defective(); END`)
      ]
    })
  )
  const sqlstates = (name: string) =>
    analysis.errorsOf('m', name)!.errors.map((error) => [error.code, error.sqlstates])
  assert.deepEqual(sqlstates('refusing'), [['M.SHARED.CODE', ['P0001']]])
  assert.deepEqual(sqlstates('defective'), [['M.SHARED.CODE', ['UNPRC']]])
  assert.deepEqual(sqlstates('both'), [['M.SHARED.CODE', ['P0001', 'UNPRC']]])
})

// A mutation of a table runs no function of its own: what it may raise is what
// its write reaches, by event.
test('a write of a table raises what its triggers, cascades and expressions reach', async () => {
  const given = catalog({
    functions: [
      plpgsql('on_insert', `BEGIN RAISE EXCEPTION 'M.ON_INSERT.REFUSED'; END`),
      plpgsql(
        'on_update',
        `BEGIN RAISE EXCEPTION 'M.ON_UPDATE.REFUSED' USING ERRCODE = 'UNPRC'; END`
      ),
      plpgsql('on_child_delete', `BEGIN RAISE EXCEPTION 'M.ON_CHILD_DELETE.REFUSED'; END`),
      plpgsql('in_check', `BEGIN RAISE EXCEPTION 'M.IN_CHECK.REFUSED'; END`),
      plpgsql('computed', `BEGIN RAISE EXCEPTION 'M.%.REFUSED', p_name; END`, [
        { name: 'p_name', type: 'text' }
      ])
    ],
    relations: [
      { ...table('written'), expressions: ['m.in_check(id)'] },
      table('parent'),
      table('child'),
      table('opaque')
    ],
    triggers: [
      {
        schema: 'm',
        relation: 'written',
        events: ['insert'],
        functionSchema: 'm',
        functionName: 'on_insert'
      },
      {
        schema: 'm',
        relation: 'written',
        events: ['update'],
        functionSchema: 'm',
        functionName: 'on_update'
      },
      {
        schema: 'm',
        relation: 'child',
        events: ['delete'],
        functionSchema: 'm',
        functionName: 'on_child_delete'
      },
      {
        schema: 'm',
        relation: 'opaque',
        events: ['insert'],
        functionSchema: 'm',
        functionName: 'computed'
      }
    ],
    cascades: [
      {
        schema: 'm',
        relation: 'parent',
        columns: ['id'],
        event: 'delete',
        childSchema: 'm',
        childRelation: 'child',
        childColumns: ['parent_id'],
        childEvent: 'delete'
      }
    ]
  })
  const analysis = await analyzeCatalog(given)
  const write = (relation: string, event: 'insert' | 'update' | 'delete') =>
    analysis.errorsOfWrite(relation, event)!.errors.map((error) => [error.code, error.sqlstates])
  assert.deepEqual(write('m.written', 'insert'), [
    ['M.IN_CHECK.REFUSED', ['P0001']],
    ['M.ON_INSERT.REFUSED', ['P0001']]
  ])
  assert.deepEqual(write('m.written', 'update'), [
    ['M.IN_CHECK.REFUSED', ['P0001']],
    ['M.ON_UPDATE.REFUSED', ['UNPRC']]
  ])
  assert.deepEqual(write('m.written', 'delete'), [['M.IN_CHECK.REFUSED', ['P0001']]])
  assert.deepEqual(write('m.parent', 'delete'), [['M.ON_CHILD_DELETE.REFUSED', ['P0001']]])
  assert.deepEqual(write('m.parent', 'insert'), [])
  assert.deepEqual(analysis.errorsOfWrite('m.opaque', 'insert')!.unread, [
    { routine: 'm.computed', reason: 'codeNotALiteral' }
  ])
  assert.equal(analysis.errorsOfWrite('m.absent', 'insert'), null)
})

test('the helper call names the code, by position and by name, in either kind of SQL body', async () => {
  const analysis = await analyzeCatalog(
    catalog({
      functions: [
        {
          schema: 'public',
          name: 'raise_exception',
          language: 'plpgsql',
          definition: `CREATE FUNCTION public.raise_exception(message text) RETURNS void LANGUAGE plpgsql AS $fn$ BEGIN RAISE EXCEPTION USING MESSAGE = message; END $fn$`,
          parameters: []
        },
        sql(
          'positional',
          `AS $fn$ SELECT public.raise_exception('M.POSITIONAL.REFUSED', jsonb_build_object('k', 1)::text) $fn$`
        ),
        sql(
          'by_name',
          `BEGIN ATOMIC SELECT public.raise_exception(message => 'M.BY_NAME.REFUSED'::text, detail => (jsonb_strip_nulls(jsonb_build_object('k', true)))::text); END`
        )
      ]
    })
  )
  assert.deepEqual(analysis.errorsOf('m', 'positional'), {
    errors: [
      {
        code: 'M.POSITIONAL.REFUSED',
        sqlstates: ['P0001'],
        detail: { k: 'integer' },
        detailOpen: false
      }
    ],
    unread: []
  })
  assert.deepEqual(analysis.errorsOf('m', 'by_name')!.errors, [
    { code: 'M.BY_NAME.REFUSED', sqlstates: ['P0001'], detail: { k: 'boolean' }, detailOpen: false }
  ])
})

test('a routine raises what it reaches: calls, views, triggers and cascades', async () => {
  const given = catalog({
    functions: [
      plpgsql(
        'door',
        `BEGIN PERFORM m.inner_call(); INSERT INTO m.written (id) VALUES (1); PERFORM 1 FROM m.read_view; DELETE FROM m.parent; END`
      ),
      plpgsql('inner_call', `BEGIN RAISE EXCEPTION 'M.INNER_CALL.REFUSED'; END`),
      plpgsql('on_insert', `BEGIN RAISE EXCEPTION 'M.ON_INSERT.REFUSED'; END`),
      plpgsql('on_update', `BEGIN RAISE EXCEPTION 'M.ON_UPDATE.REFUSED'; END`),
      plpgsql('on_child_delete', `BEGIN RAISE EXCEPTION 'M.ON_CHILD_DELETE.REFUSED'; END`),
      plpgsql('in_view', `BEGIN RAISE EXCEPTION 'M.IN_VIEW.REFUSED'; END`),
      plpgsql('in_check', `BEGIN RAISE EXCEPTION 'M.IN_CHECK.REFUSED'; END`),
      plpgsql('unreached', `BEGIN RAISE EXCEPTION 'M.UNREACHED.REFUSED'; END`)
    ],
    relations: [
      { ...table('written'), expressions: ['m.in_check(id)'] },
      table('parent'),
      table('child'),
      { ...table('read_view'), definition: 'SELECT m.in_view() AS x FROM m.parent' }
    ],
    triggers: [
      {
        schema: 'm',
        relation: 'written',
        events: ['insert'],
        functionSchema: 'm',
        functionName: 'on_insert'
      },
      {
        schema: 'm',
        relation: 'written',
        events: ['update'],
        functionSchema: 'm',
        functionName: 'on_update'
      },
      {
        schema: 'm',
        relation: 'child',
        events: ['delete'],
        functionSchema: 'm',
        functionName: 'on_child_delete'
      }
    ],
    cascades: [
      {
        schema: 'm',
        relation: 'parent',
        event: 'delete',
        columns: ['id'],
        childSchema: 'm',
        childRelation: 'child',
        childEvent: 'delete',
        childColumns: ['parent_id']
      }
    ]
  })
  assert.deepEqual(await codes(given, 'door'), [
    'M.INNER_CALL.REFUSED',
    'M.IN_CHECK.REFUSED',
    'M.IN_VIEW.REFUSED',
    'M.ON_CHILD_DELETE.REFUSED',
    'M.ON_INSERT.REFUSED'
  ])
})

test('an update cascades only when it sets a referenced column, and a view passes its write on', async () => {
  const given = catalog({
    functions: [
      plpgsql(
        'renames',
        `BEGIN UPDATE m.parent p SET name = 'x', touched_at = now() WHERE p.id = 1; END`
      ),
      plpgsql('rekeys', `BEGIN UPDATE m.parent SET (id, name) = (2, 'x'); END`),
      plpgsql(
        'upserts',
        `BEGIN INSERT INTO m.parent (id) VALUES (1) ON CONFLICT (id) DO UPDATE SET id = excluded.id; END`
      ),
      plpgsql(
        'upserts_name',
        `BEGIN INSERT INTO m.parent (id) VALUES (1) ON CONFLICT (id) DO UPDATE SET name = 'x'; END`
      ),
      plpgsql('through_view', `BEGIN UPDATE m.parent_view SET id = 2; END`),
      plpgsql('on_child_update', `BEGIN RAISE EXCEPTION 'M.ON_CHILD_UPDATE.REFUSED'; END`)
    ],
    relations: [
      table('parent'),
      table('child'),
      {
        ...table('parent_view'),
        definition: 'SELECT p.id, (SELECT 1 FROM m.child) AS n FROM m.parent p'
      }
    ],
    triggers: [
      {
        schema: 'm',
        relation: 'child',
        events: ['update'],
        functionSchema: 'm',
        functionName: 'on_child_update'
      }
    ],
    cascades: [
      {
        schema: 'm',
        relation: 'parent',
        event: 'update',
        columns: ['id'],
        childSchema: 'm',
        childRelation: 'child',
        childEvent: 'update',
        childColumns: ['parent_id']
      }
    ]
  })
  assert.deepEqual(await codes(given, 'renames'), [])
  assert.deepEqual(await codes(given, 'rekeys'), ['M.ON_CHILD_UPDATE.REFUSED'])
  assert.deepEqual(await codes(given, 'upserts'), ['M.ON_CHILD_UPDATE.REFUSED'])
  assert.deepEqual(await codes(given, 'upserts_name'), [])
  assert.deepEqual(await codes(given, 'through_view'), ['M.ON_CHILD_UPDATE.REFUSED'])
})

test('a handler keeps what it catches and does not raise again', async () => {
  const raises = plpgsql(
    'raises',
    `BEGIN
       RAISE EXCEPTION 'M.RAISES.A';
       RAISE EXCEPTION 'M.RAISES.B';
       RAISE EXCEPTION 'M.RAISES.DEAD' USING ERRCODE = 'UNPRC';
     END`
  )
  const handled = (name: string, handlers: string): CatalogFunction =>
    plpgsql(name, `BEGIN BEGIN PERFORM m.raises(); EXCEPTION ${handlers} END; END`)
  const given = catalog({
    functions: [
      raises,
      handled('swallows', `WHEN OTHERS THEN INSERT INTO m.log (message) VALUES (SQLERRM);`),
      handled('raises_again', `WHEN OTHERS THEN RAISE;`),
      handled('native', `WHEN unique_violation THEN RAISE EXCEPTION 'M.NATIVE.TAKEN';`),
      handled('by_sqlstate', `WHEN sqlstate 'P0001' THEN NULL;`),
      handled('by_name', `WHEN raise_exception OR unique_violation THEN NULL;`),
      handled(
        'all_but',
        `WHEN OTHERS THEN IF SQLERRM NOT IN ('M.RAISES.A', 'M.RAISES.B') THEN RAISE; END IF; PERFORM 1;`
      ),
      handled(
        'all_but_one',
        `WHEN sqlstate 'P0001' THEN IF sqlerrm <> 'M.RAISES.A' THEN RAISE; END IF;`
      ),
      handled(
        'translates',
        `WHEN OTHERS THEN IF SQLERRM = 'M.RAISES.A' THEN RAISE EXCEPTION 'M.TRANSLATES.A' USING DETAIL = jsonb_build_object('k', 1)::text; END IF; RAISE;`
      ),
      handled(
        'falls_through',
        `WHEN OTHERS THEN IF SQLERRM = 'M.RAISES.A' THEN PERFORM 1; END IF; RAISE;`
      ),
      handled(
        'raises_in_loop',
        `WHEN OTHERS THEN IF SQLERRM = 'M.RAISES.A' THEN RETURN; END IF; FOR i IN 1..2 LOOP RAISE; END LOOP;`
      ),
      handled('first_wins', `WHEN raise_exception THEN RAISE; WHEN OTHERS THEN NULL;`),
      handled(
        'inner_handler',
        `WHEN OTHERS THEN BEGIN PERFORM 1; EXCEPTION WHEN OTHERS THEN RAISE; END;`
      ),
      plpgsql(
        'outside',
        `BEGIN BEGIN NULL; EXCEPTION WHEN OTHERS THEN NULL; END; PERFORM m.raises(); END`
      ),
      plpgsql('calls_handled', `BEGIN PERFORM m.swallows(); END`)
    ],
    relations: [table('log')]
  })
  const all = ['M.RAISES.A', 'M.RAISES.B', 'M.RAISES.DEAD']
  assert.deepEqual(await codes(given, 'swallows'), [])
  assert.deepEqual(await codes(given, 'raises_again'), all)
  assert.deepEqual(await codes(given, 'native'), ['M.NATIVE.TAKEN', ...all])
  assert.deepEqual(await codes(given, 'by_sqlstate'), ['M.RAISES.DEAD'])
  assert.deepEqual(await codes(given, 'by_name'), ['M.RAISES.DEAD'])
  assert.deepEqual(await codes(given, 'all_but'), ['M.RAISES.DEAD'])
  assert.deepEqual(await codes(given, 'all_but_one'), ['M.RAISES.B', 'M.RAISES.DEAD'])
  assert.deepEqual(await codes(given, 'translates'), [
    'M.RAISES.B',
    'M.RAISES.DEAD',
    'M.TRANSLATES.A'
  ])
  assert.deepEqual(await codes(given, 'falls_through'), all)
  assert.deepEqual(await codes(given, 'raises_in_loop'), all)
  assert.deepEqual(await codes(given, 'first_wins'), ['M.RAISES.A', 'M.RAISES.B'])
  assert.deepEqual(await codes(given, 'inner_handler'), [])
  assert.deepEqual(await codes(given, 'outside'), all)
  assert.deepEqual(await codes(given, 'calls_handled'), [])
})

// The parser alone refuses each of these: it takes a type it does not know for
// a row type.
test("a body with variables of the repository's own scalar and array types is read", async () => {
  const given = catalog({
    functions: [
      plpgsql(
        'door',
        `DECLARE
           v_rows m.item%ROWTYPE[];
           v_items m.item[] := ARRAY[]::m.item[];
           v_code m.code;
           v_other m.code;
         BEGIN
           SELECT 'a', 'b' INTO v_code, v_other;
           SELECT array_agg(i), array_agg(i) INTO v_rows, v_items FROM m.item i;
           INSERT INTO m.codex (id) VALUES (1);
           RAISE EXCEPTION 'M.DOOR.REFUSED';
         END`
      ),
      plpgsql('on_codex', `BEGIN RAISE EXCEPTION 'M.ON_CODEX.REFUSED'; END`)
    ],
    // A relation whose name only starts with the scalar type's.
    relations: [table('item'), table('codex')],
    triggers: [
      {
        schema: 'm',
        relation: 'codex',
        events: ['insert'],
        functionSchema: 'm',
        functionName: 'on_codex'
      }
    ]
  })
  const read = (await analyzeCatalog(given)).errorsOf('m', 'door')!
  assert.deepEqual(
    read.errors.map((error) => error.code),
    ['M.DOOR.REFUSED', 'M.ON_CODEX.REFUSED']
  )
  assert.deepEqual(read.unread, [])
})

test('what cannot be read is named, not dropped', async () => {
  const given = catalog({
    functions: [
      plpgsql(
        'door',
        `BEGIN PERFORM m.dynamic(); PERFORM m.computed('x'); PERFORM m.formatted('x'); PERFORM m.broken(); END`
      ),
      plpgsql('dynamic', `BEGIN EXECUTE format('SELECT m.from_text() FROM %I', 'x'); END`),
      plpgsql(
        'computed',
        `BEGIN RAISE EXCEPTION USING MESSAGE = 'M.' || p_name || '.REFUSED'; END`,
        [{ name: 'p_name', type: 'text' }]
      ),
      plpgsql('formatted', `BEGIN RAISE EXCEPTION 'M.%.REFUSED', p_name; END`, [
        { name: 'p_name', type: 'text' }
      ]),
      plpgsql('broken', `BEGIN this is not PL/pgSQL END`)
    ]
  })
  assert.deepEqual((await analyzeCatalog(given)).errorsOf('m', 'door'), {
    errors: [],
    unread: [
      { routine: 'm.broken', reason: 'textNotRead' },
      { routine: 'm.computed', reason: 'codeNotALiteral' },
      { routine: 'm.dynamic', reason: 'dynamicSql' },
      { routine: 'm.formatted', reason: 'codeNotALiteral' }
    ]
  })
})

test('a detail value is typed from what the function declares', async () => {
  const given = catalog({
    functions: [
      plpgsql(
        'door',
        `DECLARE
           v_id uuid;
           v_count int := 0;
           v_code m.item.code%TYPE;
           v_item m.item%ROWTYPE;
           v_row m.item;
           v_when timestamptz;
           v_detail jsonb;
         BEGIN
           RAISE EXCEPTION 'M.DOOR.TYPED' USING DETAIL = jsonb_build_object(
             'param', p_name, 'qualified', door.p_name, 'variable', v_id, 'count', v_count,
             'of_column', v_code, 'row_column', v_item.id, 'composite_column', (v_row.code),
             'literal', 'x', 'flag', true, 'cast', (v_when)::text, 'untyped', v_when,
             'expression', lower(p_name))::text;
           RAISE EXCEPTION 'M.DOOR.DISAGREES' USING DETAIL = jsonb_build_object('k', v_id)::text;
           RAISE EXCEPTION 'M.DOOR.DISAGREES' USING DETAIL = jsonb_build_object('k', p_name, 'sometimes', 1)::text;
           RAISE EXCEPTION 'M.DOOR.OPEN' USING DETAIL = v_detail::text;
         END`,
        [{ name: 'p_name', type: 'text' }]
      )
    ],
    relations: [
      table('item', [
        { name: 'id', type: 'uuid' },
        { name: 'code', type: 'm.code' }
      ])
    ]
  })
  const read = (await analyzeCatalog(given)).errorsOf('m', 'door')!
  assert.deepEqual(read.unread, [{ routine: 'm.door', reason: 'detailKeysNotLiterals' }])
  const [disagrees, open, typed] = read.errors
  assert.deepEqual(typed!.detail, {
    cast: 'text',
    composite_column: 'text',
    count: 'integer',
    expression: null,
    flag: 'boolean',
    literal: 'text',
    of_column: 'text',
    param: 'text',
    qualified: 'text',
    row_column: 'uuid',
    untyped: null,
    variable: 'uuid'
  })
  assert.deepEqual(disagrees!.detail, { k: null, sometimes: 'integer' })
  assert.deepEqual(open, {
    code: 'M.DOOR.OPEN',
    sqlstates: ['P0001'],
    detail: {},
    detailOpen: true
  })
})
