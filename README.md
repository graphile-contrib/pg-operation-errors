# @graphile-contrib/pg-operation-errors

An opt-in PostGraphile v5 plugin that publishes the business refusals a
function-backed mutation may raise as members of its GraphQL result union,
instead of failing every request with them.

PostGraphile publishes a function-backed mutation as a payload object: any
error the function raises fails the whole request. Applications that branch on
a refusal need it as data, so they end up either listing the possible errors by
hand or parsing error messages. This plugin reads the refusals out of the
database itself — every routine body, view, policy, default, check, trigger and
cascade the mutation reaches — and builds one result union per mutation from
what it finds.

## Install

There is no npm release yet; install the package from its repository, pinned to
a commit:

```sh
npm install github:graphile-contrib/pg-operation-errors#<commit>
```

```sh
yarn add @graphile-contrib/pg-operation-errors@github:graphile-contrib/pg-operation-errors#<commit>
```

The plugin is built against PostGraphile 5 (`postgraphile`, `graphile-build`,
`graphile-build-pg`, `graphile-config`, `grafast`, `@dataplan/pg`) and
`graphql` 16; those are peer dependencies, provided by your PostGraphile
install. Its own dependency is `libpg-query`, PostgreSQL's parser, used to read
the function bodies.

## Use

```ts
import { PostGraphileAmberPreset } from 'postgraphile/presets/amber'
import { makePgService } from 'postgraphile/adaptors/pg'
import { OperationErrorsPlugin } from '@graphile-contrib/pg-operation-errors'

export default {
  extends: [PostGraphileAmberPreset],
  plugins: [OperationErrorsPlugin({ sqlstates: ['P0001'] })],
  pgServices: [
    makePgService({
      connectionString: process.env.DATABASE_URL,
      schemas: ['app']
    })
  ]
}
```

`OperationErrorsPlugin` takes three options:

- `sqlstates` (required) — the SQLSTATEs whose errors a mutation answers as a
  value of its result instead of failing the request. A trailing `*` stands for
  the rest of the code, so `P0*` is a class.
- `codes` (optional) — the refusals each mutation publishes, by the mutation's
  field name: of the errors its function may raise under a listed SQLSTATE, only
  one whose code a pattern here matches is a member of its result; any other
  fails the request as it did. In a pattern `*` stands for any run of
  characters (`USER.CHANGE_USERNAME.*`). A key that names no mutation, and a
  pattern that matches no error of its mutation, fail the build: what they named
  is gone. Left out, every mutation publishes every such error.
- `failOnUnread` (optional) — fail the build when the errors of a published
  mutation's function could not all be read (dynamic SQL, a code that is not a
  literal): its result would be short of a member. Off unless set.

Every mutation the plugin answers publishes the union `<Field>Result`: its
`<Field>Payload` and one object type per published code whose function may raise
it. A code is one object type, the same for every mutation that lists it, named
from the code (`USER.CHANGE_USERNAME.USERNAME_TAKEN` becomes
`UserChangeUsernameUsernameTakenError`) and implementing the interface
`OperationError`:

- `errorCode: String!` is the code;
- every key of the code's `DETAIL` is a nullable field of the same name, typed
  `String`, `Int`, `Boolean` or the schema's uuid scalar where the value's type
  is read from the body, and `JSON` otherwise;
- a code whose `DETAIL` is not built from literal keys also carries
  `detail: JSON`, everything it was raised with.

An error the mutation does not publish, an error of a SQLSTATE that is not
listed, and a native constraint error (which carries no code of the convention)
fail the request as before. The refused call's writes are rolled back either
way.

## The convention

The plugin reads a domain refusal only; a native constraint error carries no
machine code and is not listed. A refusal is:

- `RAISE EXCEPTION 'CODE'` (optionally `USING ERRCODE = '…'` and
  `USING DETAIL = …`), `RAISE EXCEPTION USING MESSAGE = 'CODE'`, or a call to
  the helper `public.raise_exception('CODE' [, DETAIL])`, which is expected to
  raise with that message and detail;
- its code is a machine code: upper-case segments joined by dots, matching
  `[A-Z][A-Z0-9_]*(\.[A-Z0-9_]+)+` — for example
  `USER.CHANGE_USERNAME.USERNAME_TAKEN`;
- its SQLSTATE is the one it names, or `P0001` when it names none;
- its `DETAIL` is `jsonb_build_object('key', value, …)::text`, optionally
  inside `jsonb_strip_nulls`; the keys become the error type's fields. A
  `DETAIL` built any other way is published as `JSON`.

The analysis follows what a function reaches: the functions it calls, the views
and tables it reads (their definitions, policies, defaults and checks), and the
triggers and cascades of the tables it writes. What a handler keeps — in a form
the analysis reads — is taken off the list:

- no bare `RAISE` anywhere in the handler keeps everything it catches;
- `IF SQLERRM <> 'CODE' THEN RAISE; END IF;` and
  `IF SQLERRM NOT IN ('A', 'B') THEN RAISE; END IF;` keep the named codes;
- `IF SQLERRM = 'CODE' THEN … END IF; RAISE;`, the branch ending in its own
  `RAISE` or a `RETURN`, keeps the named code.

The answer is "may raise", never "will raise": a call is followed whether or not
its branch runs.

## Reporting

`operationErrorsReportingPreset` wraps a preset and hands the build's report to
a callback once per build. The report is one entry per mutation with the codes
it publishes, the codes its function may raise and it does not publish, and what
the reading could not follow:

```ts
import { makeSchema } from 'postgraphile'
import {
  operationErrorsReportingPreset,
  type MutationErrorsReport
} from '@graphile-contrib/pg-operation-errors'

let report: readonly MutationErrorsReport[] = []
await makeSchema(operationErrorsReportingPreset(preset, (received) => (report = received)))
```

## What is not read

- Only `sql` and `plpgsql` bodies are read; a routine in another language has no
  body to parse.
- Dynamic SQL, a code that is not a literal, a `DETAIL` whose keys are not
  literals, and a body the parser refuses are named in `unread` rather than
  silently dropped. `failOnUnread` turns any of them into a build failure.
- The catalog is read in one transaction with an empty `search_path`, as the
  role the schema is built under, so every name the server prints is qualified.

## Tests

- `yarn test` runs the analysis on functions written for the test; it needs no
  database.
- `yarn test:lab` creates and drops its own database, builds a schema against
  it, and runs a fixture door every way the plugin tells apart. It needs a
  superuser connection (`PGHOST`, `PGPORT`, `PGUSER`) and is not part of
  `yarn test`: a job without a server would otherwise report a skipped test,
  which is not a green result. CI runs it against every supported PostgreSQL
  major.

## License

MIT.
