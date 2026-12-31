# Testing Strategy

Testing is split into two layers: automated unit/contract tests that run without AWS access, and a manual integration suite executed explicitly against a live S3 bucket.

## Unit and Contract Tests

- **Runner & discovery**: Jest is configured in `package.json` with `testMatch: ["**/test/**/*.test.js"]` and collects coverage exclusively from `s3.js` and `config.js`.
- **Scope**: Tests mock AWS SDK v3 `S3Client` commands to verify constructor credential/option contracts, dual Promise and legacy callback parity across all four async methods, non-function callback handling without unhandled rejections, single-invocation callback error behavior, retry/non-retry classification, abort-during-delay behavior in multipart retries, `SIZE_MISMATCH` handling, swallowed abort errors, key matching/placeholder skipping, `ListObjectsV2` pagination with empty truncated pages, and barrier-synchronized concurrent single + multipart execution.
- **Hygiene**: Tests must exit cleanly with zero dangling timers and zero `unhandledRejection` warnings, and must never invoke live AWS endpoints.

## Syntax Checking and CI Invariants

- **One file per `node --check` call**: Passing multiple file paths to `node --check` validates only the first file and silently ignores all subsequent arguments (Node treats them as script positional arguments). CI workflows must invoke `node --check` separately for `s3.js`, `config.js`, and `test/integration.js`.
- **Node version parity**: The CI test matrix targets Node.js `24.x`, matching `engines.node` (`>=24.0.0`) in `package.json`.

## Manual S3 Integration Suite

- **Explicit opt-in only**: `test/integration.js` intentionally does not match Jest's `*.test.js` pattern and is never executed automatically on push or pull request. It runs only via `npm run test:integration` (or manual workflow dispatch).
- **Run isolation**: Every write operation places temporary fixtures and copied outputs beneath a unique per-run prefix (`s3-copier-integration-test/<run-id>/`) guarded by key-ownership checks (`assertOwnedKey`) so pre-existing bucket objects are never overwritten or deleted.
- **Coverage**: In addition to list operations and error handling, the suite exercises special-character keys (spaces, `#`, `+`), exact key copy versus sibling-prefix isolation, omitted `Size` auto-`HeadObject` in `copySingle()`, and legacy callback invocations for `list()`, `copySingle()`, and `copy()` (verifying `undefined` return values).
- **Guaranteed cleanup**: Cleanup executes inside a `finally` block and deletes only keys recorded as created by the current run, even if an earlier test fails.
- **IAM policy note**: AWS authorizes `HeadObject` with `s3:GetObject` (there is no `s3:GetObjectMetadata` IAM action). Full copy tests also require `s3:ListBucket`, `s3:PutObject`, `s3:DeleteObject` (for fixture cleanup), and `s3:AbortMultipartUpload` (for failed multipart cleanup).
