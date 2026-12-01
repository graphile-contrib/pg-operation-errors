# @graphile-contrib/pg-operation-errors

A PostGraphile v5 plugin that turns the errors a function-backed mutation may
raise into typed members of the mutation's result.

PostGraphile answers a mutation backed by a PostgreSQL function with a payload
object. When the function raises, the whole field fails: the client receives
`null` and an entry in `errors` whose message is the exception text. Nothing in
the schema says which errors exist, what each one carries, or which mutation
can raise which; clients compare message strings that can change without notice.

This plugin reads the function bodies at schema build, finds every
`RAISE EXCEPTION` the mutation can reach, and publishes the mutation's result as
a union: the payload, or one object type per error code. Each error type carries
the fields of the `DETAIL` it is raised with. The list comes from the code that
raises the errors, so it cannot fall out of date.

## Contents

- [Example](#example)
- [Install](#install)
- [Opting functions in](#opting-functions-in)
- [Options](#options)
- [What the schema gets](#what-the-schema-gets)
- [The error convention](#the-error-convention)
- [Choosing what each mutation publishes (`codes`)](#choosing-what-each-mutation-publishes-codes)
- [Declaring codes the function does not raise (`failOnUnraisedErrors`)](#declaring-codes-the-function-does-not-raise-failonunraisederrors)
- [What could not be read (`failOnUnread`)](#what-could-not-be-read-failonunread)
- [The report](#the-report)
- [Renaming the generated types](#renaming-the-generated-types)
- [Compatibility](#compatibility)
- [Limitations](#limitations)
- [Contributing](#contributing)
- [License](#license)

## Example

A function that refuses in two ways:

```sql
create function app.change_username(account_id uuid, new_username text)
returns app.account
language plpgsql volatile as $$
declare
  v_account app.account;
  v_length int := length(new_username);
begin
  if v_length < 3 then
    raise exception 'ACCOUNT.CHANGE_USERNAME.TOO_SHORT'
      using detail = jsonb_build_object('minLength', 3, 'given', v_length)::text;
  end if;
  if exists (select 1 from app.account where username = new_username) then
    raise exception 'ACCOUNT.CHANGE_USERNAME.TAKEN'
      using detail = jsonb_build_object('username', new_username)::text;
  end if;
  update app.account set username = new_username where id = account_id
    returning * into v_account;
  return v_account;
end
$$;

comment on function app.change_username(uuid, text) is
  E'@behavior +operationErrors';
```

### Without the plugin

```graphql
type Mutation {
  changeUsername(input: ChangeUsernameInput!): ChangeUsernamePayload
}
```

```json
{
  "data": { "changeUsername": null },
  "errors": [{ "message": "ACCOUNT.CHANGE_USERNAME.TAKEN", "path": ["changeUsername"] }]
}
```

### With the plugin

```graphql
type Mutation {
  changeUsername(input: ChangeUsernameInput!): ChangeUsernameResult
}

union ChangeUsernameResult =
  | ChangeUsernamePayload
  | AccountChangeUsernameTakenError
  | AccountChangeUsernameTooShortError

interface OperationError {
  errorCode: String!
}

type AccountChangeUsernameTakenError implements OperationError {
  errorCode: String!
  username: String
}

type AccountChangeUsernameTooShortError implements OperationError {
  errorCode: String!
  given: Int
  minLength: Int
}
```

```graphql
mutation {
  changeUsername(input: { accountId: "…", newUsername: "bob" }) {
    __typename
    ... on ChangeUsernamePayload {
      result {
        username
      }
    }
    ... on OperationError {
      errorCode
    }
    ... on AccountChangeUsernameTakenError {
      username
    }
    ... on AccountChangeUsernameTooShortError {
      minLength
      given
    }
  }
}
```

The three possible answers:

```json
{ "data": { "changeUsername": { "__typename": "ChangeUsernamePayload", "result": { "username": "carol" } } } }
{ "data": { "changeUsername": { "__typename": "AccountChangeUsernameTakenError", "errorCode": "ACCOUNT.CHANGE_USERNAME.TAKEN", "username": "bob" } } }
{ "data": { "changeUsername": { "__typename": "AccountChangeUsernameTooShortError", "errorCode": "ACCOUNT.CHANGE_USERNAME.TOO_SHORT", "minLength": 3, "given": 2 } } }
```

A refused call is still rolled back: answering the error as a value does not
commit what the function wrote before it raised.

## Install

There is no npm release yet. Install from the repository, pinned to a commit:

| Package manager | Command                                                                                                                   |
| --------------- | ------------------------------------------------------------------------------------------------------------------------- |
| npm             | `npm install git+https://github.com/graphile-contrib/pg-operation-errors.git#<commit>`                                    |
| pnpm            | `pnpm add git+https://github.com/graphile-contrib/pg-operation-errors.git#<commit>`                                       |
| Yarn 1          | `yarn add git+https://github.com/graphile-contrib/pg-operation-errors.git#<commit>`                                       |
| Yarn 2+         | `yarn add @graphile-contrib/pg-operation-errors@git+https://github.com/graphile-contrib/pg-operation-errors.git#<commit>` |
| Bun             | `bun add git+https://github.com/graphile-contrib/pg-operation-errors.git#<commit>`                                        |

The repository holds no build output. The package compiles itself during the
install: npm, Yarn 1 and Bun run its `prepare` script; Yarn 2+ runs its
`prepack` script; pnpm packs it with the package manager the repository
declares (Yarn), which runs `prepack`. Package managers that run the scripts of
a dependency only when allowed need the package allowed:

- pnpm 10+: an `allowBuilds` entry in `pnpm-workspace.yaml`, keyed by the
  package and its resolved tarball, as the install error prints it:

  ```yaml
  allowBuilds:
    '@graphile-contrib/pg-operation-errors@https://codeload.github.com/graphile-contrib/pg-operation-errors/tar.gz/<commit>': true
  ```

- Bun: `"trustedDependencies": ["@graphile-contrib/pg-operation-errors"]` in
  your `package.json` (or `bun pm trust @graphile-contrib/pg-operation-errors`
  after the install);
- Yarn 4, whose recent releases fetch only the git repositories listed in
  `approvedGitRepositories`: the repository in that list (this command replaces
  the list; add to it if you have one):

  ```sh
  yarn config set --json approvedGitRepositories '["https://github.com/graphile-contrib/pg-operation-errors.git"]'
  ```

The install-time build skips type-checking, so a duplicated `graphql` or
PostGraphile package in your tree does not break it; this repository's CI
type-checks the sources.

Peer dependencies, provided by your PostGraphile install: `postgraphile`,
`graphile-build`, `graphile-build-pg`, `graphile-config`, `grafast`,
`@dataplan/pg` (all v5) and `graphql` 16. The one runtime dependency is
`libpg-query`, PostgreSQL's own parser compiled to WebAssembly, used to read
function bodies.

```ts
import { PostGraphileAmberPreset } from 'postgraphile/presets/amber'
import { makePgService } from 'postgraphile/adaptors/pg'
import { OperationErrorsPlugin } from '@graphile-contrib/pg-operation-errors'

const preset: GraphileConfig.Preset = {
  extends: [PostGraphileAmberPreset],
  plugins: [OperationErrorsPlugin({ sqlstates: ['P0001'] })],
  pgServices: [makePgService({ connectionString: process.env.DATABASE_URL, schemas: ['app'] })]
}

export default preset
```

## Opting functions in

The plugin registers the behavior `operationErrors` on function resources
(`pgResource`). It is off by default: adding the plugin changes nothing until a
function opts in. Two ways, which work together.

Per function, with a smart tag:

```sql
comment on function app.change_username(uuid, text) is E'@behavior +operationErrors';
```

For every function, in the preset, with a per-function opt-out:

```ts
const preset: GraphileConfig.Preset = {
  // …
  schema: { defaultBehavior: '+operationErrors' }
}
```

```sql
comment on function app.legacy_import(jsonb) is E'@behavior -operationErrors';
```

The smart tag wins over the preset. Only functions published as mutations are
affected; a query function, or a function hidden with `-mutationField`, keeps
its schema whatever its `operationErrors` behavior says.

An opted-in mutation answers `<Field>Result` even when it publishes no error:
the union then has the payload as its only member. Clients select the payload
with `... on <Field>Payload`, so opting an existing mutation in is a breaking
change for its clients.

## Options

`OperationErrorsPlugin(options)` takes:

| Option                 | Type                       | Default    | Meaning                                                                                                                                                                        |
| ---------------------- | -------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `sqlstates`            | `string[]`                 | (required) | The SQLSTATEs whose errors are answered as values. A trailing `*` matches the rest of the code: `'P0001'` is plain `RAISE EXCEPTION`, `'P0*'` is its class.                    |
| `codes`                | `Record<string, string[]>` | every code | Per mutation field name, the error codes that mutation publishes. In a pattern `*` matches any run of characters. See [`codes`](#choosing-what-each-mutation-publishes-codes). |
| `failOnUnraisedErrors` | `boolean`                  | `true`     | Fail the build when a pattern in `codes` matches no error its function may raise. See [below](#declaring-codes-the-function-does-not-raise-failonunraisederrors).              |
| `failOnUnread`         | `boolean`                  | `false`    | Fail the build when a published mutation's errors could not all be read. See [`failOnUnread`](#what-could-not-be-read-failonunread).                                           |

An error is answered as a value only when both its SQLSTATE is listed in
`sqlstates` and its code is a published member of that mutation's result.
Anything else — another SQLSTATE, a code the mutation does not publish, a
native constraint violation — fails the request as it did without the plugin.

```ts
// Answer every error of the P0 class (raise_exception, no_data_found, …):
OperationErrorsPlugin({ sqlstates: ['P0*'] })

// Answer plain RAISE EXCEPTION and a custom SQLSTATE used for business rules:
OperationErrorsPlugin({ sqlstates: ['P0001', 'BR001'] })
```

## What the schema gets

For each opted-in mutation:

- the union `<Field>Result` (for `changeUsername`, `ChangeUsernameResult`) of
  `<Field>Payload` and the mutation's published error types; the mutation field
  returns it;
- one object type per error code, named from the code
  (`ACCOUNT.CHANGE_USERNAME.TAKEN` → `AccountChangeUsernameTakenError`). A code
  is one type, shared by every mutation that publishes it;
- every error type implements the interface `OperationError`, so a client can
  handle any error generically with `... on OperationError { errorCode }`.

The fields of an error type:

- `errorCode: String!` — the code;
- one nullable field per key of the code's `DETAIL`, typed from the value's
  SQL type: `text` → `String`, `integer` → `Int`, `boolean` → `Boolean`,
  `uuid` → your schema's UUID scalar, anything else → `JSON`. A domain counts as
  its base type. Where two raises of one code give a key different types, the
  field is `JSON`;
- `detail: JSON` — the whole `DETAIL` as raised, added only when a raise of the
  code builds its `DETAIL` in a way whose keys cannot be read.

The build fails, naming what clashes, when two codes would produce the same type
name, or when a `DETAIL` key cannot be a GraphQL field name (it must match
`[A-Za-z][A-Za-z0-9_]*` and must not be `errorCode` or `detail`).

## The error convention

An error is found when it is raised in one of these forms:

```sql
raise exception 'ACCOUNT.CHANGE_USERNAME.TAKEN';
raise exception 'ACCOUNT.CHANGE_USERNAME.TAKEN' using errcode = 'P0001';
raise exception using message = 'ACCOUNT.CHANGE_USERNAME.TAKEN';
raise exception 'ACCOUNT.CHANGE_USERNAME.TAKEN'
  using detail = jsonb_build_object('username', new_username)::text;
raise exception 'ACCOUNT.CHANGE_USERNAME.TAKEN'
  using detail = jsonb_strip_nulls(jsonb_build_object('username', new_username))::text;
perform public.raise_exception('ACCOUNT.CHANGE_USERNAME.TAKEN',
  jsonb_build_object('username', new_username)::text);
```

- The message is the code: upper-case segments joined by dots, matching
  `[A-Z][A-Z0-9_]*(\.[A-Z0-9_]+)+`. A message that is not a code is not an
  error of the convention and is not published.
- The SQLSTATE is the `ERRCODE` named, or `P0001` when none is.
- The `DETAIL` is `jsonb_build_object('key', value, …)::text`, optionally
  wrapped in `jsonb_strip_nulls`. Its keys become the error type's fields.
- `public.raise_exception(code [, detail])` is read as a raise with that message
  and detail; if your database has such a helper, it is expected to do exactly
  that.

The analysis follows everything a mutation's function can reach: the functions
it calls; the views and tables it reads, with their definitions, row-security
policies, column defaults, generated columns and check constraints; and the
triggers and foreign-key cascades of the tables it writes.

An `EXCEPTION` handler on the way removes what it keeps, when it is written in a
form the analysis reads:

```sql
exception when others then
  null;                                    -- no bare RAISE: keeps everything it catches

exception when others then
  if sqlerrm <> 'A.B.C' then raise; end if; -- keeps A.B.C
  if sqlerrm not in ('A.B.C', 'A.B.D') then raise; end if; -- keeps both

exception when others then
  if sqlerrm = 'A.B.C' then return null; end if; -- keeps A.B.C
  raise;
```

The answer is "may raise", not "will raise": a call is followed whether or not
its branch can run.

## Choosing what each mutation publishes (`codes`)

Without `codes`, every opted-in mutation publishes every error of a listed
SQLSTATE that its function may raise. `codes` narrows that per mutation, by the
mutation's GraphQL field name:

```ts
OperationErrorsPlugin({
  sqlstates: ['P0001'],
  codes: {
    changeUsername: ['ACCOUNT.CHANGE_USERNAME.*'],
    transferFunds: ['TRANSFER.INSUFFICIENT_FUNDS', 'TRANSFER.LIMIT.*']
  }
})
```

- A mutation that `codes` does not name publishes nothing: its result is the
  union of its payload alone, and every error still fails the request.
- An error a mutation may raise but does not publish fails the request as
  before; [the report](#the-report) lists it under `unpublished`.
- A key that names no opted-in mutation fails the build: the mutation was
  renamed, removed or opted out, and the declaration must follow.
- A pattern that matches no error the function may raise fails the build too,
  unless `failOnUnraisedErrors` is `false`.

## Declaring codes the function does not raise (`failOnUnraisedErrors`)

By default a pattern in `codes` that matches no error the function may raise
fails the build:

```text
Error: The schema publishes what no mutation of it raises: changeUsername: ACCOUNT.CHANGE_USERNAME.BANNED.
```

Sometimes the schema should announce an error before the function raises it —
a planned rule that clients should already handle, or a code the function
raises in a way the analysis cannot read. Set `failOnUnraisedErrors: false`:

```ts
OperationErrorsPlugin({
  sqlstates: ['P0001'],
  codes: {
    changeUsername: ['ACCOUNT.CHANGE_USERNAME.*', 'ACCOUNT.CHANGE_USERNAME.BANNED']
  },
  failOnUnraisedErrors: false
})
```

```graphql
union ChangeUsernameResult =
  | ChangeUsernamePayload
  | AccountChangeUsernameTakenError
  | AccountChangeUsernameTooShortError
  | AccountChangeUsernameBannedError

type AccountChangeUsernameBannedError implements OperationError {
  errorCode: String!
}
```

- A pattern without `*` publishes its code. The type has the fields of a raise
  of the code by another opted-in mutation, if there is one; otherwise
  `errorCode` alone. When the function does raise it, the error is answered as
  a value like any other.
- A pattern with `*` cannot name a code, so when it matches nothing it
  publishes nothing.
- Either way the build goes on, and [the report](#the-report) lists the pattern
  under `unraised`.
- A key of `codes` that names no mutation still fails the build.

## What could not be read (`failOnUnread`)

Some raises cannot be read statically: dynamic SQL (`EXECUTE`), a message that
is not a literal, a `DETAIL` whose keys are not literals, a body the parser
refuses. They are never silently dropped: each is recorded, with the function it
stands in, in [the report](#the-report) under `unread`. With
`failOnUnread: true` the build fails instead:

```text
Error: The errors of 1 mutation path(s) could not be read, so their results would be short of members:
  changeUsername: app.change_username: dynamic SQL
```

## The report

`operationErrorsReportingPreset(preset, receive)` wraps a preset; each schema
build hands `receive` one entry per opted-in mutation:

```ts
import { makeSchema } from 'postgraphile'
import {
  operationErrorsReportingPreset,
  type MutationErrorsReport
} from '@graphile-contrib/pg-operation-errors'

let report: readonly MutationErrorsReport[] = []
await makeSchema(operationErrorsReportingPreset(preset, (received) => (report = received)))
```

```json
[
  {
    "mutation": "changeUsername",
    "function": "app.change_username",
    "published": ["ACCOUNT.CHANGE_USERNAME.TAKEN", "ACCOUNT.CHANGE_USERNAME.TOO_SHORT"],
    "unpublished": [],
    "unread": [],
    "unraised": []
  }
]
```

| Field         | Meaning                                                                                        |
| ------------- | ---------------------------------------------------------------------------------------------- |
| `mutation`    | The mutation's field name.                                                                     |
| `function`    | The function behind it, `schema.name`.                                                         |
| `published`   | The codes that are members of its result.                                                      |
| `unpublished` | Codes its function may raise under a listed SQLSTATE that `codes` leaves out: they still fail. |
| `unread`      | What the analysis could not follow (see `failOnUnread`).                                       |
| `unraised`    | Patterns in `codes` for it that match nothing its function may raise.                          |

The preset sets the schema option `operationErrorsReport`; setting that option
yourself does the same. The report is handed over before the build checks
`codes` and `failOnUnread`, so a build that fails still reports.

## Renaming the generated types

The names come from three inflectors, which a plugin can replace with
`inflection.replace`:

| Inflector                        | Default                                           |
| -------------------------------- | ------------------------------------------------- |
| `operationErrorInterface()`      | `OperationError`                                  |
| `operationErrorType(code)`       | upper camel case of the code plus `_error`        |
| `operationResultType(fieldName)` | upper camel case of the field name plus `_result` |

```ts
const ShortErrorNamesPlugin: GraphileConfig.Plugin = {
  name: 'ShortErrorNamesPlugin',
  inflection: {
    replace: {
      operationErrorType(_previous, _options, code) {
        return this.upperCamelCase(code.split('.').at(-1)!.toLowerCase()) + 'Error'
      }
    }
  }
}
```

## Compatibility

- PostGraphile 5 (`postgraphile` ^5.1.5, `graphile-build` ^5.1.1,
  `graphile-build-pg` ^5.1.5, `grafast` ^1.1.4, `@dataplan/pg` ^1.1.2,
  `graphile-config` ^1.1.1) and `graphql` ^16.13.1.
- PostgreSQL 15, 16, 17 and 18: CI builds a schema against each.
- Node.js 22 or newer.
- Function bodies in `plpgsql` and `sql`.

## Limitations

- Only `plpgsql` and `sql` bodies are read; a function in another language has
  no body to parse, and what it raises is not found.
- What cannot be read statically (dynamic SQL, computed messages or `DETAIL`
  keys) is reported, not guessed; publish such a code explicitly with
  `failOnUnraisedErrors: false`.
- The catalog is read once per build, in one transaction with an empty
  `search_path`, as the role introspection runs under
  (`pgSettingsForIntrospection`): the role must be able to read the function
  definitions it publishes.
- "May raise" over-approximates: an error behind a branch that can never run is
  still published.
- Native errors (constraint violations, permission errors) carry no code of the
  convention and are never answered as values. Raise a coded error yourself
  where the client should see one.
- Answering a failed write as a value relies on grafast internals (how a step
  failure and its side effects are flagged). A grafast upgrade is covered by the
  lab test (`yarn test:lab`); pin PostGraphile versions you have tested.

## Contributing

```sh
corepack enable
yarn install
yarn build          # type-check and compile to dist/
yarn test           # the analysis, on functions written for the test; no database
yarn test:lab       # a real schema build and requests against PostgreSQL
yarn prettier:check
```

`yarn test:lab` creates and drops its own database, so it needs a superuser
connection: `PGHOST`, `PGPORT` and `PGUSER` (default `127.0.0.1`, `5432`,
`postgres`). CI runs `yarn test` and the lab against every supported PostgreSQL
major. Build output is never committed.

Issues and pull requests are welcome at
https://github.com/graphile-contrib/pg-operation-errors.

## License

MIT
