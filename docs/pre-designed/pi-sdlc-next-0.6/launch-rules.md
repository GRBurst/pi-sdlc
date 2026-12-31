# What every run on this repository should know

- Tests: `node --test --experimental-strip-types packages/pi-sdlc/test/*.test.ts` in the worktree's root, about 6
  minutes. The glob matters: without it the files of test support are counted as tests. One file alone while you work.
- `.pi-sdlc/checks.json` names the fast part as the suite check: all test files but the ten slowest. A slice that changes
  what one of those ten tests names that file in its own `check`.
- Nix checks: `nix build --no-link .#checks.x86_64-linux.<name>`; `git add` new files first, or nix does not see them.
  If the cache directory of nix is denied, set `XDG_CACHE_HOME` to a git-ignored directory in the repository.
- `packages/pi-sdlc/src/core` is pure: no clock, no node, pi or pew imports. Effects are in `src/adapter`.
- What pew really does stands in `docs/runtime-facts.md`. The fakes in `test/support` have hidden real behaviour
  before; `checks/real-pew` runs whole runs under the real pi and pew.
- A new rule about a whole run gets a law in `test/support/ac4-properties.ts` and a planted fault that it catches.
- A plant in `checks/default.nix` changes a source line with sed. If you change such a line, change the plant, and see
  the planted check fail.
- Text that a model wrote goes into Markdown only through `core/text.ts`.
- Comments and documents: simple English, short. No ids of a plan or a design in code comments.
- Never end a process by name (`pkill`, `killall`), nor a parent process: the run lives in one of them.
- The version number is changed only by the owner's release.
