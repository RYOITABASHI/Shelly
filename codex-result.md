# Council executor removal

`article-delivery` is the sole registered managed service. The retired ID receives the standard unknown-service refusal from service control and residency reads. Native decoding skips valid stored grants for the retired ID and preserves grants for registered targets. Service audit builders continue to validate against the live registry.

## Files changed

- `README.md` and `README.ja.md` update the supported service in both Status tables.
- `lib/mcp-service-control.ts` narrows service IDs and always-allow targets.
- `scripts/shelly-mcp-server.js` narrows both MCP tool schemas and the residency reader.
- `modules/terminal-emulator/android/src/main/assets/shelly-mcp-server.js` mirrors the server script byte for byte.
- `__tests__/mcp-service-control.test.ts` pins the remaining registry and MCP schema.
- `__tests__/mcp-service-control-op.test.ts` checks the unknown-service response and uses the production argument type.
- `__tests__/mcp-always-allow.test.ts` checks that the retired target normalizes to null and cannot match.
- `__tests__/mcp-read-residency.test.ts` keeps ledger coverage on delivery and checks refusal of the retired ID.
- `__tests__/residency-judge.test.ts` uses delivery in generic judge payloads.
- `__tests__/fixtures/mcp-service-control-ladder-cases.json` removes retired binds, retains ladder coverage on delivery, and adds the retired-ID refusal for RN and Kotlin.

Under `modules/terminal-emulator/android/src/main/java/expo/modules/terminalemulator/`:

- `ManagedServices.kt` removes the registry entry, dedicated external-spec reader, and its persisted script field.
- `ManagedServiceSupervisor.kt` removes the dedicated resolver, recovery, and orphan handling.
- `TerminalSessionService.kt` removes the retired service's startup adoption hook.
- `ServiceControlDecision.kt` restricts the native ID list to delivery.
- `McpAlwaysAllowStore.kt` narrows active targets and skips valid retired grants when decoding signed state.
- `IngressAuditWriter.kt` updates the spec audit documentation after removal of the dedicated reader.

Under `modules/terminal-emulator/android/src/test/java/expo/modules/terminalemulator/`:

- `ExecutorExternalSpecTest.kt` is deleted with its dedicated parser.
- `ManagedServicesTest.kt` pins the remaining registry, preserves supervisor coverage, and checks rejection of retired audit IDs.
- `ServiceControlDecisionTest.kt` compares the retired ID with another unregistered ID.
- `McpAlwaysAllowStoreTest.kt` verifies that a mixed store keeps the delivery grant.
- `ResidencyLedgerCoreTest.kt` uses delivery for valid samples and checks rejection of the retired audit ID.

## Verification

```sh
NODE_OPTIONS=--max-old-space-size=4096 ./node_modules/.bin/jest --config jest.config.cjs --runInBand __tests__/mcp-service-control.test.ts __tests__/mcp-service-control-op.test.ts __tests__/mcp-always-allow.test.ts __tests__/mcp-read-residency.test.ts __tests__/mcp-service-control-native-parity.test.ts __tests__/residency-judge.test.ts
npx tsc --noEmit
cmp scripts/shelly-mcp-server.js modules/terminal-emulator/android/src/main/assets/shelly-mcp-server.js
node --check scripts/shelly-mcp-server.js
git diff --check origin/main
```

- Focused Jest passed all 6 suites and 183 tests, including all three requested suites.
- Typecheck, byte comparison, JavaScript syntax check, and diff whitespace check passed.
- Direct comparison with the starting `origin/main` confirmed identical delivery spec bytes, bind vectors, and existing named delivery ladder cases.
- Kotlin compilation and tests are CI-only because the local environment has no JDK.

### Baseline comparison

The baseline sources came from an unmodified archive of `origin/main` at `6afe01b9a1e6e3bc6f9c677b02124ec1bd462804`, also the starting HEAD of this worktree. Both runs used the same installed dependencies. The first full baseline Jest attempt was killed with exit 137 before totals. The supplied full-suite baseline was 4 failing suites and 41 failing tests. The narrower comparison used these 36 affected and dependent suites in both trees.

```sh
rg -l 'shelly-mcp-server|mcp-service-control|ManagedServices\.kt|ManagedServiceSupervisor\.kt|McpAlwaysAllowStore\.kt|IngressAuditWriter\.kt' __tests__ --glob '*.test.*' | sort > /tmp/shelly-council-suites
printf '%s\n' __tests__/residency-judge.test.ts >> /tmp/shelly-council-suites
NODE_OPTIONS=--max-old-space-size=4096 ./node_modules/.bin/jest --config jest.config.cjs --runInBand --runTestsByPath --json --outputFile=/tmp/shelly-baseline-affected.json $(cat /tmp/shelly-council-suites)
NODE_OPTIONS=--max-old-space-size=4096 ./node_modules/.bin/jest --config jest.config.cjs --runInBand --runTestsByPath --json --outputFile=/tmp/shelly-council-affected.json $(cat /tmp/shelly-council-suites)
```

The first Jest command ran from the baseline snapshot and the second from the worktree.

| Run | Suites passed | Suites failed | Tests passed | Tests failed |
| --- | ---: | ---: | ---: | ---: |
| Unmodified main | 30 | 6 | 1,368 | 10 |
| Removal | 30 | 6 | 1,369 | 10 |

The failing suite names and failing test names matched exactly. The matched failures were in `mcp-server-protocol` (two startup timeouts; a direct loopback bind also returned EPERM), `mcp-direct-read` (one empty subprocess result), `mcp-draft-read` (one `mkfifo` EPERM), `mcp-agent-audit-fallback` (five subprocess cases), and `mcp-raw-tool-native` (one bundled helper case). The sixth suite, `stream-feed-isolation`, could not begin because `spawnSync git` returned EPERM in both runs. Jest printed the totals but its optional JSON reporter failed on a circular error object in both runs. I compared the failure names in the text logs at `/tmp/shelly-baseline-affected.log` and `/tmp/shelly-council-affected.log`.


## Deliberately untouched

- The delivery registry spec, delivery scripts and configuration, and validation for other audit kinds retain their existing behavior.
- The shared `claude_exec` and `codex_exec` launchers, `LibExtractor`, and `HomeInitializer` serve other features.
- Council facade code and device residue are outside the registration removal.
- Historical documentation stays in place. This removal adds no deferred work.

## Worktree state

The branch advanced externally to `8643a1a` while verification ran. It contains the 22 implementation and test file changes above. I did not commit, push, or rewrite branch history. This report and the restored dependency symlink are untracked.
