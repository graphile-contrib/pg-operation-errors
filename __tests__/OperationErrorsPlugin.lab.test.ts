// A real schema build on a real database: the plugin reads the catalog at
// introspection and answers each function-backed mutation's result as a union
// of its payload and the published refusals its function may raise. The lab
// creates and drops its own database, so it needs a superuser connection
// (`PGHOST`, `PGPORT`, `PGUSER`) and is run by `yarn test:lab` in the CI
// `lab` job, never by `yarn test`: a job without a server would otherwise
// report a skipped test, which is not a green result.
//
// The fixture is one door whose function refuses in every way the plugin tells
// apart: a business refusal raised by a function it calls (published by a
// pattern, answered as a value), a defect under another SQLSTATE (not lifted),
// a refusal a handler keeps (not published), one the surface does not publish
// and one raised from dynamic SQL (not readable, so not published). The schema
// is checked for exactly the published member and its typed fields; the door is
// then run each way, the write it makes before refusing is checked gone, and a
// read through the payload is checked to follow the write.
//
// The plugin answers only the functions that opt in to its behavior
// `operationErrors`: the main build opts every function in through the preset's
// `schema.defaultBehavior`, where one function opts out by its smart tag; a
// build without that default answers only the function whose tag opts it in.
import 'graphile-config'
import assert from 'node:assert/strict'
import process from 'node:process'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { grafastGraphql } from 'grafast'
import { isObjectType, isUnionType } from 'graphql'
import pg from 'pg'
import { makeSchema } from 'postgraphile'
import { makePgService } from 'postgraphile/adaptors/pg'
import { PostGraphileAmberPreset } from 'postgraphile/presets/amber'
import {
  OperationErrorsPlugin,
  operationErrorsReportingPreset,
  type MutationErrorsReport,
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

    -- Reaches the same refusal and declares nothing: what a mutation
    -- publishes is its own.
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
    -- Raises nothing: what it declares is unraised.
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
const PUBLISHED = { [FIXTURE_FIELD]: ['OPERATION_ERRORS_FIXTURE.REFUSE.*'] }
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

    // The plugin's options under test: the fixture publishes its refusal by a
    // pattern and leaves the other readable refusal of the door out. Every
    // function opts in through the preset unless `optIn` is 'tag'.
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

    const { schema, resolvedPreset } = await build({ sqlstates: ['P0001'], codes: PUBLISHED })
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
      ['OperationErrorsFixtureUndeclaredPayload'],
      'a mutation that reaches the refusal without declaring it does not publish it'
    )

    assert.deepEqual(
      memberNames(mutationFields[TAGGED_IN_FIELD]?.type),
      ['OperationErrorsFixtureTaggedInPayload'],
      'a function opted in by its tag and by the preset declares nothing, so publishes nothing'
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

    // The fixture door reaches dynamic SQL, so a build told to fail on what it
    // cannot read fails and names the door.
    const unread = await failure({
      sqlstates: ['P0001'],
      codes: PUBLISHED,
      failOnUnread: true
    })
    assert.match(unread, new RegExp(`${field!.name}: ${DOOR}\\.answer: dynamic SQL`))

    const gone = await failure({
      sqlstates: ['P0001'],
      codes: {
        [FIXTURE_FIELD]: [...PUBLISHED[FIXTURE_FIELD]!, 'OPERATION_ERRORS_FIXTURE.GONE.*'],
        operationErrorsFixtureGone: ['*']
      }
    })
    assert.ok(gone.includes(`${FIXTURE_FIELD}: OPERATION_ERRORS_FIXTURE.GONE.*`), gone)
    assert.ok(gone.includes('operationErrorsFixtureGone'), gone)
    assert.ok(!gone.includes('REFUSE.*'), gone)

    // With `failOnUnraisedErrors: false` a declared code no function raises is
    // still published -- with the fields of another raise of it, or
    // `errorCode` alone -- and reported; a pattern with `*` publishes nothing.
    // The door raises UNLISTED from dynamic SQL the reading cannot follow, so
    // declaring it answers that refusal as a value.
    const UNLISTED = 'OPERATION_ERRORS_FIXTURE.ANSWER.UNLISTED'
    const UNLISTED_TYPE = 'OperationErrorsFixtureAnswerUnlistedError'
    const unraisedCodes = {
      [FIXTURE_FIELD]: [...PUBLISHED[FIXTURE_FIELD]!, UNLISTED, 'OPERATION_ERRORS_FIXTURE.GONE.*'],
      operationErrorsFixtureQuiet: ['OPERATION_ERRORS_FIXTURE.REFUSE.REFUSED']
    }
    let report: readonly MutationErrorsReport[] = []
    const lenient = await makeSchema(
      operationErrorsReportingPreset(
        {
          extends: [PostGraphileAmberPreset],
          plugins: [
            OperationErrorsPlugin({
              sqlstates: ['P0001'],
              codes: unraisedCodes,
              failOnUnraisedErrors: false
            })
          ],
          pgServices: [makePgService({ pool: pool!, schemas: [MODULE, DOOR] })],
          schema: { defaultBehavior: '+operationErrors' }
        },
        (received) => (report = received)
      )
    )
    const lenientFields = lenient.schema.getMutationType()?.getFields() ?? {}
    assert.deepEqual(memberNames(lenientFields[FIXTURE_FIELD]?.type), [
      payload,
      REFUSED_TYPE,
      UNLISTED_TYPE
    ])
    assert.deepEqual(memberNames(lenientFields['operationErrorsFixtureQuiet']?.type), [
      'OperationErrorsFixtureQuietPayload',
      REFUSED_TYPE
    ])
    const unlistedType = lenient.schema.getType(UNLISTED_TYPE)
    assert.ok(isObjectType(unlistedType))
    assert.deepEqual(Object.keys(unlistedType.getFields()), ['errorCode'])
    const lenientRefused = lenient.schema.getType(REFUSED_TYPE)
    assert.ok(isObjectType(lenientRefused))
    assert.deepEqual(
      Object.keys(lenientRefused.getFields()).sort(),
      ['allowed', 'at', 'attempts', 'errorCode', 'id', 'note'],
      'an unraised code is the same type as the raise of it elsewhere'
    )
    const reported = (mutation: string) => report.find((entry) => entry.mutation === mutation)
    assert.deepEqual(reported(FIXTURE_FIELD)?.unraised, [
      UNLISTED,
      'OPERATION_ERRORS_FIXTURE.GONE.*'
    ])
    assert.deepEqual(reported(FIXTURE_FIELD)?.published, [
      'OPERATION_ERRORS_FIXTURE.REFUSE.REFUSED',
      UNLISTED
    ])
    assert.deepEqual(reported('operationErrorsFixtureQuiet')?.unraised, [
      'OPERATION_ERRORS_FIXTURE.REFUSE.REFUSED'
    ])
    const lenientAnswer = (await grafastGraphql({
      schema: lenient.schema,
      source: `mutation {
        answer: ${FIXTURE_FIELD}(input: { pHow: "unlisted", pId: "${ID}" }) {
          __typename
          ... on OperationError { errorCode }
        }
      }`,
      resolvedPreset: lenient.resolvedPreset,
      requestContext: {}
    })) as { data?: { answer: Record<string, unknown> } | null; errors?: unknown }
    assert.equal(lenientAnswer.errors, undefined)
    assert.deepEqual(
      { ...lenientAnswer.data?.answer },
      {
        __typename: UNLISTED_TYPE,
        errorCode: UNLISTED
      }
    )
    const lenientGone = await failure({
      sqlstates: ['P0001'],
      codes: { operationErrorsFixtureGone: ['*'] },
      failOnUnraisedErrors: false
    })
    assert.ok(
      lenientGone.includes('operationErrorsFixtureGone'),
      `a key that names no mutation fails the build either way: ${lenientGone}`
    )

    // Without the preset's default the plugin is off: only the function whose
    // tag opts it in answers a union, and it publishes every refusal it may
    // raise, answered as a value.
    const tagged = await build({ sqlstates: ['P0001'] }, 'tag')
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
    const offFailure = await build({ sqlstates: ['P0001'], codes: PUBLISHED }, 'tag').then(
      () => 'the build went through',
      (error: unknown) => String(error)
    )
    assert.ok(
      offFailure.includes(FIXTURE_FIELD),
      `declaring codes of a function that did not opt in fails the build: ${offFailure}`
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
