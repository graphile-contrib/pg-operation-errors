import 'graphile-config'
import type {} from 'graphile-build-pg'
import type {} from 'postgraphile/adaptors/pg'
import 'postgraphile'
import { EXPORTABLE } from 'graphile-build'
import type { PgCodec, PgResource } from '@dataplan/pg'
import { DEFAULT_ACCEPT_FLAGS, Step, TRAP_ERROR, type ExecutionDetails } from 'grafast'
import type { GraphQLObjectType, GraphQLOutputType } from 'graphql'
import { analyzeCatalog, type ErrorAnalysis, type OperationError } from './analyze.ts'
import { loadCatalog } from './catalog.ts'

export type OperationErrorsOptions = {
  // The SQLSTATEs whose errors a mutation answers as a value of its result
  // instead of failing the request. A trailing `*` stands for the rest of the
  // code, so `P0*` is a class.
  sqlstates: readonly string[]
  // The codes each mutation publishes, by the mutation's field name: of the
  // errors its function may raise under a listed SQLSTATE, only one whose code
  // a pattern here matches is a member of its result; any other fails the
  // request as it did. In a pattern `*` stands for any run of characters
  // (`USER.CHANGE_USERNAME.*`). A key that names no mutation fails the build.
  // A pattern that matches no error of its mutation is unraised: see
  // `failOnUnraisedErrors`. Left out, every mutation publishes every such
  // error.
  codes?: Readonly<Record<string, readonly string[]>>
  // Fail the build when a pattern of `codes` matches no error its mutation's
  // function may raise: what it named is gone. On unless set to `false`; then
  // a pattern without `*` still publishes its code -- a member whose fields
  // are those of another raise of the code in the schema, or `errorCode` alone
  // -- and a pattern with `*` publishes nothing. Either way the report lists
  // the pattern under `unraised`.
  failOnUnraisedErrors?: boolean
  // Fail the build when the errors of a published mutation's function could
  // not all be read (dynamic SQL, a code that is not a literal): its result
  // would be short of a member. Off unless set.
  failOnUnread?: boolean
}

declare global {
  namespace DataplanPg {
    interface PgResourceExtensions {
      // The errors of the convention the function may raise, of the SQLSTATEs
      // the schema answers as values.
      operationErrors?: readonly OperationError[]
      // What the reading of the function's errors could not follow.
      operationErrorsUnread?: readonly string[]
    }
  }
  namespace GraphileBuild {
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

// One mutation as the report shows it.
export type MutationErrorsReport = {
  mutation: string
  // The database function behind it, `schema.name`.
  function: string
  // The codes that are members of its result.
  published: readonly string[]
  // The codes its function may raise under a listed SQLSTATE that it does not
  // publish: each fails the request. Declaring one publishes it.
  unpublished: readonly string[]
  // What the reading of its function could not follow.
  unread: readonly string[]
  // The patterns of `codes` for it that match no error its function may
  // raise (published only under `failOnUnraisedErrors: false`).
  unraised: readonly string[]
}

// The schema's preset with the report handed to `receive`.
export const operationErrorsReportingPreset = (
  preset: GraphileConfig.Preset,
  receive: (report: readonly MutationErrorsReport[]) => void
): GraphileConfig.Preset => ({
  extends: [preset],
  schema: { operationErrorsReport: receive }
})

type GatherState = { operationErrors?: Map<string, ErrorAnalysis> }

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
  const matcher = (pattern: string): RegExp =>
    new RegExp(
      `^${pattern
        .split('*')
        .map((part) => part.replace(/[.$]/g, '\\$&'))
        .join('.*')}$`
    )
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
    gather: {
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
          const state = info.state as GatherState
          const analyses = state.operationErrors ?? (state.operationErrors = new Map())
          analyses.set(event.serviceName, await analyzeCatalog(catalog))
        },
        pgProcedures_PgResourceOptions(info, event) {
          const { pgProc, resourceOptions, serviceName } = event
          if (!resourceOptions.isMutation) return
          const schema = pgProc.getNamespace()?.nspname
          const analysis = (info.state as GatherState).operationErrors?.get(serviceName)
          if (schema === undefined || analysis === undefined) return
          const found = analysis.errorsOf(schema, pgProc.proname)
          if (found === null) return
          resourceOptions.extensions = {
            ...resourceOptions.extensions,
            operationErrors: found.errors.filter((error) =>
              error.sqlstates.some((sqlstate) => matches(sqlstates, sqlstate))
            ),
            operationErrorsUnread: found.unread
          }
        }
      }
    },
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

          // What each mutation publishes of what its function may raise. A
          // key or a pattern that names nothing was renamed or removed where
          // it is raised: the declaration must follow.
          const gone: string[] = []
          const declared = options.codes
          const failOnUnraised = options.failOnUnraisedErrors !== false
          for (const key of Object.keys(declared ?? {})) {
            if (!mutations.some((each) => each.fieldName === key)) gone.push(key)
          }
          // A code is one type wherever it is published, so an unraised code
          // takes the description of a raise of it by another mutation.
          const raisedByCode = new Map<string, OperationError>()
          for (const { resource } of mutations) {
            for (const error of resource.extensions?.operationErrors ?? []) {
              if (!raisedByCode.has(error.code)) raisedByCode.set(error.code, error)
            }
          }
          const publishedOf = new Map<string, readonly OperationError[]>()
          const unraisedOf = new Map<string, readonly string[]>()
          for (const { resource, fieldName } of mutations) {
            const raised = resource.extensions?.operationErrors ?? []
            if (declared === undefined) {
              publishedOf.set(fieldName, raised)
              continue
            }
            const published = new Set<OperationError>()
            const unraised: string[] = []
            const announced: OperationError[] = []
            for (const pattern of declared[fieldName] ?? []) {
              const matched = raised.filter((error) => matcher(pattern).test(error.code))
              for (const error of matched) published.add(error)
              if (matched.length > 0) continue
              unraised.push(pattern)
              if (failOnUnraised) gone.push(`${fieldName}: ${pattern}`)
              else if (!pattern.includes('*'))
                announced.push(
                  raisedByCode.get(pattern) ?? {
                    code: pattern,
                    sqlstates: [],
                    detail: {},
                    detailOpen: false
                  }
                )
            }
            unraisedOf.set(fieldName, unraised)
            publishedOf.set(fieldName, [
              ...raised.filter((error) => published.has(error)),
              ...announced
            ])
          }
          build.options.operationErrorsReport?.(
            mutations.map(({ resource, fieldName }) => {
              const published = new Set(
                (publishedOf.get(fieldName) ?? []).map((error) => error.code)
              )
              const pg = resource.extensions?.pg
              return {
                mutation: fieldName,
                function: `${pg?.schemaName ?? ''}.${pg?.name ?? ''}`,
                published: [...published],
                unpublished: (resource.extensions?.operationErrors ?? [])
                  .map((error) => error.code)
                  .filter((code) => !published.has(code)),
                unread: resource.extensions?.operationErrorsUnread ?? [],
                unraised: unraisedOf.get(fieldName) ?? []
              }
            })
          )
          if (gone.length > 0) {
            throw new Error(
              `The schema publishes what no mutation of it raises: ${gone.join(', ')}.`
            )
          }

          if (options.failOnUnread === true) {
            const unread = mutations.flatMap(({ resource, fieldName }) =>
              (resource.extensions?.operationErrorsUnread ?? []).map(
                (reason) => `  ${fieldName}: ${reason}`
              )
            )
            if (unread.length > 0) {
              throw new Error(
                `The errors of ${unread.length} mutation path(s) could not be read, so their results would be short of members:\n${unread.join('\n')}`
              )
            }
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
          const resultTypeName = build.inflection.operationResultType(context.scope.fieldName)
          const isResult = mutationResources(build).some(
            (mutation) => mutation.fieldName === context.scope.fieldName
          )
          if (!isResult) return field
          return { ...field, type: build.getOutputTypeByName(resultTypeName) }
        }
      }
    }
  }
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
