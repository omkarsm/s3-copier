# Architecture and API Design

`s3-copier` provides a single `S3Copier` class built on AWS SDK v3 (`@aws-sdk/client-s3`) for copying single objects, directory prefixes, and entire buckets between Amazon S3 locations. The module preserves full backward compatibility with callback-based callers while exposing native Promise and `async/await` interfaces.

## Runtime and Dependency Model

- **Runtime requirement**: Node.js `>=24.0.0`, enforced through `package.json` `engines.node` and mirrored in the CI test matrix.
- **Minimal runtime surface**: `@aws-sdk/client-s3` is the sole direct runtime dependency. Concurrency control uses a native Promise worker pool instead of the third-party `async` package.
- **Transitive XML parser removal**: Keeping `@aws-sdk/client-s3` and its `@aws-sdk/core` / `@aws-sdk/xml-builder` transitive dependencies current removes the legacy `fast-xml-parser` dependency from `@aws-sdk/xml-builder` (which depends only on `@smithy/types` and `tslib`), avoiding transitive XML parsing advisories.

## Constructor, Credentials, and Configuration Contracts

Defaults live in `config.js` (5 GB multipart threshold, 100 MB default part size, 10 concurrent parts, 40 concurrent single copies, 10 concurrent multipart copies, 3 retries, 2000 ms retry delay, 12-hour legacy `expires`, and `verbose: true`).

### Credential Resolution Precedence

The constructor builds an `S3Client` configuration without mutating the caller's `awsConfig` object (using shallow rest copying and deep-cloning `config.limit`) and strips the deprecated v2 `apiVersion` option:

1. **Explicit AWS SDK v3 `credentials`**: Passed through unchanged (supports static objects and provider functions).
2. **Legacy v1/v2 keys**: When `credentials` is absent and both `accessKeyId` and `secretAccessKey` are provided, they are mapped into `clientConfig.credentials`, preserving `sessionToken` when present.
3. **Default credential provider chain**: When neither is supplied (for example, a region-only config), `credentials` is omitted so AWS SDK v3 resolves credentials from the environment, shared config, or IAM role.

Other SDK v3 client options such as `endpoint` and `forcePathStyle` pass through directly.

### Option Handling and Validation Invariants

- Non-object `options` values (`null`, arrays, primitives) are ignored and defaults apply.
- Invalid `awsConfig` values (missing, `null`, array, or non-object) throw `'Please specify an aws config'`.
- Nullish coalescing (`??`) preserves intentional `0` values for `RetryCount` and `RetryDelay`, and `Verbose` checks for `!== undefined` so `false` overrides the `true` default.
- `PartSize` must be a finite positive number; `RetryCount` and `RetryDelay` must be finite non-negative numbers.
- `ExpireDuration` is retained only for backward compatibility and is deprecated. Multipart copies do not set synthetic `Expires` headers on destination objects; incomplete multipart upload expiration should be managed via S3 bucket lifecycle rules.
- **Known constraint on concurrency options**: `PartConcurrency`, `SingleConcurrency`, and `MultipartConcurrency` are not currently validated in the constructor. Inside `parallelLimit`, numeric `0` and negative values clamp to `1`, whereas a non-numeric string evaluates to `NaN` in `Math.max(1, Math.min(limit || 1, items.length))`, causing the worker loop to spawn zero workers and return an unpopulated results array without throwing.

## Dual Promise and Callback Dispatch

All four public async methods—`list()`, `copySingle()`, `copyMultipart()`, and `copy()`—wrap their implementation in an `async` function and delegate return handling to `invokeWithOptionalCallback(promise, callback)`. This guarantees identical validation, success payloads, and error objects across both API styles:

- **Omitted callback (`callback === undefined`)**: Returns the Promise directly.
- **Non-function callback (including `null`, strings, or numbers)**: Attaches a no-op `.catch(() => {})` to the underlying Promise to prevent `unhandledRejection` events, then synchronously throws `Error('Callback must be a function')`.
- **Function callback**: Uses two-argument `promise.then(result => callback(null, result), err => callback(err))` and returns `undefined`. Using two-argument `.then` rather than `.then(...).catch(...)` ensures an exception thrown by the caller's callback on success never triggers a second error invocation.

## Copy Semantics and Edge-Case Invariants

### Listing and Key Matching

- `list()` uses `ListObjectsV2` pagination with `ContinuationToken` / `NextContinuationToken` and tolerates pages where `IsTruncated` is `true` while `Contents` is empty or missing.
- `Prefix` may be omitted, `null`, `''`, or `'/'` to list the entire bucket.
- `copy()` filters listed results through `matchesSourceKey()`, which requires an exact match or a `'/'`-delimited descendant when `Source.Key` does not end in `'/'`. This prevents sibling-prefix collisions (for example, `dir/file` does not match `dir/file-extra`).
- Zero-byte directory placeholder objects whose resolved relative key is empty are skipped, as are entries whose resolved destination key is empty.
- Supplying `Destination.Key` when `Source.Key` matches multiple objects is rejected; callers must use `Destination.Prefix` for multi-object copies.
- `copy()` rejects empty arrays and invalid items (`null`, non-objects, empty `Destination.Key`, non-string `Destination.Prefix`).

### URI Encoding and Direct Copy Validation

- `encodeCopySource()` encodes the bucket name and each `'/'`-delimited key segment separately with `encodeURIComponent`, preserving `'/'` path separators while safely handling spaces, `#`, `+`, and other special characters.
- `copySingle()` and `copyMultipart()` share `validateDirectCopyParam()`, which rejects missing/invalid bucket or key fields, `Source.Key === '/'`, and negative, `NaN`, or non-finite `Size` values.
- When `Size` is omitted, both methods fetch it via `HeadObject`. `copyMultipart()` reuses that `HeadObject` response when building `CreateMultipartUpload` metadata so it avoids a duplicate request.

### Idempotency, Routing, and Concurrency

- Before copying, `isItemCopied()` performs `HeadObject` on the destination. A matching `ContentLength` skips the copy and returns a skip payload; 404/`NotFound`/`NoSuchKey` errors proceed with copying; all other errors propagate.
- `copy()` partitions matched objects at `config.limit.aws_size` (5 GB): smaller objects enter the single-copy queue and objects `>= 5 GB` enter the multipart queue. Both queues run concurrently under separate `parallelLimit` worker pools using `SingleConcurrency` and `MultipartConcurrency`.
- `parallelLimit` waits for all in-flight workers to settle before rejecting with the first encountered error, avoiding orphaned background promises.

### Multipart Copy, Metadata, and Failure Cleanup

- `copyMultipart()` requires `Size > 0` (empty files must use `copySingle()`), requires `PartSize >= 5 MB` when more than one part is needed, and enforces the AWS S3 limit of `10000` parts.
  - **Known trade-off / constraint**: Byte-range arrays (`partsArr` and `completeArr`) are currently populated before the `10000`-part check, which can allocate unnecessary memory for extreme `Size` / tiny `PartSize` combinations.
- Source metadata fields (`CacheControl`, `ContentDisposition`, `ContentEncoding`, `ContentLanguage`, `ContentType`, `Expires`, `Metadata`) are copied onto `CreateMultipartUpload` without synthesizing an `Expires` header.
- After both `CopyObject` and `CompleteMultipartUpload`, a destination `HeadObject` check verifies `ContentLength === Size`. Mismatches throw an error with `code = 'SIZE_MISMATCH'`.
- If part copy, completion, or final size verification fails, `copyMultipart()` sets a shared `aborted` flag, waits for in-flight workers to settle, and invokes `AbortMultipartUpload`. Errors from the abort call itself are logged and swallowed so the original failure is always rethrown.

### Retry Classification and Abort Checks

- `isRetryableError()` immediately fails (without retrying) on:
  - `code === 'SIZE_MISMATCH'`
  - Known non-retryable S3 error names/codes (`NoSuchKey`, `NoSuchBucket`, `AccessDenied`, `InvalidArgument`, `InvalidAccessKeyId`, `SignatureDoesNotMatch`, `EntityTooSmall`, `EntityTooLarge`, `NoSuchUpload`, `MalformedXML`, `PreconditionFailed`, `MethodNotAllowed`, `NotFound`)
  - Any HTTP `4xx` status code other than `408` (Request Timeout) and `429` (Too Many Requests)
- `uploadPartCopyWithRetry()` checks `shouldAbort()` both before scheduling a retry delay and immediately after the delay elapses, preventing aborted uploads from issuing new part copies.
