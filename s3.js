'use strict';

const {
	S3Client,
	ListObjectsV2Command,
	HeadObjectCommand,
	CopyObjectCommand,
	CreateMultipartUploadCommand,
	UploadPartCopyCommand,
	CompleteMultipartUploadCommand,
	AbortMultipartUploadCommand
} = require('@aws-sdk/client-s3');
const config = require('./config.js');

const MIN_MULTIPART_PART_SIZE = 5 * 1024 * 1024; // 5 MB AWS S3 minimum for non-last parts
const MAX_MULTIPART_PARTS = 10000;

const NON_RETRYABLE_ERROR_NAMES = new Set([
	'NoSuchKey',
	'NoSuchBucket',
	'AccessDenied',
	'InvalidArgument',
	'InvalidAccessKeyId',
	'SignatureDoesNotMatch',
	'EntityTooSmall',
	'EntityTooLarge',
	'NoSuchUpload',
	'MalformedXML',
	'PreconditionFailed',
	'MethodNotAllowed',
	'NotFound'
]);

const METADATA_FIELDS = [
	'CacheControl',
	'ContentDisposition',
	'ContentEncoding',
	'ContentLanguage',
	'ContentType',
	'Expires',
	'Metadata'
];

/**
 * S3Copier class for copying files and directories between S3 buckets
 * @class
 */
class S3Copier {
	/**
	 * Create an S3Copier instance
	 * @param {Object} awsConfig - AWS configuration object (passed through to S3Client)
	 * @param {string} [awsConfig.region] - AWS region (e.g., 'us-east-1')
	 * @param {string} [awsConfig.accessKeyId] - AWS access key ID (v1/v2 compatibility)
	 * @param {string} [awsConfig.secretAccessKey] - AWS secret access key (v1/v2 compatibility)
	 * @param {string} [awsConfig.sessionToken] - Optional AWS session token (v1/v2 compatibility)
	 * @param {Object|Function} [awsConfig.credentials] - AWS SDK v3 credentials or provider
	 * @param {Object} [options={}] - Optional configuration parameters
	 * @param {number} [options.PartSize] - Part size for multipart uploads (default: 100MB, min: 5MB for multi-part)
	 * @param {number} [options.PartConcurrency] - Number of parts to upload in parallel (default: 10)
	 * @param {number} [options.RetryCount] - Number of retry attempts after initial failure (default: 3)
	 * @param {number} [options.RetryDelay] - Delay in ms between retries (default: 2000)
	 * @param {number} [options.ExpireDuration] - Deprecated (S3 manages incomplete multipart upload expiry via bucket lifecycle rules)
	 * @param {number} [options.SingleConcurrency] - Concurrent single file operations (default: 40)
	 * @param {number} [options.MultipartConcurrency] - Concurrent multipart operations (default: 10)
	 * @param {boolean} [options.Verbose] - Enable verbose logging (default: true)
	 * @throws {Error} When awsConfig is not provided or options are invalid
	 */
	constructor(awsConfig, options = {}) {
		if (!awsConfig || typeof awsConfig !== 'object' || Array.isArray(awsConfig)) {
			throw new Error('Please specify an aws config');
		}

		this.limit = JSON.parse(JSON.stringify(config.limit));
		this.verbose = config.verbose;

		// Apply user options (using nullish coalescing so 0 values are respected)
		if (options && typeof options === 'object' && !Array.isArray(options)) {
			this.limit.part.max_size = options.PartSize ?? config.limit.part.max_size;
			this.limit.part.parallel = options.PartConcurrency ?? config.limit.part.parallel;
			this.limit.retry.count = options.RetryCount ?? config.limit.retry.count;
			this.limit.retry.timeout = options.RetryDelay ?? config.limit.retry.timeout;
			this.limit.expires = options.ExpireDuration ?? config.limit.expires;
			this.limit.parallel.single = options.SingleConcurrency ?? config.limit.parallel.single;
			this.limit.parallel.multipart = options.MultipartConcurrency ?? config.limit.parallel.multipart;
			this.verbose = options.Verbose !== undefined ? options.Verbose : config.verbose;
		}

		if (typeof this.limit.part.max_size !== 'number' || !Number.isFinite(this.limit.part.max_size) || this.limit.part.max_size <= 0) {
			throw new Error('Invalid PartSize option: must be a positive number');
		}

		if (typeof this.limit.retry.count !== 'number' || !Number.isFinite(this.limit.retry.count) || this.limit.retry.count < 0) {
			throw new Error('Invalid RetryCount option: must be a non-negative number');
		}

		if (typeof this.limit.retry.timeout !== 'number' || !Number.isFinite(this.limit.retry.timeout) || this.limit.retry.timeout < 0) {
			throw new Error('Invalid RetryDelay option: must be a non-negative number');
		}

		// Build S3Client config without mutating caller's awsConfig
		const {
			accessKeyId,
			secretAccessKey,
			sessionToken,
			apiVersion, // eslint-disable-line no-unused-vars
			...clientConfig
		} = awsConfig;

		// Preserve explicit v3 credentials, map legacy v1/v2 keys when both are provided,
		// otherwise let AWS SDK v3 use the default credential provider chain.
		if (!clientConfig.credentials && accessKeyId && secretAccessKey) {
			clientConfig.credentials = {
				accessKeyId,
				secretAccessKey
			};
			if (sessionToken) {
				clientConfig.credentials.sessionToken = sessionToken;
			}
		}

		this.s3Client = new S3Client(clientConfig);
	}

	/**
	 * Log messages if verbose mode is enabled
	 * @private
	 * @param {*} msg - Message to log
	 */
	log(msg) {
		if (this.verbose) {
			console.log(msg);
		}
	}

	/**
	 * Invoke an async promise with optional Node-style callback support (v1.x compatibility)
	 * @private
	 * @param {Promise<*>} promise - Promise to settle
	 * @param {Function} [callback] - Optional callback(err, result)
	 * @returns {Promise<*>|undefined} Promise when no callback is provided
	 */
	invokeWithOptionalCallback(promise, callback) {
		if (callback === undefined) {
			return promise;
		}
		if (typeof callback !== 'function') {
			// Prevent unhandled rejection when throwing synchronously on bad callback argument
			promise.catch(() => {});
			throw new Error('Callback must be a function');
		}
		// Use 2-argument .then so exceptions thrown by callback do not re-trigger callback(err)
		promise.then(
			result => callback(null, result),
			err => callback(err)
		);
		return undefined;
	}

	/**
	 * Encode an S3 CopySource string according to AWS S3 requirements
	 * @private
	 * @param {string} bucket - Source bucket name
	 * @param {string} key - Source object key
	 * @returns {string} URI-encoded CopySource preserving '/' path separators
	 */
	encodeCopySource(bucket, key) {
		const encodedKey = key.split('/').map(encodeURIComponent).join('/');
		return `${encodeURIComponent(bucket)}/${encodedKey}`;
	}

	/**
	 * Determine whether an error indicates a missing S3 object
	 * @private
	 * @param {Error} err - Error returned by S3Client
	 * @returns {boolean} True if error represents 404 / NotFound / NoSuchKey
	 */
	isNotFoundError(err) {
		if (!err) return false;
		const statusCode = err.$metadata && err.$metadata.httpStatusCode;
		return (
			statusCode === 404 ||
			err.name === 'NotFound' ||
			err.name === 'NoSuchKey' ||
			err.Code === 'NotFound' ||
			err.Code === 'NoSuchKey' ||
			err.message === 'NotFound'
		);
	}

	/**
	 * Determine whether an error should be retried
	 * @private
	 * @param {Error} err - Error thrown during an S3 operation
	 * @returns {boolean} True if operation should be retried
	 */
	isRetryableError(err) {
		if (!err) return false;
		if (err.code === 'SIZE_MISMATCH') return false;
		if (NON_RETRYABLE_ERROR_NAMES.has(err.name) || NON_RETRYABLE_ERROR_NAMES.has(err.Code)) {
			return false;
		}
		const statusCode = err.$metadata && err.$metadata.httpStatusCode;
		if (typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500 && statusCode !== 408 && statusCode !== 429) {
			return false;
		}
		return true;
	}

	/**
	 * Validate data type and constraints
	 * @private
	 * @param {*} data - Data to validate
	 * @param {string} type - Expected type
	 * @param {boolean} checkLength - Whether to check length > 0
	 * @returns {boolean} True if valid
	 */
	isDataValid(data, type, checkLength) {
		if (data == null) return false;
		if (type != null && typeof data !== type) return false;
		if (type === 'object' && checkLength === true) {
			if (!Array.isArray(data)) return false;
		}
		if (checkLength != null && checkLength && data.length === 0) {
			return false;
		}
		return true;
	}

	/**
	 * Validate a single-object copy parameter (used by copySingle and copyMultipart)
	 * @private
	 * @param {Object} param - Copy parameters
	 */
	validateDirectCopyParam(param) {
		if (!this.isDataValid(param, 'object') || Array.isArray(param)) {
			throw new Error('Invalid copy param');
		}
		if (!this.isDataValid(param.Source, 'object') ||
		    !this.isDataValid(param.Destination, 'object') ||
		    !this.isDataValid(param.Source.Bucket, 'string', true) ||
		    !this.isDataValid(param.Source.Key, 'string', true) ||
		    param.Source.Key === '/' ||
		    !this.isDataValid(param.Destination.Bucket, 'string', true) ||
		    !this.isDataValid(param.Destination.Key, 'string', true)) {
			throw new Error('Invalid copy param');
		}
		if (param.Size !== undefined && (typeof param.Size !== 'number' || !Number.isFinite(param.Size) || param.Size < 0)) {
			throw new Error('Invalid copy param: Size must be a non-negative number');
		}
	}

	/**
	 * Validate a copy() item specification
	 * @private
	 * @param {Object} item - Copy specification
	 */
	validateCopyItem(item) {
		if (!this.isDataValid(item, 'object') || Array.isArray(item)) {
			throw new Error('Invalid copy param');
		}
		if (!this.isDataValid(item.Source, 'object') ||
		    !this.isDataValid(item.Destination, 'object') ||
		    !this.isDataValid(item.Source.Bucket, 'string', true) ||
		    !this.isDataValid(item.Source.Key, 'string', true) ||
		    !this.isDataValid(item.Destination.Bucket, 'string', true)) {
			throw new Error('Invalid copy param');
		}
		if (item.Destination.Key !== undefined && !this.isDataValid(item.Destination.Key, 'string', true)) {
			throw new Error('Invalid copy param: Destination.Key must be a non-empty string');
		}
		if (item.Destination.Prefix !== undefined && typeof item.Destination.Prefix !== 'string') {
			throw new Error('Invalid copy param: Destination.Prefix must be a string');
		}
	}

	/**
	 * Format duration in HH:MM:SS.ms format
	 * @param {number} start - Start timestamp in milliseconds
	 * @param {number} stop - Stop timestamp in milliseconds
	 * @returns {string} Formatted duration string
	 */
	getFormattedDuration(start, stop) {
		const diff = parseInt((stop - start) / 1000, 10);
		const hh = '' + parseInt(diff / 3600, 10);
		const mm = '' + (parseInt(diff / 60, 10) % 60);
		const ss = '' + parseInt(diff % 60, 10);
		const ms = '' + parseInt((stop - start) % 1000, 10);
		return (hh.length > 1 ? hh : '0' + hh) + ':' +
		       (mm.length > 1 ? mm : '0' + mm) + ':' +
		       (ss.length > 1 ? ss : '0' + ss) + '.' + ms;
	}

	/**
	 * Fetch HeadObject metadata for an S3 object
	 * @private
	 * @param {string} bucket - Bucket name
	 * @param {string} key - Object key
	 * @returns {Promise<Object>} HeadObject response
	 */
	async headObject(bucket, key) {
		const command = new HeadObjectCommand({
			Bucket: bucket,
			Key: key
		});
		return this.s3Client.send(command);
	}

	/**
	 * Check if an item has already been copied
	 * @private
	 * @param {Object} cmParam - Copy parameters with Source, Destination, and Size
	 * @returns {Promise<Object|null>} Object with message if already copied, null otherwise
	 */
	async isItemCopied(cmParam) {
		try {
			const mhoData = await this.headObject(cmParam.Destination.Bucket, cmParam.Destination.Key);

			if (mhoData && mhoData.ContentLength === cmParam.Size) {
				return {
					message: 'Data is already copied',
					data: cmParam
				};
			}
			return null;
		} catch (err) {
			if (this.isNotFoundError(err)) {
				return null;
			}
			throw err;
		}
	}

	/**
	 * Get destination key path from source path
	 * @private
	 * @param {string} srcPath - Source path
	 * @param {string} keyPath - Key path
	 * @returns {string} Formatted key path
	 */
	getKeyPath(srcPath, keyPath) {
		if (srcPath === '/' || srcPath === '') {
			return keyPath;
		}
		const folders = srcPath.split('/');
		return folders[folders.length - 1] + keyPath.substr(srcPath.length);
	}

	/**
	 * Determine whether a listed object key strictly matches the requested source key/prefix
	 * @private
	 * @param {string} sourceKey - Requested Source.Key
	 * @param {string} objectKey - Listed S3 object key
	 * @returns {boolean} True if object should be copied
	 */
	matchesSourceKey(sourceKey, objectKey) {
		if (sourceKey === '/' || sourceKey.endsWith('/')) {
			return true;
		}
		return objectKey === sourceKey || objectKey.startsWith(sourceKey + '/');
	}

	/**
	 * List all objects in an S3 bucket with given prefix
	 * Supports both Promise and legacy v1.x callback APIs
	 * @param {Object} lParam - List parameters
	 * @param {string} lParam.Bucket - S3 bucket name
	 * @param {string} [lParam.Prefix] - Object key prefix (optional, defaults to root)
	 * @param {Function} [callback] - Optional callback(err, objects) for backward compatibility
	 * @returns {Promise<Array>|undefined} Array of S3 objects (when no callback is provided)
	 * @throws {Error} When parameters are invalid
	 */
	list(lParam, callback) {
		const executeAsync = async () => {
			if (!this.isDataValid(lParam, 'object') || Array.isArray(lParam)) {
				throw new Error('Invalid list param');
			}
			if (!this.isDataValid(lParam.Bucket, 'string', true)) {
				throw new Error('Invalid list param: Bucket is required');
			}
			if (lParam.Prefix != null && typeof lParam.Prefix !== 'string') {
				throw new Error('Invalid list param: Prefix must be a string');
			}

			// Prefix is optional - can be undefined, null, empty string, or '/'
			let prefix = '';
			if (lParam.Prefix != null) {
				prefix = lParam.Prefix === '/' ? '' : lParam.Prefix;
			}
			const finalSet = [];
			let continuationToken;

			do {
				const params = {
					Bucket: lParam.Bucket,
					Prefix: prefix
				};
				if (continuationToken) {
					params.ContinuationToken = continuationToken;
				}

				const command = new ListObjectsV2Command(params);
				const data = await this.s3Client.send(command);

				if (data.Contents && data.Contents.length) {
					finalSet.push(...data.Contents);
				}

				continuationToken = data.IsTruncated && data.NextContinuationToken
					? data.NextContinuationToken
					: null;
			} while (continuationToken);

			return finalSet;
		};

		return this.invokeWithOptionalCallback(executeAsync(), callback);
	}

	async copySingleWithRetry(csParam, attempt = 0) {
		try {
			this.log('Started copying : ' + csParam.Source.Key);

			const copyCommand = new CopyObjectCommand({
				Bucket: csParam.Destination.Bucket,
				CopySource: this.encodeCopySource(csParam.Source.Bucket, csParam.Source.Key),
				Key: csParam.Destination.Key
			});

			const coData = await this.s3Client.send(copyCommand);

			// Validate the copy
			const hoData = await this.headObject(csParam.Destination.Bucket, csParam.Destination.Key);

			if (hoData.ContentLength !== csParam.Size) {
				const sizeError = new Error(`Size does not match. Expected: ${csParam.Size}, Actual: ${hoData.ContentLength}`);
				sizeError.code = 'SIZE_MISMATCH';
				throw sizeError;
			}

			this.log('Copy complete : ' + csParam.Source.Key);
			return coData;
		} catch (err) {
			this.log('Copy failed ' + csParam.Destination.Key);
			this.log(err);

			if (attempt < this.limit.retry.count && this.isRetryableError(err)) {
				const nextAttempt = attempt + 1;
				this.log(`Retry ${nextAttempt}/${this.limit.retry.count}`);
				await new Promise(resolve => setTimeout(resolve, this.limit.retry.timeout));
				return this.copySingleWithRetry(csParam, nextAttempt);
			}
			throw err;
		}
	}

	/**
	 * Copy a single file (< 5GB) using standard S3 copyObject
	 * Supports both Promise and legacy v1.x callback APIs
	 * @param {Object} csParam - Copy parameters
	 * @param {Object} csParam.Source - Source bucket and key
	 * @param {Object} csParam.Destination - Destination bucket and key
	 * @param {number} [csParam.Size] - File size in bytes (fetched via HeadObject if omitted)
	 * @param {Function} [callback] - Optional callback(err, result) for backward compatibility
	 * @returns {Promise<Object>|undefined} Copy result (when no callback is provided)
	 */
	copySingle(csParam, callback) {
		const executeAsync = async () => {
			this.validateDirectCopyParam(csParam);

			let size = csParam.Size;
			if (size === undefined) {
				const sourceHead = await this.headObject(csParam.Source.Bucket, csParam.Source.Key);
				size = sourceHead.ContentLength;
			}

			const normalizedParam = { ...csParam, Size: size };
			const isCopied = await this.isItemCopied(normalizedParam);
			if (isCopied) {
				return isCopied;
			}
			return this.copySingleWithRetry(normalizedParam);
		};

		return this.invokeWithOptionalCallback(executeAsync(), callback);
	}

	async uploadPartCopyWithRetry(params, pNum, range, shouldAbort, attempt = 0) {
		try {
			const command = new UploadPartCopyCommand(params);
			const upcData = await this.s3Client.send(command);
			this.log(`Part ${pNum + 1} with range ${range} is copied.`);
			return upcData;
		} catch (err) {
			this.log(`Failed to upload part ${pNum + 1} with range ${range}`);
			this.log(err);

			if (!shouldAbort() && attempt < this.limit.retry.count && this.isRetryableError(err)) {
				const nextAttempt = attempt + 1;
				this.log(`Retry ${nextAttempt}/${this.limit.retry.count}`);
				await new Promise(resolve => setTimeout(resolve, this.limit.retry.timeout));
				if (shouldAbort()) {
					throw err;
				}
				return this.uploadPartCopyWithRetry(params, pNum, range, shouldAbort, nextAttempt);
			}
			throw err;
		}
	}

	/**
	 * Copy a large file (>= 5GB) using multipart upload
	 * Supports both Promise and legacy v1.x callback APIs
	 * @param {Object} cmParam - Copy parameters
	 * @param {Object} cmParam.Source - Source bucket and key
	 * @param {Object} cmParam.Destination - Destination bucket and key
	 * @param {number} [cmParam.Size] - File size in bytes (fetched via HeadObject if omitted)
	 * @param {Function} [callback] - Optional callback(err, result) for backward compatibility
	 * @returns {Promise<Object>|undefined} Copy result (when no callback is provided)
	 * @throws {Error} When file requires more than 10,000 parts or parameters are invalid
	 */
	copyMultipart(cmParam, callback) {
		const executeAsync = async () => {
			this.validateDirectCopyParam(cmParam);

			let sourceHead = null;
			let size = cmParam.Size;

			if (size === undefined) {
				sourceHead = await this.headObject(cmParam.Source.Bucket, cmParam.Source.Key);
				size = sourceHead.ContentLength;
			}

			if (typeof size !== 'number' || !Number.isFinite(size) || size <= 0) {
				throw new Error('Multipart copy requires Size > 0; use copySingle for empty files');
			}

			const normalizedParam = { ...cmParam, Size: size };
			const isCopied = await this.isItemCopied(normalizedParam);
			if (isCopied) {
				return isCopied;
			}

			const maxSize = this.limit.part.max_size;
			const partsArr = [];
			const completeArr = [];

			// Calculate byte ranges
			for (let i = 0; i < size;) {
				partsArr.push(i + '-' + (i + maxSize >= size ? size - 1 : i + maxSize - 1));
				i += maxSize;
				completeArr.push({});
			}

			if (partsArr.length > 1 && maxSize < MIN_MULTIPART_PART_SIZE) {
				throw new Error(`PartSize must be at least ${MIN_MULTIPART_PART_SIZE} bytes (5 MB) for multipart copy.`);
			}

			this.log(`${partsArr.length} parts with size ${maxSize} bytes are queued to upload`);

			if (partsArr.length > MAX_MULTIPART_PARTS) {
				throw new Error('Uploading of more than 10000 parts is not supported.');
			}

			// Fetch source object metadata so multipart copy preserves ContentType, Metadata, etc.
			if (!sourceHead) {
				sourceHead = await this.headObject(cmParam.Source.Bucket, cmParam.Source.Key);
			}

			this.log('Started copying : ' + cmParam.Source.Key);

			const createParams = {
				Bucket: cmParam.Destination.Bucket,
				Key: cmParam.Destination.Key
			};
			if (sourceHead && typeof sourceHead === 'object') {
				for (const field of METADATA_FIELDS) {
					if (sourceHead[field] !== undefined) {
						createParams[field] = sourceHead[field];
					}
				}
			}

			// Create multipart upload (do NOT set synthetic Expires header on the copied object)
			const createCommand = new CreateMultipartUploadCommand(createParams);
			const cmuData = await this.s3Client.send(createCommand);

			const count = { value: 0 };
			const startTime = Date.now();
			let aborted = false;
			const copySource = this.encodeCopySource(cmParam.Source.Bucket, cmParam.Source.Key);

			try {
				// Upload parts with concurrency control
				await this.parallelLimit(
					partsArr,
					this.limit.part.parallel,
					async (range, pNum) => {
						const uploadParams = {
							Bucket: cmParam.Destination.Bucket,
							Key: cmParam.Destination.Key,
							CopySource: copySource,
							CopySourceRange: 'bytes=' + range,
							PartNumber: pNum + 1,
							UploadId: cmuData.UploadId
						};

						let upcData;
						try {
							upcData = await this.uploadPartCopyWithRetry(
								uploadParams,
								pNum,
								range,
								() => aborted
							);
						} catch (partErr) {
							aborted = true;
							throw partErr;
						}

						this.log('Item Stats: ' + cmParam.Source.Bucket + '/' + cmParam.Source.Key);
						count.value++;
						this.log(`Upload percent: ${Math.round((count.value * 10000) / partsArr.length) / 100} || Time elapsed: ${this.getFormattedDuration(startTime, Date.now())}`);

						completeArr[pNum] = {
							ETag: upcData.CopyPartResult.ETag,
							PartNumber: pNum + 1
						};
					}
				);

				// Complete multipart upload
				const completeCommand = new CompleteMultipartUploadCommand({
					Bucket: cmParam.Destination.Bucket,
					Key: cmParam.Destination.Key,
					UploadId: cmuData.UploadId,
					MultipartUpload: {
						Parts: completeArr
					}
				});

				const cmpData = await this.s3Client.send(completeCommand);

				// Validate final file
				const hoData = await this.headObject(cmParam.Destination.Bucket, cmParam.Destination.Key);

				if (hoData.ContentLength !== size) {
					const sizeError = new Error(`Size does not match. Expected: ${size}, Actual: ${hoData.ContentLength}`);
					sizeError.code = 'SIZE_MISMATCH';
					throw sizeError;
				}

				return cmpData;
			} catch (err) {
				aborted = true;
				this.log(err);
				// Abort multipart upload on failure (all in-flight workers have settled)
				const abortCommand = new AbortMultipartUploadCommand({
					Bucket: cmParam.Destination.Bucket,
					Key: cmParam.Destination.Key,
					UploadId: cmuData.UploadId
				});
				try {
					await this.s3Client.send(abortCommand);
				} catch (amuErr) {
					this.log('Failed to abort multipart upload: ' + amuErr);
				}
				throw err;
			}
		};

		return this.invokeWithOptionalCallback(executeAsync(), callback);
	}

	/**
	 * Execute tasks in parallel with concurrency limit using a worker pool.
	 * Prevents unhandled rejections and waits for in-flight workers to settle before throwing.
	 * @private
	 * @param {Array} items - Items to process
	 * @param {number} limit - Maximum concurrent operations
	 * @param {Function} iteratorFn - Function to execute for each item
	 * @returns {Promise<Array>} Results from all operations in input order
	 */
	async parallelLimit(items, limit, iteratorFn) {
		if (!Array.isArray(items) || items.length === 0) {
			return [];
		}

		const concurrency = Math.max(1, Math.min(limit || 1, items.length));
		const results = new Array(items.length);
		let nextIndex = 0;
		let hasError = false;
		let firstError = null;

		const worker = async () => {
			while (!hasError) {
				const currentIndex = nextIndex++;
				if (currentIndex >= items.length) {
					return;
				}
				try {
					results[currentIndex] = await iteratorFn(items[currentIndex], currentIndex);
				} catch (err) {
					if (!hasError) {
						hasError = true;
						firstError = err;
					}
					return;
				}
			}
		};

		const workers = [];
		for (let i = 0; i < concurrency; i++) {
			workers.push(worker());
		}

		await Promise.all(workers);

		if (hasError) {
			throw firstError;
		}

		return results;
	}

	/**
	 * Copy files, directories, or entire buckets between S3 locations
	 * Supports both callback and Promise-based APIs for backward compatibility
	 * @param {Object|Array} cParam - Copy parameter(s). Can be single object or array of objects
	 * @param {Object} cParam.Source - Source configuration
	 * @param {string} cParam.Source.Bucket - Source bucket name
	 * @param {string} cParam.Source.Key - Source key or prefix (use '/' for entire bucket)
	 * @param {Object} cParam.Destination - Destination configuration
	 * @param {string} cParam.Destination.Bucket - Destination bucket name
	 * @param {string} [cParam.Destination.Prefix] - Destination prefix for multiple files
	 * @param {string} [cParam.Destination.Key] - Destination key for single file/rename
	 * @param {Function} [callback] - Optional callback function(err, result) for backward compatibility
	 * @returns {Promise<string>|undefined} Success message (when used without callback)
	 * @throws {Error} When parameters are invalid
	 */
	copy(cParam, callback) {
		const executeAsync = async () => {
			let copyArr = [];

			if (!this.isDataValid(cParam, 'object')) {
				throw new Error('Invalid copy param');
			}

			if (Array.isArray(cParam)) {
				if (cParam.length === 0) {
					throw new Error('Invalid copy param');
				}
				for (let i = 0; i < cParam.length; i++) {
					this.validateCopyItem(cParam[i]);
				}
				copyArr = cParam;
			} else {
				this.validateCopyItem(cParam);
				copyArr.push(cParam);
			}

			const copier = {
				multi_part: [],
				single: []
			};

			// List all source files
			for (const item of copyArr) {
				const lData = await this.list({
					Bucket: item.Source.Bucket,
					Prefix: item.Source.Key
				});

				const matchedItems = lData.filter(lItem => this.matchesSourceKey(item.Source.Key, lItem.Key));

				if (item.Destination.Key !== undefined && matchedItems.length > 1) {
					throw new Error('Destination.Key cannot be used when Source.Key matches multiple objects; use Destination.Prefix instead');
				}

				matchedItems.forEach(lItem => {
					let destKey;
					if (item.Destination.Key !== undefined) {
						destKey = item.Destination.Key;
					} else {
						const relativeKey = this.getKeyPath(item.Source.Key, lItem.Key);
						// Skip 0-byte directory placeholder objects that resolve to an empty key
						if (lItem.Key.endsWith('/') && lItem.Size === 0 && !relativeKey) {
							return;
						}
						destKey = (item.Destination.Prefix !== undefined ? item.Destination.Prefix : '') + relativeKey;
					}

					if (!destKey) {
						return;
					}

					const copyItem = {
						Source: {
							Bucket: item.Source.Bucket,
							Key: lItem.Key
						},
						Destination: {
							Bucket: item.Destination.Bucket,
							Key: destKey
						},
						Size: lItem.Size
					};

					if (lItem.Size >= config.limit.aws_size) {
						copier.multi_part.push(copyItem);
					} else {
						copier.single.push(copyItem);
					}
				});
			}

			this.log(`${copier.single.length + copier.multi_part.length} files are queued for copy`);

			// Validate that at least one file was found
			if (copier.single.length === 0 && copier.multi_part.length === 0) {
				throw new Error('No files found at source. Key does not exist or is empty.');
			}

			// Run single and multipart copy queues concurrently (matching v1.x behavior)
			const tasks = [];
			if (copier.single.length > 0) {
				tasks.push(
					this.parallelLimit(
						copier.single,
						this.limit.parallel.single,
						async (cpItem) => {
							const csData = await this.copySingle(cpItem);
							this.log(csData);
						}
					)
				);
			}
			if (copier.multi_part.length > 0) {
				tasks.push(
					this.parallelLimit(
						copier.multi_part,
						this.limit.parallel.multipart,
						async (cpItem) => {
							const cmData = await this.copyMultipart(cpItem);
							this.log(cmData);
						}
					)
				);
			}

			await Promise.all(tasks);

			return 'Copy operation is completed';
		};

		return this.invokeWithOptionalCallback(executeAsync(), callback);
	}
}

module.exports = S3Copier;
