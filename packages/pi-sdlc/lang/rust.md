# Rust guide

- Types: model states as enums and validated newtypes; parse input at the boundary with `TryFrom`. Return `Result<T, DomainError>` for recoverable failures; merge coupled `Option` fields into one enum. Match closed enums exhaustively, no `_ =>` catch-all. No `unwrap`/`expect` in production code except a proven invariant.
- Tests: put unit tests beside the code (`#[cfg(test)]`), integration tests under `tests/`. A red test must fail on an assertion, not on a compile error: stub the new signature first. Use a property-testing crate the project already depends on for parsers, serializers and state machines; bound case counts and keep seeds deterministic.
- Run order: the inner loop is one test by filter, for example `cargo test -p <crate> <filter>`; then the whole crate with all targets; then the workspace.
- Format and lint: run the project's own commands, usually `cargo fmt --check` and `cargo clippy --all-targets -- -D warnings`. Do not add `#[allow]` to silence a warning without a reason in a comment.
- Pitfalls: code behind inactive `#[cfg(feature = "...")]` or `#[cfg(test)]` is not compiled by default, so build it with the right features before trusting a green run. Macro-generated names do not show up in text search. Check cancellation safety across `.await` points and borrows across module splits. A new file needs its `mod` line.
