import 'graphile-config'
import type {} from 'graphile-build-pg'
import type {} from 'postgraphile/adaptors/pg'
import 'postgraphile'
import { EXPORTABLE, gatherConfig } from 'graphile-build'
import type { PgCodec, PgResource } from '@dataplan/pg'
import { DEFAULT_ACCEPT_FLAGS, Step, TRAP_ERROR, type ExecutionDetails } from 'grafast'
import type { GraphQLObjectType, GraphQLOutputType } from 'graphql'
import {
  analyzeCatalog,
  TABLE_WRITES,
  type ErrorAnalysis,
  type OperationError,
  type OperationErrors,
  type TableWrite,
  type Unread,
  type UnreadReason
} from './analyze.ts'
import { loadCatalog } from './catalog.ts'

export type { TableWrite, Unread, UnreadReason }

// The words of the build's failure for each reason; a caller compares the code.
const UNREAD_TEXT: Readonly<Record<UnreadReason, string>> = {
  codeNotALiteral: 'an error whose code is not a literal of the convention',
  textNotRead: 'a text the parser does not read',
  detailKeysNotLiterals: 'a DETAIL whose keys are not literals',
  dynamicSql: 'dynamic SQL'
}

export type RefusalVerdict = 'answeredAsAValueOfTheResult' | 'failsTheRequest'

export type UnreadVerdict = 'failsTheBuild' | 'staysUnread'

export type OperationErrorsOptions = {
  // The SQLSTATEs whose errors a mutation answers as a value of its result
  // instead of failing the request. A trailing `*` stands for the rest of the
  // code, so `P0*` is a class.
  sqlstates: readonly string[]
  // One verdict per refusal -- an error code the functions of the mutations
  // may raise under a listed SQLSTATE -- for the whole schema: a code decided
  // `answeredAsAValueOfTheResult` is a member of the result of every mutation
  // whose function may raise it; a code decided `failsTheRequest` fails the
  // request as it did. The build fails, naming each, on a code a mutation may
  // raise that has no verdict and on a verdict about a code no mutation may
  // raise. A code is exact: `*` is no pattern. Left out, every refusal is
  // answered as a value.
  refusalVerdicts?: Readonly<Record<string, RefusalVerdict>>
  // One verdict for every reason the reading may stop (`UnreadReason`):
  // `failsTheBuild` fails the build on an unread stretch of that reason, naming
  // the mutation and the routine, because the result would be short of a member;
  // `staysUnread` leaves it in the report only. The record names every reason,
  // so a reason added later does not compile until it is judged. Required: a
  // caller that is not type-checked and leaves it out, or leaves a reason out,
  // fails when the plugin is made, naming what is missing.
  unreadVerdicts: Readonly<Record<UnreadReason, UnreadVerdict>>
}

// What the reading found for one resource, by the resource's name. It is read
// while the schema is built and is no part of the schema: it travels as build
// input, never in the resource's extensions, which a frozen schema exports.
type ResourceErrors = {
  // A function: its errors and what could not be followed.
  function?: OperationErrors
  // A table: what each write of it (a table mutation) may raise.
  writes?: Readonly<Partial<Record<TableWrite, OperationErrors>>>
}

declare global {
  namespace GraphileConfig {
    interface GatherHelpers {
      operationErrors: Record<string, never>
    }
  }
  namespace GraphileBuild {
    interface BuildInput {
      operationErrors?: ReadonlyMap<string, ResourceErrors>
    }
    interface SchemaOptions {
      // Receives, once per build, what every mutation publishes and what it
      // could (`operationErrorsReportingPreset`).
      operationErrorsReport?: (report: readonly MutationErrorsReport[]) => void
    }
    interface BehaviorStrings {
      operationErrors: true
    }
    interface Inflection {
      operationErrorInterface(this: Inflection): string
      operationErrorType(this: Inflection, code: string): string
      operationResultType(this: Inflection, fieldName: string): string
    }
  }
}

// A mutation of a function as the report shows it.
export type FunctionMutationReport = {
  kind: 'function'
  mutation: string
  // The database function behind it, `schema.name`.
  function: string
  // The codes that are members of its result.
  published: readonly string[]
  // The codes its function may raise under a listed SQLSTATE that it does not
  // publish: each fails the request.
  unpublished: readonly string[]
  // What the reading of its function could not follow, each with the routine
  // it stands in and the reason as a code (`UnreadReason`).
  unread: readonly Unread[]
}

// A mutation of a table as the report shows it: it answers no value, so what
// its write may raise fails the request.
export type TableMutationReport = {
  kind: 'tableWrite'
  mutation: string
  // The table it writes, `schema.name`.
  table: string
  // The write it makes.
  event: TableWrite
  // The codes its write may raise (its triggers and cascades, and what they
  // reach) under a listed SQLSTATE: each fails the request.
  raised: readonly string[]
  // What the reading of its write could not follow.
  unread: readonly Unread[]
}

// One mutation as the report shows it.
export type MutationErrorsReport = FunctionMutationReport | TableMutationReport

// The schema's preset with the report handed to `receive`.
export const operationErrorsReportingPreset = (
  preset: GraphileConfig.Preset,
  receive: (report: readonly MutationErrorsReport[]) => void
): GraphileConfig.Preset => ({
  extends: [preset],
  schema: { operationErrorsReport: receive }
})

const matches = EXPORTABLE(
  () =>
    function matches(patterns: readonly string[], sqlstate: unknown): boolean {
      if (typeof sqlstate !== 'string') return false
      return patterns.some((pattern) =>
        pattern.endsWith('*') ? sqlstate.startsWith(pattern.slice(0, -1)) : pattern === sqlstate
      )
    },
  [],
  'operationErrorSqlstateMatches'
)

// grafast makes every step created after a write wait on it and fail with it.
// The steps that read the answer made of a failed write are taken off that
// wait; the payload's steps keep it, so what they read is read after the write.
const detached = EXPORTABLE(
  () =>
    function detached<TStep extends Step>($step: TStep): TStep {
      ;($step as { implicitSideEffectStep?: Step | null }).implicitSideEffectStep = null
      return $step
    },
  [],
  'operationErrorDetached'
)

// What a failed step's value is flagged with: an error, and -- grafast's
// FLAG_STOPPED, 1 << 4, which it does not export -- that the step's execution
// threw as a whole, as a refused write's does. `trap()` accepts the first and
// not the second, and a step may accept only what its `__trappableFlags` name,
// so the answer widens those and takes its dependency with both.
const FAILED_OR_NULL = (TRAP_ERROR | DEFAULT_ACCEPT_FLAGS | (1 << 4)) as typeof TRAP_ERROR

// The payload's step settled into a value: the payload's name when the write
// went through, what `settle` makes of the error when it did not.
const OperationOutcomeStep = EXPORTABLE(
  (FAILED_OR_NULL, Step, detached) =>
    class OperationOutcomeStep extends Step {
      isSyncAndSafe = false
      private readonly settle: (settled: unknown) => unknown
      constructor($payload: Step, settle: (settled: unknown) => unknown) {
        super()
        this.settle = settle
        ;(this as unknown as { __trappableFlags: number }).__trappableFlags = FAILED_OR_NULL
        this.addDependency({ step: $payload, acceptFlags: FAILED_OR_NULL })
        detached(this)
        // The layers planned after the answer wait on the layer's latest side
        // effect and are dropped when it failed. The answer takes the failed
        // write's place there, as grafast's own `trap()` does, so a refusal's
        // type is entered and the payload is still read after the write.
        this.hasSideEffects = true
      }
      execute(details: ExecutionDetails): readonly unknown[] {
        const settled = details.values[0]!
        return details.indexMap((index) => this.settle(settled.at(index)))
      }
    },
  [FAILED_OR_NULL, Step, detached],
  'OperationOutcomeStep'
)

/**
 * A mutation answers a union: its payload, or one of the errors of the
 * convention its function may raise (README.md, "The convention"). Which errors
 * those are is read from the function bodies at build (`analyze.ts`), so the
 * list is what the code says and not what somebody remembered to write down.
 *
 * Every code is one object type, the same for every mutation that lists it: its
 * fields are the keys of the `DETAIL` it is raised with. An error the function
 * raises that its list does not name, or one of another SQLSTATE, fails the
 * request as it did.
 *
 * Only a function resource whose behavior matches `operationErrors` is
 * answered this way. The behavior is off unless opted in: per function by the
 * smart tag `@behavior +operationErrors`, or for every function by the
 * preset's `schema.defaultBehavior`, where `@behavior -operationErrors` opts
 * one out.
 */
export function OperationErrorsPlugin(options: OperationErrorsOptions): GraphileConfig.Plugin {
  const sqlstates = [...options.sqlstates]
  // Copied once, like the refusal verdicts. Every reason must be judged.
  const unreadVerdicts: ReadonlyMap<string, UnreadVerdict> = new Map(
    Object.entries(options.unreadVerdicts ?? {})
  )
  const unjudged = Object.keys(UNREAD_TEXT).filter((reason) => !unreadVerdicts.has(reason))
  if (unjudged.length > 0) {
    throw new Error(
      `OperationErrorsPlugin: \`unreadVerdicts\` must judge every reason the reading may stop at; missing: ${unjudged.join(', ')}.`
    )
  }
  // Copied once: a code is looked up in the copy, so what the record inherits
  // is no verdict and a record changed afterwards changes nothing.
  const verdicts: ReadonlyMap<string, RefusalVerdict> | undefined =
    options.refusalVerdicts === undefined
      ? undefined
      : new Map(Object.entries(options.refusalVerdicts))
  return {
    name: 'OperationErrorsPlugin',
    after: ['PgCustomTypeFieldPlugin'],
    inflection: {
      add: {
        operationErrorInterface() {
          return 'OperationError'
        },
        operationErrorType(_options, code) {
          return this.upperCamelCase(`${code.toLowerCase().replace(/\./g, '_')}_error`)
        },
        operationResultType(_options, fieldName) {
          return this.upperCamelCase(`${fieldName}_result`)
        }
      }
    },
    gather: gatherConfig({
      namespace: 'operationErrors',
      initialState: () => ({
        analyses: new Map<string, ErrorAnalysis>(),
        byResource: new Map<string, ResourceErrors>()
      }),
      hooks: {
        async pgIntrospection_introspection(info, event) {
          const pgService = info.resolvedPreset.pgServices?.find(
            (service) => service.name === event.serviceName
          )
          if (!pgService) return
          const catalog = await info.lib.dataplanPg.withPgClientFromPgService(
            pgService,
            pgService.pgSettingsForIntrospection ?? null,
            (client) =>
              client.withTransaction(async (transaction) => {
                await transaction.query({ text: `SET LOCAL search_path = ''` })
                return loadCatalog(
                  async (text) => (await transaction.query<Record<string, unknown>>({ text })).rows
                )
              })
          )
          info.state.analyses.set(event.serviceName, await analyzeCatalog(catalog))
        },
        pgTables_PgResourceOptions(info, event) {
          const { pgClass, resourceOptions, serviceName } = event
          const schema = pgClass.getNamespace()?.nspname
          const analysis = info.state.analyses.get(serviceName)
          if (schema === undefined || analysis === undefined) return
          const writes: Partial<Record<TableWrite, OperationErrors>> = {}
          for (const write of TABLE_WRITES) {
            const found = analysis.errorsOfWrite(`${schema}.${pgClass.relname}`, write)
            if (found === null) continue
            writes[write] = {
              errors: found.errors.filter((error) =>
                error.sqlstates.some((sqlstate) => matches(sqlstates, sqlstate))
              ),
              unread: found.unread
            }
          }
          info.state.byResource.set(resourceOptions.name, { writes })
        },
        pgProcedures_PgResourceOptions(info, event) {
          const { pgProc, resourceOptions, serviceName } = event
          if (!resourceOptions.isMutation) return
          const schema = pgProc.getNamespace()?.nspname
          const analysis = info.state.analyses.get(serviceName)
          if (schema === undefined || analysis === undefined) return
          const found = analysis.errorsOf(schema, pgProc.proname)
          if (found === null) return
          info.state.byResource.set(resourceOptions.name, {
            function: {
              errors: found.errors.filter((error) =>
                error.sqlstates.some((sqlstate) => matches(sqlstates, sqlstate))
              ),
              unread: found.unread
            }
          })
        }
      },
      async main(output, info) {
        output.operationErrors = info.state.byResource
      }
    }),
    schema: {
      behaviorRegistry: {
        add: {
          operationErrors: {
            description:
              'answer the mutation of this function with a union of its payload and the errors the function may raise',
            entities: ['pgResource']
          }
        }
      },
      // Explicit opt-in: a function is answered this way only where a smart
      // tag or the preset's `defaultBehavior` says `+operationErrors`.
      globalBehavior: '-operationErrors',
      hooks: {
        init(_, build) {
          const {
            inflection,
            graphql: { GraphQLBoolean, GraphQLInt, GraphQLNonNull, GraphQLString }
          } = build
          const interfaceName = inflection.operationErrorInterface()
          // A value is published the way a column of its type is.
          const published = (codec: PgCodec): GraphQLOutputType => {
            const type = build.getGraphQLTypeByPgCodec(codec, 'output')
            if (!type) throw new Error(`The schema publishes no type for ${codec.name}.`)
            return type as GraphQLOutputType
          }
          const json = (): GraphQLOutputType => published(build.dataplanPg.TYPES.jsonb)
          const fieldType = (kind: OperationError['detail'][string]): GraphQLOutputType =>
            kind === 'text'
              ? GraphQLString
              : kind === 'integer'
                ? GraphQLInt
                : kind === 'boolean'
                  ? GraphQLBoolean
                  : kind === 'uuid'
                    ? published(build.dataplanPg.TYPES.uuid)
                    : json()

          const read = (key: string) =>
            EXPORTABLE(
              (access, detached, key) =>
                function plan($error: Step) {
                  return detached(access($error, key))
                },
              [build.grafast.access, detached, key]
            )

          const mutations = mutationResources(build)
          if (mutations.length === 0) return _

          // What each mutation publishes of what its function may raise: the
          // codes decided `answeredAsAValueOfTheResult`, or every one without
          // verdicts.
          const publishedOf = new Map<string, readonly OperationError[]>()
          for (const { resource, fieldName } of mutations) {
            const raised = errorsOf(build, resource)?.function?.errors ?? []
            publishedOf.set(
              fieldName,
              verdicts === undefined
                ? raised
                : raised.filter(
                    (error) => verdicts.get(error.code) === 'answeredAsAValueOfTheResult'
                  )
            )
          }

          build.registerInterfaceType(
            interfaceName,
            {},
            () => ({
              description:
                'An answer of a mutation that did not do what it was asked: the rule that stopped it, by its code.',
              fields: {
                errorCode: {
                  description: 'The machine code of the rule, `MODULE.OPERATION.REASON`.',
                  type: new GraphQLNonNull(GraphQLString)
                }
              }
            }),
            'OperationErrorsPlugin error interface'
          )

          // The type's name by the code it is of: two codes may spell one name.
          const registered = new Map<string, string>()
          for (const { resource, fieldName } of mutations) {
            const errors = publishedOf.get(fieldName) ?? []
            for (const error of errors) {
              const errorTypeName = inflection.operationErrorType(error.code)
              const holder = registered.get(errorTypeName)
              if (holder === error.code) continue
              if (holder !== undefined) {
                throw new Error(
                  `The codes ${holder} and ${error.code} would both be the type ${errorTypeName}.`
                )
              }
              registered.set(errorTypeName, error.code)
              for (const key of Object.keys(error.detail)) {
                if (
                  !/^[A-Za-z][A-Za-z0-9_]*$/.test(key) ||
                  key === 'errorCode' ||
                  key === 'detail'
                ) {
                  throw new Error(
                    `The DETAIL of ${error.code} has the key '${key}', which cannot be a field of its error type.`
                  )
                }
              }
              build.registerObjectType(
                errorTypeName,
                {},
                () => ({
                  // A member of a planned union is planned too: the answer the
                  // result made of the raised error.
                  assertStep: build.grafast.LambdaStep,
                  description: `The mutation was refused: \`${error.code}\`.`,
                  interfaces: () => [build.getTypeByName(interfaceName) as never],
                  fields: () => ({
                    errorCode: { type: new GraphQLNonNull(GraphQLString), plan: read('errorCode') },
                    ...Object.fromEntries(
                      Object.entries(error.detail).map(([key, kind]) => [
                        key,
                        { type: fieldType(kind), plan: read(key) }
                      ])
                    ),
                    ...(error.detailOpen
                      ? {
                          detail: {
                            description: 'Everything the refusal carries, as it was raised.',
                            type: json(),
                            plan: read('detail')
                          }
                        }
                      : null)
                  })
                }),
                `OperationErrorsPlugin error type for ${error.code}`
              )
            }

            const payloadTypeName = inflection.customMutationPayload({ resource })
            const typeNames: Record<string, string> = Object.fromEntries(
              errors.map((error) => [error.code, inflection.operationErrorType(error.code)])
            )
            build.registerUnionType(
              inflection.operationResultType(fieldName),
              {},
              () => ({
                description: `The answer of our \`${fieldName}\` mutation: what it did, or the rule that refused it.`,
                types: () =>
                  [payloadTypeName, ...Object.values(typeNames)].map(
                    (name) => build.getTypeByName(name) as GraphQLObjectType
                  ),
                extensions: {
                  grafast: {
                    planType: EXPORTABLE(
                      (
                        OperationOutcomeStep,
                        access,
                        detached,
                        matches,
                        payloadTypeName,
                        sqlstates,
                        typeNames
                      ) =>
                        function planType(_$specifier: Step, info: { $original: Step | null }) {
                          const $payload = info.$original
                          if ($payload === null) {
                            throw new Error(
                              'A mutation result is planned from the one step of its field.'
                            )
                          }
                          const $outcome = new OperationOutcomeStep(
                            $payload,
                            (settled: unknown) => {
                              if (!(settled instanceof Error))
                                return { __typename: payloadTypeName }
                              const raised = settled as Error & { code?: unknown; detail?: unknown }
                              const typeName = matches(sqlstates, raised.code)
                                ? typeNames[raised.message]
                                : undefined
                              if (typeName === undefined) throw settled
                              let detail: unknown = null
                              if (typeof raised.detail === 'string') {
                                try {
                                  detail = JSON.parse(raised.detail)
                                } catch {
                                  detail = raised.detail
                                }
                              }
                              return {
                                ...(detail !== null && typeof detail === 'object' ? detail : null),
                                __typename: typeName,
                                errorCode: raised.message,
                                detail
                              }
                            }
                          )
                          return {
                            $__typename: detached(access($outcome, '__typename')),
                            planForType(type: GraphQLObjectType) {
                              return type.name === payloadTypeName ? $payload : $outcome
                            }
                          }
                        },
                      [
                        OperationOutcomeStep,
                        build.grafast.access,
                        detached,
                        matches,
                        payloadTypeName,
                        sqlstates,
                        typeNames
                      ]
                    )
                  }
                }
              }),
              `OperationErrorsPlugin result of ${fieldName}`
            )
          }
          return _
        },
        GraphQLObjectType_fields_field(field, build, context) {
          if (!context.scope.isRootMutation) return field
          const scope = context.scope
          const event: TableWrite | undefined = scope.isPgCreateMutation
            ? 'insert'
            : scope.isPgUpdateMutation
              ? 'update'
              : scope.isPgDeleteMutation
                ? 'delete'
                : undefined
          if (event !== undefined && scope.pgFieldResource !== undefined) {
            // A table mutation answers no value: it is only judged and reported.
            const written = TABLE_MUTATIONS.get(build) ?? []
            written.push({ resource: scope.pgFieldResource, fieldName: scope.fieldName, event })
            TABLE_MUTATIONS.set(build, written)
            return field
          }
          const resultTypeName = build.inflection.operationResultType(context.scope.fieldName)
          const isResult = mutationResources(build).some(
            (mutation) => mutation.fieldName === context.scope.fieldName
          )
          if (!isResult) return field
          return { ...field, type: build.getOutputTypeByName(resultTypeName) }
        },
        // Every mutation field is known: the report, then the verdicts.
        finalize(schema, build) {
          judgeAndReport(build, verdicts, unreadVerdicts)
          return schema
        }
      }
    }
  }
}

type TableMutation = {
  resource: PgResource<any, any, any, any, any>
  fieldName: string
  event: TableWrite
}

const TABLE_MUTATIONS = new WeakMap<object, TableMutation[]>()

// What every mutation of the schema -- of a function, then of a table -- may
// raise and publishes, handed to the report; then the build is held to the
// verdicts and to the verdicts on what was left unread.
function judgeAndReport(
  build: GraphileBuild.Build,
  verdicts: ReadonlyMap<string, RefusalVerdict> | undefined,
  unreadVerdicts: ReadonlyMap<string, UnreadVerdict>
): void {
  const functions = mutationResources(build)
  const tables = TABLE_MUTATIONS.get(build) ?? []
  if (functions.length === 0 && tables.length === 0) return
  const entries: MutationErrorsReport[] = []
  for (const { resource, fieldName } of functions) {
    const raised = (errorsOf(build, resource)?.function?.errors ?? []).map((error) => error.code)
    const published = raised.filter(
      (code) => verdicts === undefined || verdicts.get(code) === 'answeredAsAValueOfTheResult'
    )
    const pg = resource.extensions?.pg
    entries.push({
      kind: 'function',
      mutation: fieldName,
      function: `${pg?.schemaName ?? ''}.${pg?.name ?? ''}`,
      published,
      unpublished: raised.filter((code) => !published.includes(code)),
      unread: errorsOf(build, resource)?.function?.unread ?? []
    })
  }
  for (const { resource, fieldName, event } of tables) {
    const write = errorsOf(build, resource)?.writes?.[event]
    const pg = resource.extensions?.pg
    const raised = (write?.errors ?? []).map((error) => error.code)
    entries.push({
      kind: 'tableWrite',
      mutation: fieldName,
      table: `${pg?.schemaName ?? ''}.${pg?.name ?? ''}`,
      event,
      raised,
      unread: write?.unread ?? []
    })
  }
  build.options.operationErrorsReport?.(entries)
  if (verdicts !== undefined) {
    const raisedBy = new Map<string, { functions: string[]; tables: string[] }>()
    for (const entry of entries) {
      const codes =
        entry.kind === 'function' ? [...entry.published, ...entry.unpublished] : entry.raised
      for (const code of codes) {
        const holder = raisedBy.get(code) ?? { functions: [], tables: [] }
        holder[entry.kind === 'function' ? 'functions' : 'tables'].push(entry.mutation)
        raisedBy.set(code, holder)
      }
    }
    const named = (code: string) => {
      const { functions: byFunctions, tables: byTables } = raisedBy.get(code)!
      return `${code} (${[...byFunctions, ...byTables].join(', ')})`
    }
    const undecided = [...raisedBy.keys()].filter((code) => !verdicts.has(code))
    const ofNobody = [...verdicts.keys()].filter((code) => !raisedBy.has(code))
    // A table mutation answers no value, so a code only table mutations raise
    // cannot be answered as one.
    const promisesNothing = [...raisedBy]
      .filter(
        ([code, holder]) =>
          verdicts.get(code) === 'answeredAsAValueOfTheResult' && holder.functions.length === 0
      )
      .map(([code]) => code)
    const problems = [
      undecided.length > 0
        ? `no verdict decides the refusals ${undecided.map(named).join('; ')}`
        : '',
      ofNobody.length > 0
        ? `a verdict is about refusals no mutation raises: ${ofNobody.join(', ')}`
        : '',
      promisesNothing.length > 0
        ? `the refusals ${promisesNothing.map(named).join('; ')} are decided to be answered as a value, but only table mutations raise them and a table mutation answers no value`
        : ''
    ].filter((problem) => problem !== '')
    if (problems.length > 0) {
      throw new Error(`The refusals of the schema: ${problems.join('; ')}.`)
    }
  }
  const unread = entries.flatMap(({ mutation, unread: reasons }) =>
    reasons
      .filter(({ reason }) => unreadVerdicts.get(reason) === 'failsTheBuild')
      .map(({ routine, reason }) => `  ${mutation}: ${routine}: ${UNREAD_TEXT[reason]}`)
  )
  if (unread.length > 0) {
    throw new Error(
      `The errors of ${unread.length} mutation path(s) could not be read, so their results would be short of members:\n${unread.join('\n')}`
    )
  }
}

// What the reading found for a resource (build input, not extensions).
function errorsOf(
  build: GraphileBuild.Build,
  resource: PgResource<any, any, any, any, any>
): ResourceErrors | undefined {
  return build.input.operationErrors?.get(resource.name)
}

type MutationResource = { resource: PgResource<any, any, any, any, any>; fieldName: string }

const MUTATIONS = new WeakMap<object, MutationResource[]>()

// The function resources the custom-mutation plugin gives a field and a
// payload (the same test it makes) that opted in to `operationErrors`.
function mutationResources(build: GraphileBuild.Build): MutationResource[] {
  let found = MUTATIONS.get(build)
  if (found === undefined) {
    found = Object.values(build.input.pgRegistry.pgResources)
      .filter(
        (resource) =>
          resource.parameters !== undefined &&
          build.behavior.pgResourceMatches(resource, 'mutationField') === true &&
          build.behavior.pgResourceMatches(resource, 'operationErrors') === true
      )
      .map((resource) => ({
        resource,
        fieldName: build.inflection.customMutationField({ resource: resource as never })
      }))
    MUTATIONS.set(build, found)
  }
  return found
}
