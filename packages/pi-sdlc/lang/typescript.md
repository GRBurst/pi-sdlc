# TypeScript guide

- Types: keep the compiler's strict settings on. Model states as discriminated unions and branded value types; parse untrusted JSON and `null`/`undefined` at the boundary with a schema parser. Return a `Result`-style union for recoverable failures instead of throwing. Narrow unions exhaustively with a `never` check. Avoid `any`, `as` casts, non-null `!` and `@ts-ignore`/`@ts-expect-error`.
- Tests: use the project's runner. A red test must fail on an assertion, not on a type or import error: declare the new export first. For pure transforms, parsers and reducers prefer property tests with the library the project already has; bound the run count and fix the seed.
- Run order: the inner loop is one test file or one test name; then the full suite plus the type check (`tsc --noEmit` or the project's script); then build, lint and format check.
- Format and lint: run the project's own commands (for example its lint and format scripts in `package.json`), never a tool it does not configure.
- Pitfalls: ESM imports need the extension the project uses (`.js` or `.ts`). Path aliases in `tsconfig` may not apply at test time. Barrel files (`index.ts`) hide the real callers, so search for them with `grep`. Do not mutate arrays or objects in place in core modules; use `readonly` types and copies. Do not weaken a test (skip, loosen, delete) to get green.
