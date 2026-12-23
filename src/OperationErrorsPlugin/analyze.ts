// Which domain errors a routine may answer with: its own `RAISE EXCEPTION`s and
// those of everything it reaches -- the functions it calls, the views and
// tables it reads (their definitions, policies, defaults and checks), and the
// triggers and cascades of the tables it writes -- less the ones an
// `EXCEPTION` handler on the way catches and does not raise again.
//
// The answer is "may raise", never "will raise": a call is followed whether or
// not the branch runs. What the reading cannot follow -- dynamic SQL, a code
// that is not a literal -- is named in `unread` instead of leaving the list
// silently short.
//
// Only a domain error of the convention is read (README.md, "The convention"):
// a native constraint error carries no machine code and is not listed.
//
// The text is parsed by libpg-query, PostgreSQL's own parser; what stands here
// is the walk over what it returns.
import { loadModule, parsePlPgSQLSync, parseSync } from 'libpg-query'

export type WriteEvent = 'insert' | 'update' | 'delete' | 'truncate'

// What a `DETAIL` value is once it has been through jsonb: the kinds whose
// JSON form is exactly the value. Every other type is left untyped.
export type DetailKind = 'text' | 'uuid' | 'boolean' | 'integer'

export type CatalogAttribute = { name: string; type: string }

export type CatalogFunction = {
  schema: string
  name: string
  // `plpgsql` or `sql`; anything else has no body to read.
  language: string
  // The whole `CREATE FUNCTION` statement, as `pg_get_functiondef` prints it.
  definition: string | null
  parameters: readonly CatalogAttribute[]
}

export type CatalogRelation = {
  schema: string
  name: string
  // A view's or materialized view's definition.
  definition: string | null
  // A table's row-security policies, column defaults, generated columns and
  // check constraints, each an expression.
  expressions: readonly string[]
  columns: readonly CatalogAttribute[]
}

export type CatalogTrigger = {
  schema: string
  relation: string
  events: readonly WriteEvent[]
  functionSchema: string
  functionName: string
}

// A foreign key whose referential action writes the referencing table when the
// referenced row is deleted or its key is updated.
export type CatalogCascade = {
  schema: string
  relation: string
  event: 'update' | 'delete'
  // The referenced columns: an update that sets none of them cascades nothing.
  columns: readonly string[]
  childSchema: string
  childRelation: string
  childEvent: 'update' | 'delete'
  // The referencing columns, which an update of the child sets.
  childColumns: readonly string[]
}

export type Catalog = {
  functions: readonly CatalogFunction[]
  relations: readonly CatalogRelation[]
  triggers: readonly CatalogTrigger[]
  cascades: readonly CatalogCascade[]
  // Every type a `DETAIL` value keeps its exact form under, by the name the
  // server prints it with; a domain stands with its base type.
  types: readonly { name: string; kind: DetailKind }[]
  // The repository's own types that are not row types: domains and enums.
  scalars: readonly string[]
}

// One code, described from every raise of it in the catalog: the same wherever
// it is listed.
export type OperationError = {
  code: string
  // The SQLSTATEs the code is raised under by the raises the function reaches:
  // more than one when it reaches the same code raised under different ones.
  sqlstates: string[]
  // The keys of the jsonb `DETAIL`, each with the kind of its value: null when
  // the raises disagree or the value's type cannot be read.
  detail: Record<string, DetailKind | null>
  // A raise of this code builds its `DETAIL` in a way the reading cannot name
  // the keys of; `detail` then lists only the keys it could read.
  detailOpen: boolean
}

// Why the reading could not follow a stretch of a routine, by a code the
// caller can compare, never by its wording.
export type UnreadReason =
  'codeNotALiteral' | 'textNotRead' | 'detailKeysNotLiterals' | 'dynamicSql'

// One thing the reading could not follow, in the routine it stands in
// (`schema.name`): the routine may answer with codes `errors` does not list.
export type Unread = { routine: string; reason: UnreadReason }

export type OperationErrors = {
  errors: OperationError[]
  unread: Unread[]
}

type DetailShape =
  | { kind: 'none' }
  | { kind: 'open' }
  | { kind: 'keys'; keys: readonly { key: string; type: string | null }[] }

type RaiseSite = { code: string; sqlstate: string; detail: DetailShape }

type Reference = { schema: string; name: string; call: boolean }

// `columns` is what an `UPDATE` sets, null where the write is not one.
type Write = { schema: string; name: string; event: WriteEvent; columns: readonly string[] | null }

// `WHEN conditions THEN ...` of a block. `swallows` is what the handler does
// not raise again of what it catches: everything, or the listed codes.
type Handler = { conditions: readonly string[]; swallows: 'all' | readonly string[]; scope: Scope }

type Block = { body: Scope; handlers: Handler[] }

// One stretch of statements that share their handlers: a body outside any
// block, a block's statements, or one handler's.
type Scope = {
  raises: RaiseSite[]
  unread: UnreadReason[]
  references: Reference[]
  writes: Write[]
  blocks: Block[]
}

// What a body's values are typed against: its parameters and variables, and
// the columns of the relations a row-typed one is declared over.
type Typing = {
  functionName: string
  variables: Map<string, string>
  columnType: (relation: string, column: string) => string | undefined
}

// A node of either parser's tree.
type Tree = Record<string, unknown>

const CODE = /^[A-Z][A-Z0-9_]*(\.[A-Z0-9_]+)+$/
const DEFAULT_SQLSTATE = 'P0001'
// The one function that raises a code it was handed; a call names the code.
const RAISE_HELPER = { schema: 'public', name: 'raise_exception' }
const OBJECT_BUILDERS = new Set(['jsonb_build_object', 'json_build_object'])
const NULL_STRIPPERS = new Set(['jsonb_strip_nulls', 'json_strip_nulls'])
// PL/pgSQL's elog level of `RAISE EXCEPTION`.
const ERROR_LEVEL = 21
// `PLpgSQL_raise_option.opt_type`; the parser leaves the zero out.
const RAISE_ERRCODE = 0
const RAISE_MESSAGE = 1
const RAISE_DETAIL = 2
// The condition names PL/pgSQL gives the SQLSTATEs of the convention.
const CONDITION_NAMES: Record<string, string> = {
  p0001: 'raise_exception',
  xx000: 'internal_error'
}
// How a type is written in a body against how the server prints it.
const TYPE_SPELLINGS: Record<string, string> = {
  int: 'integer',
  int4: 'integer',
  int2: 'smallint',
  bool: 'boolean',
  varchar: 'character varying'
}

const emptyScope = (): Scope => ({ raises: [], unread: [], references: [], writes: [], blocks: [] })

const isTree = (value: unknown): value is Tree =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

// The fields of a node written `{ Name: { ...fields } }`, when it is that one.
const fieldsOf = (node: unknown, name: string): Tree | null =>
  isTree(node) && isTree(node[name]) ? node[name] : null

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])

// `[{ String: { sval } }, ...]`, the way a qualified name is spelled.
const names = (value: unknown): string[] =>
  list(value).flatMap((item) => {
    const text = fieldsOf(item, 'String')?.['sval']
    return typeof text === 'string' ? [text] : []
  })

const typeName = (parts: readonly string[]): string => {
  const own = parts[0] === 'pg_catalog' ? parts.slice(1) : parts
  const written = own.join('.')
  return TYPE_SPELLINGS[written] ?? written
}

// A string constant, possibly cast: its value.
function literal(node: unknown): string | null {
  const cast = fieldsOf(node, 'TypeCast')
  if (cast !== null) return literal(cast['arg'])
  const text = fieldsOf(fieldsOf(node, 'A_Const'), 'sval')?.['sval']
  return typeof text === 'string' ? text : null
}

// A function call's name and arguments when the name has no schema, with
// `pg_catalog.` allowed in front.
function builtinCall(node: unknown): { name: string; args: unknown[] } | null {
  const call = fieldsOf(node, 'FuncCall')
  if (call === null) return null
  const parts = names(call['funcname'])
  const own = parts[0] === 'pg_catalog' ? parts.slice(1) : parts
  return own.length === 1 ? { name: own[0]!, args: list(call['args']) } : null
}

// The declared type of a value expression, as the server would print it, or
// null where the reading cannot tell.
function valueType(node: unknown, typing: Typing): string | null {
  const cast = fieldsOf(node, 'TypeCast')
  if (cast !== null) {
    const parts = isTree(cast['typeName']) ? names(cast['typeName']['names']) : []
    return parts.length > 0 ? typeName(parts) : null
  }
  const constant = fieldsOf(node, 'A_Const')
  if (constant !== null) {
    if ('sval' in constant) return 'text'
    if ('ival' in constant) return 'integer'
    if ('boolval' in constant) return 'boolean'
    return null
  }
  const column = fieldsOf(node, 'ColumnRef')
  if (column === null) return null
  const path = names(column['fields'])
  if (path.length !== list(column['fields']).length) return null
  // A parameter may be written with its function's name in front.
  if (path.length > 1 && path[0] === typing.functionName) path.shift()
  const variable = typing.variables.get(path[0] ?? '')
  if (variable === undefined) return null
  if (path.length === 1) return variable
  return path.length === 2 ? (typing.columnType(variable, path[1]!) ?? null) : null
}

function detailShape(node: unknown, typing: Typing): DetailShape {
  const cast = fieldsOf(node, 'TypeCast')
  if (cast !== null) return detailShape(cast['arg'], typing)
  if (fieldsOf(node, 'A_Const')?.['isnull'] === true) return { kind: 'none' }
  const call = builtinCall(node)
  if (call === null) return { kind: 'open' }
  if (NULL_STRIPPERS.has(call.name) && call.args.length === 1) {
    return detailShape(call.args[0], typing)
  }
  if (!OBJECT_BUILDERS.has(call.name) || call.args.length % 2 !== 0) return { kind: 'open' }
  const keys: { key: string; type: string | null }[] = []
  for (let at = 0; at < call.args.length; at += 2) {
    const key = literal(call.args[at])
    if (key === null) return { kind: 'open' }
    keys.push({ key, type: valueType(call.args[at + 1], typing) })
  }
  return { kind: 'keys', keys }
}

const firstStatement = (parsed: unknown): unknown => {
  const first = isTree(parsed) ? list(parsed['stmts'])[0] : undefined
  return isTree(first) ? first['stmt'] : undefined
}

// The one expression of `SELECT <text>`, or null when the text is not one.
function parseExpression(text: string): unknown {
  try {
    const select = fieldsOf(firstStatement(parseSync(`SELECT ${text}`)), 'SelectStmt')
    const targets = list(select?.['targetList'])
    return targets.length === 1 ? (fieldsOf(targets[0], 'ResTarget')?.['val'] ?? null) : null
  } catch {
    return null
  }
}

// Walks an SQL tree: every qualified relation and function it names, the
// tables it writes and the errors the raise helper is called with.
function readSql(node: unknown, scope: Scope, typing: Typing): void {
  if (Array.isArray(node)) {
    for (const item of node) readSql(item, scope, typing)
    return
  }
  if (!isTree(node)) return

  // A statement's target is a bare range variable.
  const write = (relation: unknown, event: WriteEvent, columns: string[] | null = null): void => {
    const range = fieldsOf(relation, 'RangeVar') ?? (isTree(relation) ? relation : null)
    const schema = range?.['schemaname']
    const name = range?.['relname']
    if (typeof schema === 'string' && typeof name === 'string') {
      scope.writes.push({ schema, name, event, columns })
    }
  }
  const setColumns = (targets: unknown): string[] =>
    list(targets).flatMap((item) => {
      const name = fieldsOf(item, 'ResTarget')?.['name']
      return typeof name === 'string' ? [name] : []
    })

  for (const [name, value] of Object.entries(node)) {
    if (!isTree(value)) {
      readSql(value, scope, typing)
      continue
    }
    switch (name) {
      case 'InsertStmt': {
        write(value['relation'], 'insert')
        const conflict = value['onConflictClause']
        if (isTree(conflict) && conflict['action'] === 'ONCONFLICT_UPDATE') {
          write(value['relation'], 'update', setColumns(conflict['targetList']))
        }
        break
      }
      case 'UpdateStmt':
        write(value['relation'], 'update', setColumns(value['targetList']))
        break
      case 'DeleteStmt':
        write(value['relation'], 'delete')
        break
      case 'MergeStmt':
        write(value['relation'], 'insert')
        write(value['relation'], 'update')
        write(value['relation'], 'delete')
        break
      case 'TruncateStmt':
        for (const relation of list(value['relations'])) write(relation, 'truncate')
        break
      case 'RangeVar':
        if (typeof value['schemaname'] === 'string' && typeof value['relname'] === 'string') {
          scope.references.push({
            schema: value['schemaname'],
            name: value['relname'],
            call: false
          })
        }
        break
      case 'FuncCall': {
        const called = names(value['funcname'])
        if (called.length !== 2) break
        const [schema, routine] = called as [string, string]
        if (schema !== RAISE_HELPER.schema || routine !== RAISE_HELPER.name) {
          scope.references.push({ schema, name: routine, call: true })
          break
        }
        // By parameter name where the call names its arguments, by position
        // otherwise.
        const args = list(value['args'])
        const argument = (parameter: string, position: number): unknown => {
          for (const arg of args) {
            const named = fieldsOf(arg, 'NamedArgExpr')
            if (named?.['name'] === parameter) return named['arg']
          }
          const positional = args[position]
          return fieldsOf(positional, 'NamedArgExpr') === null ? positional : undefined
        }
        const code = literal(argument('message', 0))
        if (code === null || !CODE.test(code)) {
          scope.unread.push('codeNotALiteral')
        } else {
          const detail = argument('detail', 1)
          const shape: DetailShape =
            detail === undefined ? { kind: 'none' } : detailShape(detail, typing)
          if (shape.kind === 'open') scope.unread.push('detailKeysNotLiterals')
          scope.raises.push({ code, sqlstate: DEFAULT_SQLSTATE, detail: shape })
        }
        break
      }
    }
    readSql(value, scope, typing)
  }
}

// One `PLpgSQL_expr`: a statement, an expression, or an assignment.
function readExpression(expression: Tree, scope: Scope, typing: Typing): void {
  const query = expression['query']
  if (typeof query !== 'string') return
  const assigned = query.indexOf(':=')
  const texts = [query, `SELECT ${query}`]
  if (assigned !== -1) texts.push(`SELECT ${query.slice(assigned + 2)}`)
  for (const text of texts) {
    let parsed: unknown
    try {
      parsed = parseSync(text)
    } catch {
      continue
    }
    readSql(parsed, scope, typing)
    return
  }
  scope.unread.push('textNotRead')
}

const isBareRaise = (statement: unknown): boolean => {
  const raise = fieldsOf(statement, 'PLpgSQL_stmt_raise')
  return raise !== null && !('message' in raise) && !('options' in raise) && !('condname' in raise)
}

// Whether a bare `RAISE` stands anywhere under the node, outside the handlers
// of a nested block: those raise again what they caught themselves.
function raisesAgain(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(raisesAgain)
  if (!isTree(node)) return false
  if (isBareRaise(node)) return true
  return Object.entries(node).some(
    ([name, value]) => name !== 'PLpgSQL_exception_block' && raisesAgain(value)
  )
}

// What a handler does not raise again, from how it compares `SQLERRM`:
//
// - no bare `RAISE` anywhere in it: everything it catches;
// - `IF SQLERRM <> 'X' THEN RAISE; END IF` (or `NOT IN (...)`): the named codes;
// - `IF SQLERRM = 'X' THEN ...` whose branch ends in its own `RAISE` or a
//   `RETURN`: the named codes;
// - a bare `RAISE` anywhere else but among the handler's own statements:
//   nothing, so every caught error stays listed.
function swallowedBy(action: readonly unknown[]): 'all' | string[] {
  if (!raisesAgain(action)) return 'all'
  const swallowed: string[] = []
  for (const statement of action) {
    if (isBareRaise(statement)) continue
    const branch = fieldsOf(statement, 'PLpgSQL_stmt_if')
    if (branch !== null && !('elsif_list' in branch) && !('else_body' in branch)) {
      const condition = fieldsOf(branch['cond'], 'PLpgSQL_expr')?.['query']
      const compared = fieldsOf(
        typeof condition === 'string' ? parseExpression(condition) : null,
        'A_Expr'
      )
      const subject = names(fieldsOf(compared?.['lexpr'], 'ColumnRef')?.['fields'])
      const codes =
        compared?.['kind'] === 'AEXPR_IN'
          ? list(fieldsOf(compared['rexpr'], 'List')?.['items']).map(literal)
          : compared?.['kind'] === 'AEXPR_OP'
            ? [literal(compared['rexpr'])]
            : []
      const understood =
        subject.length === 1 &&
        subject[0] === 'sqlerrm' &&
        codes.length > 0 &&
        codes.every((code): code is string => code !== null)
      const equals = names(compared?.['name'])[0] === '='
      const then = list(branch['then_body'])
      const last = then[then.length - 1]
      const leaves =
        fieldsOf(last, 'PLpgSQL_stmt_return') !== null ||
        (fieldsOf(last, 'PLpgSQL_stmt_raise') !== null && !isBareRaise(last))
      if (
        understood &&
        (equals ? leaves && !raisesAgain(then) : then.length === 1 && isBareRaise(then[0]))
      ) {
        swallowed.push(...codes)
        continue
      }
    }
    if (raisesAgain(statement)) return []
  }
  return swallowed
}

function readRaise(raise: Tree, scope: Scope, typing: Typing): void {
  if (raise['elog_level'] !== ERROR_LEVEL) return
  // `RAISE SQLSTATE '...'` and `RAISE condition_name` raise an error by its
  // SQLSTATE alone: it carries no code of the convention, as a native error
  // does not. A bare `RAISE` raises nothing of its own.
  if ('condname' in raise || isBareRaise({ PLpgSQL_stmt_raise: raise })) return
  const options = new Map<number, unknown>()
  for (const item of list(raise['options'])) {
    const option = fieldsOf(item, 'PLpgSQL_raise_option')
    const text = fieldsOf(option?.['expr'], 'PLpgSQL_expr')?.['query']
    const type = option?.['opt_type'] ?? RAISE_ERRCODE
    if (typeof text === 'string' && typeof type === 'number')
      options.set(type, parseExpression(text))
  }
  const message = raise['message']
  // `RAISE EXCEPTION 'CODE'` is a format string: a code with parameters is one
  // the reading cannot name.
  const code =
    typeof message === 'string'
      ? 'params' in raise
        ? null
        : message
      : literal(options.get(RAISE_MESSAGE))
  const sqlstate = options.has(RAISE_ERRCODE)
    ? literal(options.get(RAISE_ERRCODE))
    : DEFAULT_SQLSTATE
  if (code === null || sqlstate === null || !CODE.test(code)) {
    scope.unread.push('codeNotALiteral')
    return
  }
  const shape: DetailShape = options.has(RAISE_DETAIL)
    ? detailShape(options.get(RAISE_DETAIL), typing)
    : { kind: 'none' }
  if (shape.kind === 'open') scope.unread.push('detailKeysNotLiterals')
  scope.raises.push({ code, sqlstate, detail: shape })
}

function readPlpgsql(node: unknown, scope: Scope, typing: Typing): void {
  if (Array.isArray(node)) {
    for (const item of node) readPlpgsql(item, scope, typing)
    return
  }
  if (!isTree(node)) return
  for (const [name, value] of Object.entries(node)) {
    if (!isTree(value)) {
      readPlpgsql(value, scope, typing)
      continue
    }
    switch (name) {
      case 'PLpgSQL_stmt_block': {
        const block: Block = { body: emptyScope(), handlers: [] }
        scope.blocks.push(block)
        readPlpgsql(value['body'], block.body, typing)
        const exceptions = fieldsOf(value['exceptions'], 'PLpgSQL_exception_block')
        for (const item of list(exceptions?.['exc_list'])) {
          const exception = fieldsOf(item, 'PLpgSQL_exception')
          if (exception === null) continue
          const handled = emptyScope()
          const action = list(exception['action'])
          readPlpgsql(action, handled, typing)
          block.handlers.push({
            conditions: list(exception['conditions']).flatMap((condition) => {
              const condname = fieldsOf(condition, 'PLpgSQL_condition')?.['condname']
              return typeof condname === 'string' ? [condname] : []
            }),
            swallows: swallowedBy(action),
            scope: handled
          })
        }
        break
      }
      case 'PLpgSQL_stmt_raise':
        readRaise(value, scope, typing)
        break
      case 'PLpgSQL_stmt_dynexecute':
        scope.unread.push('dynamicSql')
        break
      case 'PLpgSQL_expr':
        readExpression(value, scope, typing)
        break
      default:
        readPlpgsql(value, scope, typing)
    }
  }
}

// The type a PL/pgSQL declaration names: `relation%ROWTYPE` is the relation,
// `relation.column%TYPE` the column's type.
function declaredType(written: string, typing: Typing): string | undefined {
  const text = written.replace(/"/g, '').toLowerCase()
  if (text.endsWith('%rowtype')) return text.slice(0, -'%rowtype'.length)
  if (text.endsWith('%type')) {
    const column = text.slice(0, -'%type'.length)
    const dot = column.lastIndexOf('.')
    return dot === -1 ? undefined : typing.columnType(column.slice(0, dot), column.slice(dot + 1))
  }
  return /^[a-z0-9_.$ ]+$/.test(text) ? typeName([text]) : undefined
}

// The PL/pgSQL parser has no catalog and takes every type it does not know for
// a row type, so a variable of a domain, an enum or an array of the
// repository's own types fails it where the statement needs a scalar. Such a
// body is parsed again with those types spelled as a built-in scalar: the
// statements are the same, and a value of such a variable is left untyped.
function parsePlpgsql(definition: string, scalars: readonly string[]): unknown {
  try {
    return parsePlPgSQLSync(definition)
  } catch {
    let relaxed = definition.replace(/[\w"]+\.[\w"]+(%rowtype)?\s*\[\]/gi, 'bytea[]')
    for (const scalar of scalars) {
      // The whole name and nothing longer, each part quoted or not.
      const parts = scalar.split('.').map((part) => `"?${part.replace(/[$]/g, '\\$&')}"?`)
      relaxed = relaxed.replace(
        new RegExp(`(?<![\\w$."])${parts.join('\\.')}(?![\\w$"])`, 'g'),
        'bytea'
      )
    }
    return parsePlPgSQLSync(relaxed)
  }
}

function readFunction(
  fn: CatalogFunction,
  columnType: Typing['columnType'],
  scalars: readonly string[]
): Scope {
  const scope = emptyScope()
  const typing: Typing = { functionName: fn.name, variables: new Map(), columnType }
  if (fn.definition === null) return scope
  try {
    if (fn.language === 'plpgsql') {
      const parsed = parsePlpgsql(fn.definition, scalars)
      const body = fieldsOf(
        isTree(parsed) ? list(parsed['plpgsql_funcs'])[0] : null,
        'PLpgSQL_function'
      )
      for (const datum of list(body?.['datums'])) {
        const variable = fieldsOf(datum, 'PLpgSQL_var') ?? fieldsOf(datum, 'PLpgSQL_rec')
        const written = fieldsOf(variable?.['datatype'], 'PLpgSQL_type')?.['typname']
        const refname = variable?.['refname']
        if (typeof refname !== 'string' || typeof written !== 'string') continue
        const type = declaredType(written, typing)
        if (type !== undefined) typing.variables.set(refname, type)
      }
      // What the catalog says of a parameter stands over how the body spells it.
      for (const parameter of fn.parameters) typing.variables.set(parameter.name, parameter.type)
      readPlpgsql(body, scope, typing)
    } else {
      for (const parameter of fn.parameters) typing.variables.set(parameter.name, parameter.type)
      const parsed: unknown = parseSync(fn.definition)
      readSql(parsed, scope, typing)
      // A body given as a string is one more text to parse.
      const bodies: string[] = []
      const find = (node: unknown): void => {
        if (Array.isArray(node)) {
          node.forEach(find)
        } else if (isTree(node)) {
          const option = fieldsOf(node, 'DefElem')
          if (option?.['defname'] === 'as') {
            bodies.push(...names(fieldsOf(option['arg'], 'List')?.['items']))
          }
          Object.values(node).forEach(find)
        }
      }
      find(parsed)
      for (const body of bodies) readSql(parseSync(body), scope, typing)
    }
  } catch {
    scope.unread.push('textNotRead')
  }
  return scope
}

const sameCondition = (condition: string, sqlstate: string): boolean => {
  const a = condition.toLowerCase()
  const b = sqlstate.toLowerCase()
  return a === b || CONDITION_NAMES[a] === b || CONDITION_NAMES[b] === a
}

// What a node may raise: a site, or a stretch of a routine the reading could
// not follow.
type Item = RaiseSite | Unread

const isUnread = (item: Item): item is Unread => 'reason' in item

type Edge = { to: Node; handlers: readonly Handler[] | null }

type Node = { out: Set<Item>; edges: Edge[] }

const functionKey = (schema: string, name: string): string => `f:${schema}.${name}`
const relationKey = (schema: string, name: string): string => `r:${schema}.${name}`

// The writes a table mutation makes.
export const TABLE_WRITES = ['insert', 'update', 'delete'] as const
export type TableWrite = (typeof TABLE_WRITES)[number]

export type ErrorAnalysis = {
  // The errors of a function, all its overloads together; null when the
  // catalog holds no such function.
  errorsOf: (schema: string, name: string) => OperationErrors | null
  // The errors one write of a table (`schema.name`) may raise: its triggers and
  // cascades, and what they reach; null when the catalog holds no such table.
  errorsOfWrite: (relation: string, event: TableWrite) => OperationErrors | null
}

// Whether a block's handlers let an error of the body out. The first handler
// whose condition matches is the one PL/pgSQL runs.
function escapes(site: RaiseSite, handlers: readonly Handler[]): boolean {
  for (const handler of handlers) {
    const catches =
      handler.conditions.includes('others') ||
      handler.conditions.some((condition) => sameCondition(condition, site.sqlstate))
    if (!catches) continue
    return handler.swallows !== 'all' && !handler.swallows.includes(site.code)
  }
  return true
}

export async function analyzeCatalog(catalog: Catalog): Promise<ErrorAnalysis> {
  await loadModule()

  const named = new Map<string, Node>()
  const all: Node[] = []
  const anonymous = (): Node => {
    const made: Node = { out: new Set(), edges: [] }
    all.push(made)
    return made
  }
  const node = (key: string): Node => {
    let found = named.get(key)
    if (found === undefined) {
      found = anonymous()
      named.set(key, found)
    }
    return found
  }

  const functions = new Set<string>()
  for (const fn of catalog.functions) functions.add(functionKey(fn.schema, fn.name))
  const relations = new Set<string>()
  const columns = new Map<string, string>()
  for (const relation of catalog.relations) {
    relations.add(relationKey(relation.schema, relation.name))
    for (const column of relation.columns) {
      columns.set(`${relation.schema}.${relation.name}.${column.name}`, column.type)
    }
  }
  const columnType = (relation: string, column: string): string | undefined =>
    columns.get(`${relation}.${column}`)
  const kinds = new Map(catalog.types.map((type) => [type.name, type.kind]))

  const read: [Node, Scope, string][] = []
  const noTyping: Typing = { functionName: '', variables: new Map(), columnType }
  // The relation a write through a view lands on: the one its definition
  // selects from. A view the server lets a statement write has exactly one.
  const viewBase = new Map<string, string>()
  for (const relation of catalog.relations) {
    const name = `${relation.schema}.${relation.name}`
    const scope = emptyScope()
    for (const expression of relation.expressions) {
      const parsed = parseExpression(expression)
      if (parsed === null) scope.unread.push('textNotRead')
      else readSql(parsed, scope, noTyping)
    }
    if (relation.definition !== null) {
      try {
        const parsed: unknown = parseSync(relation.definition)
        readSql(parsed, scope, noTyping)
        const from = list(fieldsOf(firstStatement(parsed), 'SelectStmt')?.['fromClause'])
        const base = fieldsOf(from[0], 'RangeVar')
        if (from.length === 1 && typeof base?.['schemaname'] === 'string') {
          viewBase.set(name, `${base['schemaname']}.${String(base['relname'])}`)
        }
      } catch {
        scope.unread.push('textNotRead')
      }
    }
    read.push([node(`r:${name}`), scope, name])
  }

  const triggers = new Map<string, Node[]>()
  for (const trigger of catalog.triggers) {
    for (const event of trigger.events) {
      const key = `${trigger.schema}.${trigger.relation}:${event}`
      const fired = node(functionKey(trigger.functionSchema, trigger.functionName))
      const firing = triggers.get(key)
      if (firing === undefined) triggers.set(key, [fired])
      else firing.push(fired)
    }
  }
  const cascades = new Map<string, CatalogCascade[]>()
  for (const cascade of catalog.cascades) {
    const key = `${cascade.schema}.${cascade.relation}:${cascade.event}`
    const cascading = cascades.get(key)
    if (cascading === undefined) cascades.set(key, [cascade])
    else cascading.push(cascade)
  }
  // A write reaches the relation's own expressions, the triggers of the event
  // and the cascades it sets off; through a view no trigger stands on, the
  // same write to the relation the view selects from.
  function writeNode(relation: string, event: WriteEvent, set: readonly string[] | null): Node {
    const key = `w:${relation}:${event}${set === null ? '' : `(${[...set].sort().join(',')})`}`
    const made = named.get(key)
    if (made !== undefined) return made
    const target = node(key)
    target.edges.push({ to: node(`r:${relation}`), handlers: null })
    const fired = triggers.get(`${relation}:${event}`)
    for (const trigger of fired ?? []) target.edges.push({ to: trigger, handlers: null })
    const base = viewBase.get(relation)
    if (fired === undefined && base !== undefined && relations.has(`r:${base}`)) {
      // The view's column names need not be the table's.
      target.edges.push({ to: writeNode(base, event, null), handlers: null })
    }
    for (const cascade of cascades.get(`${relation}:${event}`) ?? []) {
      if (
        event === 'update' &&
        set !== null &&
        !cascade.columns.some((column) => set.includes(column))
      ) {
        continue
      }
      target.edges.push({
        to: writeNode(
          `${cascade.childSchema}.${cascade.childRelation}`,
          cascade.childEvent,
          cascade.childEvent === 'update' ? cascade.childColumns : null
        ),
        handlers: null
      })
    }
    return target
  }

  // One object per reason and routine, so a set of items holds each once.
  const unreadItems = new Map<string, Unread>()
  const unreadItem = (reason: UnreadReason, routine: string): Unread => {
    const key = `${reason}\u0000${routine}`
    let item = unreadItems.get(key)
    if (item === undefined) unreadItems.set(key, (item = { routine, reason }))
    return item
  }
  const absorb = (target: Node, scope: Scope, where: string): void => {
    for (const site of scope.raises) target.out.add(site)
    for (const reason of scope.unread) target.out.add(unreadItem(reason, where))
    for (const reference of scope.references) {
      const fn = functionKey(reference.schema, reference.name)
      const relation = relationKey(reference.schema, reference.name)
      if (reference.call && functions.has(fn)) target.edges.push({ to: node(fn), handlers: null })
      else if (!reference.call && relations.has(relation)) {
        target.edges.push({ to: node(relation), handlers: null })
      }
    }
    for (const written of scope.writes) {
      if (relations.has(relationKey(written.schema, written.name))) {
        target.edges.push({
          to: writeNode(`${written.schema}.${written.name}`, written.event, written.columns),
          handlers: null
        })
      }
    }
    for (const block of scope.blocks) {
      const body = anonymous()
      absorb(body, block.body, where)
      target.edges.push({ to: body, handlers: block.handlers })
      for (const handler of block.handlers) {
        const handled = anonymous()
        absorb(handled, handler.scope, where)
        target.edges.push({ to: handled, handlers: null })
      }
    }
  }

  for (const fn of catalog.functions) {
    const target = node(functionKey(fn.schema, fn.name))
    if (fn.schema === RAISE_HELPER.schema && fn.name === RAISE_HELPER.name) continue
    read.push([target, readFunction(fn, columnType, catalog.scalars), `${fn.schema}.${fn.name}`])
  }
  for (const [target, scope, where] of read) absorb(target, scope, where)
  // The write of each table by each event a table mutation sets off, closed
  // below with everything else.
  for (const relation of catalog.relations) {
    for (const event of TABLE_WRITES) writeNode(`${relation.schema}.${relation.name}`, event, null)
  }

  // The least sets closed under the edges: a node raises what it raises itself
  // and what each node it reaches raises, less what the handlers on that edge
  // keep.
  const dependents = new Map<Node, Node[]>()
  for (const from of all) {
    for (const edge of from.edges) {
      const depending = dependents.get(edge.to)
      if (depending === undefined) dependents.set(edge.to, [from])
      else depending.push(from)
    }
  }
  const queue = [...all]
  const queued = new Set<Node>(all)
  while (queue.length > 0) {
    const current = queue.pop()!
    queued.delete(current)
    let grew = false
    for (const edge of current.edges) {
      for (const item of edge.to.out) {
        if (current.out.has(item)) continue
        if (edge.handlers !== null && !isUnread(item) && !escapes(item, edge.handlers)) {
          continue
        }
        current.out.add(item)
        grew = true
      }
    }
    if (!grew) continue
    for (const dependent of dependents.get(current) ?? []) {
      if (!queued.has(dependent)) {
        queued.add(dependent)
        queue.push(dependent)
      }
    }
  }

  const everySite = new Set<RaiseSite>()
  for (const each of all) {
    for (const item of each.out) if (!isUnread(item)) everySite.add(item)
  }
  const described = new Map(describe([...everySite], kinds).map((error) => [error.code, error]))
  // What a node reaches. A code is one description wherever it is raised, but
  // the SQLSTATEs it is raised under are those of the raises this node reaches.
  const errorsAt = (reached: Node): OperationErrors => {
    const raised = new Map<string, Set<string>>()
    const unread = new Set<Unread>()
    for (const item of reached.out) {
      if (isUnread(item)) unread.add(item)
      else raised.set(item.code, (raised.get(item.code) ?? new Set()).add(item.sqlstate))
    }
    return {
      errors: [...raised.keys()].sort().map((code) => ({
        ...described.get(code)!,
        sqlstates: [...raised.get(code)!].sort()
      })),
      unread: [...unread].sort(
        (a, b) => a.routine.localeCompare(b.routine) || a.reason.localeCompare(b.reason)
      )
    }
  }
  const cache = new Map<string, OperationErrors>()
  const errorsOf = (schema: string, name: string): OperationErrors | null => {
    const key = functionKey(schema, name)
    if (!functions.has(key)) return null
    let result = cache.get(key)
    if (result === undefined) {
      result = errorsAt(node(key))
      cache.set(key, result)
    }
    return result
  }
  const errorsOfWrite = (relation: string, event: TableWrite): OperationErrors | null => {
    const written = named.get(`w:${relation}:${event}`)
    return written === undefined ? null : errorsAt(written)
  }
  return { errorsOf, errorsOfWrite }
}

function describe(
  sites: readonly RaiseSite[],
  kinds: ReadonlyMap<string, DetailKind>
): OperationError[] {
  const byCode = new Map<string, RaiseSite[]>()
  for (const site of sites) {
    const raised = byCode.get(site.code)
    if (raised === undefined) byCode.set(site.code, [site])
    else raised.push(site)
  }
  const errors: OperationError[] = []
  for (const code of [...byCode.keys()].sort()) {
    const raised = byCode.get(code)!
    const found = new Map<string, Set<DetailKind | null>>()
    for (const site of raised) {
      if (site.detail.kind !== 'keys') continue
      for (const { key, type } of site.detail.keys) {
        const kind = type === null ? null : (kinds.get(type) ?? null)
        const seen = found.get(key)
        if (seen === undefined) found.set(key, new Set([kind]))
        else seen.add(kind)
      }
    }
    const detail: Record<string, DetailKind | null> = {}
    for (const key of [...found.keys()].sort()) {
      const seen = found.get(key)!
      detail[key] = seen.size === 1 ? [...seen][0]! : null
    }
    errors.push({
      code,
      sqlstates: [...new Set(raised.map((site) => site.sqlstate))].sort(),
      detail,
      detailOpen: raised.some((site) => site.detail.kind === 'open')
    })
  }
  return errors
}
