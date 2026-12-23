// A real schema build on a real database: the plugin reads the catalog at
// introspection and answers each function-backed mutation's result as a union
// of its payload and the published refusals its function may raise. The lab
// creates and drops its own database, so it needs a superuser connection
// (`PGHOST`, `PGPORT`, `PGUSER`) and is run by `yarn test:lab` in the CI
// `lab` job, never by `yarn test`: a job without a server would otherwise
// report a skipped test, which is not a green result.
//
// The fixture is one door whose function refuses in every way the plugin tells
// apart: a business refusal raised by a function it calls (decided to be
// answered as a value), a defect under another SQLSTATE (not lifted), a refusal
// a handler keeps (not raised), one decided to fail the request and one raised
// from dynamic SQL (not readable, so not raised). The schema is checked for
// exactly the answered member and its typed fields; the door is then run each
// way, the write it makes before refusing is checked gone, and a read through
// the payload is checked to follow the write.
//
// The plugin answers only the functions that opt in to its behavior
// `operationErrors`: the main build opts every function in through the preset's
// `schema.defaultBehavior`, where one function opts out by its smart tag; a
// build without that default answers only the function whose tag opts it in.
import 'graphile-config'
import assert from 'node:assert/strict'
import process from 'node:process'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { grafastGraphql } from 'grafast'
import { isObjectType, isUnionType } from 'graphql'
import pg from 'pg'
import { makeSchema } from 'postgraphile'
import { exportSchema } from 'graphile-export'
import { makePgService } from 'postgraphile/adaptors/pg'
import { PostGraphileAmberPreset } from 'postgraphile/presets/amber'
import {
  OperationErrorsPlugin,
  operationErrorsReportingPreset,
  type FunctionMutationReport,
  type MutationErrorsReport,
  type TableMutationReport,
  type OperationErrorsOptions
} from '../src/index.ts'

const DATABASE = 'pg_operation_errors_lab'
const MODULE = 'operation_errors_fixture'
const DOOR = `${MODULE}_door`
const ID = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b'

const FIXTURE = `
    CREATE SCHEMA ${MODULE};
    CREATE SCHEMA ${DOOR};
    CREATE TABLE ${MODULE}.written (how text NOT NULL);

    CREATE FUNCTION ${MODULE}.refuse(p_id uuid) RETURNS void
      LANGUAGE plpgsql AS $fn$
    DECLARE
      v_attempts int := 3;
    BEGIN
      RAISE EXCEPTION 'OPERATION_ERRORS_FIXTURE.REFUSE.REFUSED'
        USING DETAIL = jsonb_build_object(
          'id', p_id, 'attempts', v_attempts, 'allowed', false, 'note', 'x',
          'at', now())::text;
    END
    $fn$;

    CREATE FUNCTION ${DOOR}.answer(p_how text, p_id uuid) RETURNS text
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $fn$
    BEGIN
      INSERT INTO ${MODULE}.written (how) VALUES (p_how);
      IF p_how = 'refused' THEN
        PERFORM ${MODULE}.refuse(p_id);
      ELSIF p_how = 'defect' THEN
        RAISE EXCEPTION 'OPERATION_ERRORS_FIXTURE.ANSWER.DEFECT' USING ERRCODE = 'XX000';
      ELSIF p_how = 'caught' THEN
        BEGIN
          RAISE EXCEPTION 'OPERATION_ERRORS_FIXTURE.ANSWER.CAUGHT';
        EXCEPTION
          WHEN OTHERS THEN NULL;
        END;
      ELSIF p_how = 'unpublished' THEN
        RAISE EXCEPTION 'OPERATION_ERRORS_FIXTURE.ANSWER.UNPUBLISHED';
      ELSIF p_how = 'unlisted' THEN
        EXECUTE 'DO $do$ BEGIN RAISE EXCEPTION ''OPERATION_ERRORS_FIXTURE.ANSWER.UNLISTED''; END $do$';
      END IF;
      RETURN p_how;
    END
    $fn$;

    CREATE FUNCTION ${DOOR}.written_count() RETURNS int
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
      RETURN (SELECT count(*)::int FROM ${MODULE}.written);

    -- Reaches the same refusal and decides nothing: a refusal is decided once,
    -- for every mutation that reaches it.
    CREATE FUNCTION ${DOOR}.undeclared(p_id uuid) RETURNS text
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $fn$
    BEGIN
      PERFORM ${MODULE}.refuse(p_id);
      RETURN 'never';
    END
    $fn$;

    -- Reach the same refusal and opt in, or out, by their own smart tags.
    CREATE FUNCTION ${DOOR}.tagged_in(p_id uuid) RETURNS text
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $fn$
    BEGIN
      PERFORM ${MODULE}.refuse(p_id);
      RETURN 'never';
    END
    $fn$;
    CREATE FUNCTION ${DOOR}.tagged_out(p_id uuid) RETURNS text
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $fn$
    BEGIN
      PERFORM ${MODULE}.refuse(p_id);
      RETURN 'never';
    END
    $fn$;

    COMMENT ON FUNCTION ${DOOR}.answer(text, uuid) IS E'@name operationErrorsFixtureAnswer';
    COMMENT ON FUNCTION ${DOOR}.written_count() IS E'@name operationErrorsFixtureWrittenCount';
    COMMENT ON FUNCTION ${DOOR}.undeclared(uuid) IS E'@name operationErrorsFixtureUndeclared';
    COMMENT ON FUNCTION ${DOOR}.tagged_in(uuid) IS
      E'@name operationErrorsFixtureTaggedIn\n@behavior +operationErrors';
    -- One code, raised as a business refusal by one door and as a defect by
    -- another: only the first answers it as a value.
    CREATE FUNCTION ${DOOR}.shared_refusal() RETURNS text
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $fn$
    BEGIN
      RAISE EXCEPTION 'OPERATION_ERRORS_FIXTURE.SHARED.CODE';
    END
    $fn$;
    CREATE FUNCTION ${DOOR}.shared_defect() RETURNS text
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $fn$
    BEGIN
      RAISE EXCEPTION 'OPERATION_ERRORS_FIXTURE.SHARED.CODE' USING ERRCODE = 'XX000';
    END
    $fn$;
    COMMENT ON FUNCTION ${DOOR}.shared_refusal() IS E'@name operationErrorsFixtureSharedRefusal';
    COMMENT ON FUNCTION ${DOOR}.shared_defect() IS E'@name operationErrorsFixtureSharedDefect';

    -- A table whose triggers refuse: one code only a table mutation reaches,
    -- one a function mutation reaches too.
    CREATE TABLE ${MODULE}.guarded (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      name text NOT NULL
    );
    CREATE FUNCTION ${MODULE}.raise_shared() RETURNS void
      LANGUAGE plpgsql AS $fn$
    BEGIN
      RAISE EXCEPTION 'OPERATION_ERRORS_FIXTURE.GUARDED.SHARED';
    END
    $fn$;
    CREATE FUNCTION ${MODULE}.guard() RETURNS trigger
      LANGUAGE plpgsql AS $fn$
    BEGIN
      IF NEW.name = 'refuse' THEN
        RAISE EXCEPTION 'OPERATION_ERRORS_FIXTURE.GUARDED.REFUSED';
      ELSIF NEW.name = 'shared' THEN
        PERFORM ${MODULE}.raise_shared();
      END IF;
      RETURN NEW;
    END
    $fn$;
    CREATE TRIGGER guard BEFORE INSERT OR UPDATE ON ${MODULE}.guarded
      FOR EACH ROW EXECUTE FUNCTION ${MODULE}.guard();

    -- A code the reading cannot follow: it is built from a parameter.
    CREATE FUNCTION ${DOOR}.computed_code(p_reason text) RETURNS text
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $fn$
    BEGIN
      RAISE EXCEPTION USING MESSAGE = 'OPERATION_ERRORS_FIXTURE.COMPUTED.' || p_reason;
    END
    $fn$;
    COMMENT ON FUNCTION ${DOOR}.computed_code(text) IS E'@name operationErrorsFixtureComputedCode';

    -- Raises nothing.
    CREATE FUNCTION ${DOOR}.quiet() RETURNS text
      LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = ''
      RETURN 'quiet';

    COMMENT ON FUNCTION ${DOOR}.quiet() IS E'@name operationErrorsFixtureQuiet';
    COMMENT ON FUNCTION ${DOOR}.tagged_out(uuid) IS
      E'@name operationErrorsFixtureTaggedOut\n@behavior -operationErrors';
`

const FIXTURE_FIELD = 'operationErrorsFixtureAnswer'
const TAGGED_IN_FIELD = 'operationErrorsFixtureTaggedIn'
const TAGGED_OUT_FIELD = 'operationErrorsFixtureTaggedOut'
const REFUSED = 'OPERATION_ERRORS_FIXTURE.REFUSE.REFUSED'
const UNPUBLISHED = 'OPERATION_ERRORS_FIXTURE.ANSWER.UNPUBLISHED'
const STAYS_UNREAD: OperationErrorsOptions['unreadVerdicts'] = {
  codeNotALiteral: 'staysUnread',
  textNotRead: 'staysUnread',
  detailKeysNotLiterals: 'staysUnread',
  dynamicSql: 'staysUnread'
}
const VERDICTS: NonNullable<OperationErrorsOptions['refusalVerdicts']> = {
  [REFUSED]: 'answeredAsAValueOfTheResult',
  [UNPUBLISHED]: 'failsTheRequest',
  'OPERATION_ERRORS_FIXTURE.SHARED.CODE': 'answeredAsAValueOfTheResult',
  'OPERATION_ERRORS_FIXTURE.GUARDED.REFUSED': 'failsTheRequest',
  'OPERATION_ERRORS_FIXTURE.GUARDED.SHARED': 'answeredAsAValueOfTheResult'
}
const REFUSED_TYPE = 'OperationErrorsFixtureRefuseRefusedError'

interface AnswerResult {
  data: Record<string, unknown> | null
  error: string | undefined
}

/**
 * `release()` returns when the pool has sent its goodbyes, not when the server
 * has reaped the backends; `DROP DATABASE … WITH (FORCE)` would then terminate
 * them under a client that logs the termination as an error. Waits (for two
 * seconds at most) until none is left.
 */
async function backendsGone(admin: pg.Client, database: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const { rowCount } = await admin.query('SELECT 1 FROM pg_stat_activity WHERE datname = $1', [
      database
    ])
    if (rowCount === 0) return
    await sleep(20)
  }
}

test('a mutation answers its payload or the refusals it publishes', async () => {
  const host = process.env['PGHOST'] ?? '127.0.0.1'
  const port = process.env['PGPORT'] ?? '5432'
  const user = process.env['PGUSER'] ?? 'postgres'
  const adminDatabase = process.env['PGDATABASE'] ?? 'postgres'
  const admin = new pg.Client({
    connectionString: `postgres://${user}@${host}:${port}/${adminDatabase}`
  })
  await admin.connect()
  const labUrl = `postgres://${user}@${host}:${port}/${DATABASE}`
  let pool: pg.Pool | undefined
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`)
    await admin.query(`CREATE DATABASE ${DATABASE}`)
    const fixture = new pg.Client({ connectionString: labUrl })
    await fixture.connect()
    try {
      await fixture.query(FIXTURE)
    } finally {
      await fixture.end()
    }

    pool = new pg.Pool({ connectionString: labUrl })

    // The plugin's options under test: the fixture answers one refusal as a
    // value and lets the other readable refusal of the door fail the request.
    // Every function opts in through the preset unless `optIn` is 'tag'.
    const build = async (options: OperationErrorsOptions, optIn: 'preset' | 'tag' = 'preset') =>
      makeSchema({
        extends: [PostGraphileAmberPreset],
        plugins: [OperationErrorsPlugin(options)],
        pgServices: [makePgService({ pool: pool!, schemas: [MODULE, DOOR] })],
        schema: optIn === 'preset' ? { defaultBehavior: '+operationErrors' } : {}
      })
    const memberNames = (type: unknown): string[] | string =>
      isUnionType(type) ? type.getTypes().map((each) => each.name) : String(type)
    const failure = (options: OperationErrorsOptions): Promise<string> =>
      build(options).then(
        () => 'the build went through',
        (error: unknown) => String(error)
      )

    const { schema, resolvedPreset } = await build({
      sqlstates: ['P0001'],
      unreadVerdicts: STAYS_UNREAD,
      refusalVerdicts: VERDICTS
    })
    const mutationFields = schema.getMutationType()?.getFields() ?? {}
    const field = mutationFields[FIXTURE_FIELD]
    assert.ok(field, 'the fixture door is published as a mutation')
    const result = field.type
    assert.ok(isUnionType(result), `${field.name} answers ${String(result)}, not a union`)
    const members = result.getTypes().map((type) => type.name)
    const payload = members.find((name) => name.endsWith('Payload'))
    assert.equal(members.length, 2, `saw ${members.join(', ')}`)
    assert.ok(payload !== undefined)
    assert.ok(members.includes(REFUSED_TYPE), `saw ${members.join(', ')}`)

    const undeclared = mutationFields['operationErrorsFixtureUndeclared']?.type
    assert.ok(isUnionType(undeclared))
    assert.deepEqual(
      undeclared.getTypes().map((type) => type.name),
      ['OperationErrorsFixtureUndeclaredPayload', REFUSED_TYPE],
      'a refusal decided once is a member of every mutation that reaches it'
    )

    assert.deepEqual(
      memberNames(mutationFields[TAGGED_IN_FIELD]?.type),
      ['OperationErrorsFixtureTaggedInPayload', REFUSED_TYPE],
      'a function opted in by its tag and by the preset answers the refusal too'
    )
    assert.equal(
      memberNames(mutationFields[TAGGED_OUT_FIELD]?.type),
      'OperationErrorsFixtureTaggedOutPayload',
      'a function whose tag opts it out keeps its plain payload under a global opt-in'
    )

    const refusedType = schema.getType(REFUSED_TYPE)
    assert.ok(isObjectType(refusedType))
    assert.deepEqual(
      Object.fromEntries(
        Object.values(refusedType.getFields()).map((each) => [each.name, String(each.type)])
      ),
      {
        errorCode: 'String!',
        allowed: 'Boolean',
        at: 'JSON',
        attempts: 'Int',
        id: 'UUID',
        note: 'String'
      },
      'the refusal is a type whose fields are the keys of its DETAIL, typed'
    )
    assert.ok(refusedType.getInterfaces().some((each) => each.name === 'OperationError'))

    const payloadType = schema.getType(payload!)
    assert.ok(isObjectType(payloadType))
    const resultField = Object.keys(payloadType.getFields()).find(
      (name) => name !== 'clientMutationId' && name !== 'query'
    )
    const countField = Object.values(schema.getQueryType()?.getFields() ?? {}).find(
      (each) => each.name === 'operationErrorsFixtureWrittenCount'
    )
    assert.ok(countField, 'the fixture count is published as a query')
    assert.equal(
      String(countField.type),
      'Int',
      'a function that is not a mutation is left as it is under a global opt-in'
    )

    async function answer(how: string): Promise<AnswerResult> {
      const response = (await grafastGraphql({
        schema,
        source: `mutation ($how: String!) {
          answer: ${field!.name}(input: { pHow: $how, pId: "${ID}" }) {
            __typename
            ... on ${payload} { ${resultField} query { written: ${countField!.name} } }
            ... on OperationError { errorCode }
            ... on ${REFUSED_TYPE} { id attempts allowed note at }
          }
        }`,
        variableValues: { how },
        resolvedPreset,
        requestContext: {}
      })) as {
        data?: { answer: Record<string, unknown> | null } | null
        errors?: readonly { message: string }[]
      }
      return { data: response.data?.answer ?? null, error: response.errors?.[0]?.message }
    }

    const done = await answer('done')
    assert.equal(done.error, undefined)
    assert.equal(done.data?.['__typename'], payload)
    assert.equal(done.data?.[resultField ?? ''], 'done')
    assert.equal(
      (done.data?.['query'] as { written?: number } | undefined)?.written,
      1,
      'what the payload reads is read after the write'
    )

    const refused = await answer('refused')
    assert.equal(refused.error, undefined)
    assert.equal(refused.data?.['__typename'], REFUSED_TYPE)
    assert.equal(refused.data?.['errorCode'], 'OPERATION_ERRORS_FIXTURE.REFUSE.REFUSED')
    assert.equal(refused.data?.['id'], ID)
    assert.equal(refused.data?.['attempts'], 3)
    assert.equal(refused.data?.['allowed'], false)
    assert.equal(refused.data?.['note'], 'x')
    assert.equal(typeof refused.data?.['at'], 'string')

    const caught = await answer('caught')
    assert.equal(caught.error, undefined)
    assert.equal(
      caught.data?.['__typename'],
      payload,
      'a refusal a handler keeps does not reach the caller'
    )

    const defect = await answer('defect')
    assert.equal(defect.data, null)
    assert.equal(defect.error, 'OPERATION_ERRORS_FIXTURE.ANSWER.DEFECT')

    const unpublished = await answer('unpublished')
    assert.equal(unpublished.data, null)
    assert.equal(unpublished.error, 'OPERATION_ERRORS_FIXTURE.ANSWER.UNPUBLISHED')

    const unlisted = await answer('unlisted')
    assert.equal(unlisted.data, null)
    assert.equal(unlisted.error, 'OPERATION_ERRORS_FIXTURE.ANSWER.UNLISTED')

    // What could not be read is judged by its reason, one verdict for each
    // reason the plugin knows. The fixture reaches dynamic SQL (`answer`) and a
    // code built from a parameter (`computed_code`).
    const everyReasonFails: NonNullable<OperationErrorsOptions['unreadVerdicts']> = {
      codeNotALiteral: 'failsTheBuild',
      textNotRead: 'failsTheBuild',
      detailKeysNotLiterals: 'failsTheBuild',
      dynamicSql: 'failsTheBuild'
    }
    const unread = await failure({
      sqlstates: ['P0001'],
      refusalVerdicts: VERDICTS,
      unreadVerdicts: everyReasonFails
    })
    assert.match(unread, new RegExp(`${field!.name}: ${DOOR}\\.answer: dynamic SQL`))
    assert.match(unread, /operationErrorsFixtureComputedCode: .*computed_code: an error whose code/)
    const onlyTheCodeFails = await failure({
      sqlstates: ['P0001'],
      refusalVerdicts: VERDICTS,
      unreadVerdicts: { ...everyReasonFails, dynamicSql: 'staysUnread' }
    })
    assert.match(onlyTheCodeFails, /operationErrorsFixtureComputedCode/)
    assert.ok(!onlyTheCodeFails.includes('dynamic SQL'), onlyTheCodeFails)
    const nothingFails = await failure({
      sqlstates: ['P0001'],
      refusalVerdicts: VERDICTS,
      unreadVerdicts: STAYS_UNREAD
    })
    assert.equal(nothingFails, 'the build went through')
    // The verdicts are required. A caller that is not type-checked and leaves
    // them out, or leaves one reason out, is told what is missing before any
    // schema is built.
    const withoutOption = await failure({
      sqlstates: ['P0001'],
      refusalVerdicts: VERDICTS
    } as never)
    assert.match(
      withoutOption,
      /unreadVerdicts.*missing: codeNotALiteral, textNotRead, detailKeysNotLiterals, dynamicSql/
    )
    const { codeNotALiteral: _judged, ...withoutOneReason } = everyReasonFails
    const forgotten = await failure({
      sqlstates: ['P0001'],
      refusalVerdicts: VERDICTS,
      unreadVerdicts: { ...withoutOneReason, dynamicSql: 'staysUnread' } as never
    })
    assert.match(forgotten, /unreadVerdicts.*missing: codeNotALiteral\b/)

    // A raised code no verdict decides fails the build, naming it with every
    // mutation that raises it; one that is decided is not named.
    const undecided = await failure({
      sqlstates: ['P0001'],
      unreadVerdicts: STAYS_UNREAD,
      refusalVerdicts: { [REFUSED]: 'answeredAsAValueOfTheResult' }
    })
    assert.ok(undecided.includes(`${UNPUBLISHED} (${FIXTURE_FIELD})`), undecided)
    assert.ok(!undecided.includes(`${REFUSED} (`), undecided)
    const undecidedEverywhere = await failure({
      sqlstates: ['P0001'],
      unreadVerdicts: STAYS_UNREAD,
      refusalVerdicts: {}
    })
    for (const mutation of [
      'refuse',
      FIXTURE_FIELD,
      TAGGED_IN_FIELD,
      'operationErrorsFixtureUndeclared'
    ]) {
      assert.ok(
        undecidedEverywhere.includes(mutation),
        `${mutation} raises it, so it is named: ${undecidedEverywhere}`
      )
    }
    assert.ok(!undecidedEverywhere.includes(TAGGED_OUT_FIELD), undecidedEverywhere)

    // The verdicts are copied once, at construction, and read as codes of the
    // copy: what the record inherits is no verdict, and a record changed after
    // the plugin was made changes nothing.
    const inherited = await failure({
      sqlstates: ['P0001'],
      unreadVerdicts: STAYS_UNREAD,
      refusalVerdicts: Object.create(VERDICTS) as typeof VERDICTS
    })
    assert.ok(inherited.includes(`${REFUSED} (`), `an inherited entry is no verdict: ${inherited}`)
    const live: Record<string, 'answeredAsAValueOfTheResult' | 'failsTheRequest'> = { ...VERDICTS }
    const copied = OperationErrorsPlugin({
      sqlstates: ['P0001'],
      unreadVerdicts: STAYS_UNREAD,
      refusalVerdicts: live
    })
    delete live[UNPUBLISHED]
    const afterwards = await makeSchema({
      extends: [PostGraphileAmberPreset],
      plugins: [copied],
      pgServices: [makePgService({ pool: pool!, schemas: [MODULE, DOOR] })],
      schema: { defaultBehavior: '+operationErrors' }
    }).then(
      () => 'the build went through',
      (error: unknown) => String(error)
    )
    assert.equal(afterwards, 'the build went through', 'the plugin keeps the verdicts it was given')

    // A verdict about a code no mutation raises fails the build, naming it. A
    // code is exact: a pattern is the name of no code.
    const nobodyRaises = await failure({
      sqlstates: ['P0001'],
      unreadVerdicts: STAYS_UNREAD,
      refusalVerdicts: { ...VERDICTS, 'OPERATION_ERRORS_FIXTURE.GONE.REFUSED': 'failsTheRequest' }
    })
    assert.ok(nobodyRaises.includes('OPERATION_ERRORS_FIXTURE.GONE.REFUSED'), nobodyRaises)
    assert.ok(!nobodyRaises.includes(REFUSED), nobodyRaises)
    const aPattern = await failure({
      sqlstates: ['P0001'],
      unreadVerdicts: STAYS_UNREAD,
      refusalVerdicts: {
        ...VERDICTS,
        'OPERATION_ERRORS_FIXTURE.REFUSE.*': 'answeredAsAValueOfTheResult'
      }
    })
    assert.ok(aPattern.includes('OPERATION_ERRORS_FIXTURE.REFUSE.*'), aPattern)

    // The report lists what each mutation answers and what fails the request,
    // and a build that fails reports first.
    let report: readonly MutationErrorsReport[] = []
    await makeSchema(
      operationErrorsReportingPreset(
        {
          extends: [PostGraphileAmberPreset],
          plugins: [
            OperationErrorsPlugin({
              sqlstates: ['P0001'],
              unreadVerdicts: STAYS_UNREAD,
              refusalVerdicts: VERDICTS
            })
          ],
          pgServices: [makePgService({ pool: pool!, schemas: [MODULE, DOOR] })],
          schema: { defaultBehavior: '+operationErrors' }
        },
        (received) => (report = received)
      )
    )
    const reported = (mutation: string) => {
      const entry = report.find((each) => each.mutation === mutation)
      assert.equal(entry?.kind, 'function', `${mutation} is a function mutation`)
      return entry as FunctionMutationReport
    }
    assert.deepEqual(reported(FIXTURE_FIELD)?.published, [REFUSED])
    assert.deepEqual(reported(FIXTURE_FIELD)?.unpublished, [UNPUBLISHED])
    assert.deepEqual(reported('operationErrorsFixtureUndeclared')?.published, [REFUSED])
    assert.deepEqual(reported('operationErrorsFixtureQuiet')?.published, [])
    assert.deepEqual(
      reported(FIXTURE_FIELD)?.unread,
      [{ routine: `${DOOR}.answer`, reason: 'dynamicSql' }],
      'what could not be read is named by a code'
    )
    assert.deepEqual(
      memberNames(
        schema.getMutationType()?.getFields()['operationErrorsFixtureSharedRefusal']?.type
      ),
      ['OperationErrorsFixtureSharedRefusalPayload', 'OperationErrorsFixtureSharedCodeError'],
      'a code raised as a business refusal is answered as a value'
    )
    assert.deepEqual(
      memberNames(
        schema.getMutationType()?.getFields()['operationErrorsFixtureSharedDefect']?.type
      ),
      ['OperationErrorsFixtureSharedDefectPayload'],
      'the same code raised as a defect by another function is not'
    )
    let reportOfAFailedBuild: readonly MutationErrorsReport[] = []
    await makeSchema(
      operationErrorsReportingPreset(
        {
          extends: [PostGraphileAmberPreset],
          plugins: [
            OperationErrorsPlugin({
              sqlstates: ['P0001'],
              unreadVerdicts: STAYS_UNREAD,
              refusalVerdicts: {}
            })
          ],
          pgServices: [makePgService({ pool: pool!, schemas: [MODULE, DOOR] })],
          schema: { defaultBehavior: '+operationErrors' }
        },
        (received) => (reportOfAFailedBuild = received)
      )
    ).catch(() => undefined)
    assert.ok(reportOfAFailedBuild.length > 0, 'the report is made before the build fails')

    // A table mutation answers no value. What its write may raise is in the
    // report as unpublished, and the verdicts judge it: a code only table
    // mutations raise needs a verdict that fails the request, and one that
    // is answered as a value fails the build; a code a function mutation raises
    // too keeps its verdict, and the table mutation fails the request.
    const GUARDED = 'OPERATION_ERRORS_FIXTURE.GUARDED.REFUSED'
    const SHARED = 'OPERATION_ERRORS_FIXTURE.GUARDED.SHARED'
    const reportOf = async (
      options: OperationErrorsOptions
    ): Promise<readonly MutationErrorsReport[]> => {
      let received: readonly MutationErrorsReport[] = []
      await makeSchema(
        operationErrorsReportingPreset(
          {
            extends: [PostGraphileAmberPreset],
            plugins: [OperationErrorsPlugin(options)],
            pgServices: [makePgService({ pool: pool!, schemas: [MODULE, DOOR] })],
            schema: { defaultBehavior: '+operationErrors' }
          },
          (report) => (received = report)
        )
      ).catch(() => undefined)
      return received
    }
    const tableMutations = (report: readonly MutationErrorsReport[]) =>
      report.filter(
        (entry): entry is TableMutationReport =>
          entry.kind === 'tableWrite' && entry.table === `${MODULE}.guarded`
      )
    const guardedReport = tableMutations(
      await reportOf({
        sqlstates: ['P0001'],
        unreadVerdicts: STAYS_UNREAD,
        refusalVerdicts: VERDICTS
      })
    )
    assert.deepEqual(
      [...new Set(guardedReport.map((entry) => entry.event))].sort(),
      ['delete', 'insert', 'update'],
      'the table mutations are in the report, by the write they make'
    )
    for (const entry of guardedReport) {
      assert.deepEqual(
        [...entry.raised].sort(),
        entry.event === 'delete' ? [] : [GUARDED, SHARED].sort(),
        `${entry.mutation} lists what its write may raise`
      )
    }
    const noVerdicts = tableMutations(
      await reportOf({ sqlstates: ['P0001'], unreadVerdicts: STAYS_UNREAD })
    )
    assert.ok(
      noVerdicts.length > 0,
      'a schema without verdicts reports them too, and nothing fails'
    )
    const tableUndecided = await failure({
      sqlstates: ['P0001'],
      unreadVerdicts: STAYS_UNREAD,
      refusalVerdicts: Object.fromEntries(
        Object.entries(VERDICTS).filter(([code]) => code !== GUARDED)
      )
    })
    assert.ok(tableUndecided.includes(GUARDED), tableUndecided)
    assert.ok(tableUndecided.includes('createGuarded'), tableUndecided)
    const promisesNothing = await failure({
      sqlstates: ['P0001'],
      unreadVerdicts: STAYS_UNREAD,
      refusalVerdicts: { ...VERDICTS, [GUARDED]: 'answeredAsAValueOfTheResult' }
    })
    assert.ok(promisesNothing.includes(GUARDED), promisesNothing)
    assert.ok(promisesNothing.includes('createGuarded'), promisesNothing)
    assert.ok(!promisesNothing.includes(SHARED), promisesNothing)
    assert.equal(
      memberNames(mutationFields['createGuarded']?.type),
      'CreateGuardedPayload',
      'a table mutation keeps its payload'
    )

    // The file stands under node_modules so the modules it imports resolve.
    // What is needed only while the schema is built stays out of the frozen
    // schema: the export of a schema whose tables have refusing triggers and
    // whose functions raise refusals loads, and the loaded schema answers a
    // mutation as the built one does.
    const exportDirectory = mkdtempSync(
      join(process.cwd(), 'node_modules', '.operation-errors-export-')
    )
    try {
      const exportFile = join(exportDirectory, 'schema.mjs')
      await exportSchema(schema, exportFile, { mode: 'graphql-js', disableOptimize: true })
      const { schema: frozen } = (await import(pathToFileURL(exportFile).href)) as {
        schema: typeof schema
      }
      const frozenFields = frozen.getMutationType()?.getFields() ?? {}
      assert.deepEqual(
        memberNames(frozenFields[FIXTURE_FIELD]?.type),
        memberNames(mutationFields[FIXTURE_FIELD]?.type),
        'the frozen schema holds the same result'
      )
      assert.ok(frozenFields['createGuarded'], 'the table mutation is in the frozen schema')
    } finally {
      rmSync(exportDirectory, { recursive: true, force: true })
    }

    // Without the preset's default the plugin is off: only the function whose
    // tag opts it in answers a union, and it publishes every refusal it may
    // raise, answered as a value.
    const tagged = await build({ sqlstates: ['P0001'], unreadVerdicts: STAYS_UNREAD }, 'tag')
    const taggedFields = tagged.schema.getMutationType()?.getFields() ?? {}
    assert.equal(
      memberNames(taggedFields[FIXTURE_FIELD]?.type),
      'OperationErrorsFixtureAnswerPayload',
      'a function that does not opt in keeps its plain payload'
    )
    assert.equal(
      memberNames(taggedFields[TAGGED_OUT_FIELD]?.type),
      'OperationErrorsFixtureTaggedOutPayload'
    )
    assert.deepEqual(memberNames(taggedFields[TAGGED_IN_FIELD]?.type), [
      'OperationErrorsFixtureTaggedInPayload',
      REFUSED_TYPE
    ])
    const taggedAnswer = (await grafastGraphql({
      schema: tagged.schema,
      source: `mutation {
        answer: ${TAGGED_IN_FIELD}(input: { pId: "${ID}" }) {
          __typename
          ... on OperationError { errorCode }
        }
      }`,
      resolvedPreset: tagged.resolvedPreset,
      requestContext: {}
    })) as { data?: { answer: Record<string, unknown> } | null; errors?: unknown }
    assert.equal(taggedAnswer.errors, undefined)
    assert.deepEqual(
      { ...taggedAnswer.data?.answer },
      {
        __typename: REFUSED_TYPE,
        errorCode: 'OPERATION_ERRORS_FIXTURE.REFUSE.REFUSED'
      }
    )
    const offFailure = await build(
      { sqlstates: ['P0001'], unreadVerdicts: STAYS_UNREAD, refusalVerdicts: VERDICTS },
      'tag'
    ).then(
      () => 'the build went through',
      (error: unknown) => String(error)
    )
    assert.ok(
      offFailure.includes(UNPUBLISHED),
      `a verdict about a refusal only a function that did not opt in raises fails the build: ${offFailure}`
    )

    const written = await pool.query<{ how: string }>(
      `SELECT how FROM ${MODULE}.written ORDER BY how`
    )
    assert.deepEqual(
      written.rows.map((row) => row.how),
      ['caught', 'done'],
      'what a refused call wrote is rolled back'
    )
  } finally {
    await pool?.end()
    await backendsGone(admin, DATABASE)
    await admin.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`).catch(() => undefined)
    await admin.end()
  }
})
