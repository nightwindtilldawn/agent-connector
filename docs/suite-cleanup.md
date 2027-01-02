# Running tests and checking cleanup

Use `npm test` for the full suite. For a focused run use, for example,
`node test/run.ts --test test/antigravity-cli.test.ts test/engine-start.test.ts`.
Local and hosted tests still use the same Node discovery glob. A bare `node --test`
bypasses the suite wrapper. Experiments that have their own commands stay separate.

## Boundaries

- Each run or shard has its own temporary root. TEMP, TMP and TMPDIR point to a new
  child directory. The runner counts entries left there when Node exits, even on
  failure. Some interrupted tests intentionally leave files to their parent.
  The parent verifies the original directory identity before cleanup, retries
  transient locks and fails if cleanup cannot finish. It never scans the user's
  other temporary directories. The count covers top-level entries only.
- On Windows x64 the runner joins a private kill-on-close job before it starts
  Node. A process left alive after three seconds of shutdown fails the run.
  The job closes over its descendants, including detached children. No other
  process is selected by executable name or PID. This also bounds accidental
  orphans from a crashed test worker. An interruption (including Ctrl+C) of the outer runner can
  still leave its temporary root behind.
- This is a lifetime check, not a sandbox. Tests still have to select synthetic
  clients, independent homes and disposable ledgers. Files outside the run's
  temporary directory, a separate system service or an already running process
  cannot be accounted for by the wrapper.

## Launch review

The suite launches Node engines, development and deployment commands, Git and
Windows utilities, scripted compilers and native stand-ins. Direct shell and
child-process calls, C# process creation and the engines' own startup paths
need review together. Most calls inherit a console or use hidden child windows.
The login branch in grok-loopback.cs deliberately requests a new console.

The Muse onboarding fixture adds a hidden-console flag to its private child
environment. It verifies a console exists, all three handles are interactive
and the window is invisible. Both cancellation and success must work.
The installed client's environment is built from an allowlist and does not
inherit that flag. Owner sign-in keeps its confirmation and visible console.
Do not test a real account to verify this behavior.

Grok's offline AppContainer launcher has been removed from the engine, API list
and Settings. The test fixture for containment, failure recovery and billing
refusal lives with the historical experiment. The Windows isolation code is
still needed for offline installation checks. The native launcher and Trusted
Local continue to share a slot and the existing Grok integration identity.
