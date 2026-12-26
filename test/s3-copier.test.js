'use strict';

// Mock AWS SDK before requiring S3Copier
const mockSend = jest.fn();
const mockS3Client = jest.fn(() => ({
	send: mockSend
}));

jest.mock('@aws-sdk/client-s3', () => ({
	S3Client: mockS3Client,
	ListObjectsV2Command: jest.fn((params) => ({ name: 'ListObjectsV2Command', params })),
	HeadObjectCommand: jest.fn((params) => ({ name: 'HeadObjectCommand', params })),
	CopyObjectCommand: jest.fn((params) => ({ name: 'CopyObjectCommand', params })),
	CreateMultipartUploadCommand: jest.fn((params) => ({ name: 'CreateMultipartUploadCommand', params })),
	UploadPartCopyCommand: jest.fn((params) => ({ name: 'UploadPartCopyCommand', params })),
	CompleteMultipartUploadCommand: jest.fn((params) => ({ name: 'CompleteMultipartUploadCommand', params })),
	AbortMultipartUploadCommand: jest.fn((params) => ({ name: 'AbortMultipartUploadCommand', params }))
}));

const S3Copier = require('../s3.js');

function notFoundError() {
	const err = new Error('NotFound');
	err.name = 'NotFound';
	err.$metadata = { httpStatusCode: 404 };
	return err;
}

describe('S3Copier', () => {
	let s3Copier;
	const awsConfig = {
		region: 'us-east-1',
		accessKeyId: 'test-key',
		secretAccessKey: 'test-secret'
	};

	beforeEach(() => {
		mockSend.mockReset();
		mockS3Client.mockClear();
	});

	describe('Constructor', () => {
		test('should create instance with valid legacy config', () => {
			s3Copier = new S3Copier(awsConfig);
			expect(s3Copier).toBeInstanceOf(S3Copier);
			expect(mockS3Client).toHaveBeenCalledWith({
				region: 'us-east-1',
				credentials: {
					accessKeyId: 'test-key',
					secretAccessKey: 'test-secret'
				}
			});
		});

		test('should preserve sessionToken for temporary credentials', () => {
			s3Copier = new S3Copier({
				region: 'us-west-2',
				accessKeyId: 'temp-key',
				secretAccessKey: 'temp-secret',
				sessionToken: 'temp-token'
			});
			expect(mockS3Client).toHaveBeenCalledWith({
				region: 'us-west-2',
				credentials: {
					accessKeyId: 'temp-key',
					secretAccessKey: 'temp-secret',
					sessionToken: 'temp-token'
				}
			});
		});

		test('should omit credentials to allow default AWS credential chain', () => {
			s3Copier = new S3Copier({ region: 'eu-west-1' });
			expect(mockS3Client).toHaveBeenCalledWith({ region: 'eu-west-1' });
		});

		test('should pass through v3 credentials and custom S3Client options without mutating input', () => {
			const v3Creds = { accessKeyId: 'v3-key', secretAccessKey: 'v3-secret' };
			const inputConfig = {
				region: 'us-east-1',
				endpoint: 'http://localhost:9000',
				forcePathStyle: true,
				credentials: v3Creds,
				apiVersion: '2006-03-01'
			};
			const snapshot = { ...inputConfig };

			s3Copier = new S3Copier(inputConfig);
			expect(mockS3Client).toHaveBeenCalledWith({
				region: 'us-east-1',
				endpoint: 'http://localhost:9000',
				forcePathStyle: true,
				credentials: v3Creds
			});
			expect(inputConfig).toEqual(snapshot);
		});

		test('should throw error without config or with invalid config', () => {
			expect(() => new S3Copier()).toThrow('Please specify an aws config');
			expect(() => new S3Copier(null)).toThrow('Please specify an aws config');
			expect(() => new S3Copier([])).toThrow('Please specify an aws config');
			expect(() => new S3Copier('invalid')).toThrow('Please specify an aws config');
		});

		test('should apply custom options including zero values', () => {
			const options = {
				PartSize: 1024 * 1024 * 50,
				PartConcurrency: 5,
				RetryCount: 0,
				RetryDelay: 0,
				SingleConcurrency: 20,
				MultipartConcurrency: 5,
				Verbose: false
			};
			s3Copier = new S3Copier(awsConfig, options);
			expect(s3Copier.limit.part.max_size).toBe(1024 * 1024 * 50);
			expect(s3Copier.limit.part.parallel).toBe(5);
			expect(s3Copier.limit.retry.count).toBe(0);
			expect(s3Copier.limit.retry.timeout).toBe(0);
			expect(s3Copier.limit.parallel.single).toBe(20);
			expect(s3Copier.limit.parallel.multipart).toBe(5);
			expect(s3Copier.verbose).toBe(false);
		});

		test('should reject invalid numeric options', () => {
			expect(() => new S3Copier(awsConfig, { PartSize: 0 })).toThrow('Invalid PartSize option');
			expect(() => new S3Copier(awsConfig, { PartSize: -1 })).toThrow('Invalid PartSize option');
			expect(() => new S3Copier(awsConfig, { PartSize: NaN })).toThrow('Invalid PartSize option');
			expect(() => new S3Copier(awsConfig, { PartSize: Infinity })).toThrow('Invalid PartSize option');
			expect(() => new S3Copier(awsConfig, { PartSize: '100' })).toThrow('Invalid PartSize option');
			expect(() => new S3Copier(awsConfig, { RetryCount: -1 })).toThrow('Invalid RetryCount option');
			expect(() => new S3Copier(awsConfig, { RetryCount: NaN })).toThrow('Invalid RetryCount option');
			expect(() => new S3Copier(awsConfig, { RetryCount: Infinity })).toThrow('Invalid RetryCount option');
			expect(() => new S3Copier(awsConfig, { RetryCount: '3' })).toThrow('Invalid RetryCount option');
			expect(() => new S3Copier(awsConfig, { RetryDelay: -5 })).toThrow('Invalid RetryDelay option');
			expect(() => new S3Copier(awsConfig, { RetryDelay: NaN })).toThrow('Invalid RetryDelay option');
			expect(() => new S3Copier(awsConfig, { RetryDelay: Infinity })).toThrow('Invalid RetryDelay option');
			expect(() => new S3Copier(awsConfig, { RetryDelay: '2000' })).toThrow('Invalid RetryDelay option');
		});

		test('should default Verbose to true and ignore non-object options', () => {
			const defaultCopier = new S3Copier(awsConfig);
			expect(defaultCopier.verbose).toBe(true);

			for (const badOpts of [null, [], 'invalid', 42]) {
				const instance = new S3Copier(awsConfig, badOpts);
				expect(instance.limit.part.max_size).toBe(1024 * 1024 * 100);
				expect(instance.limit.retry.count).toBe(3);
				expect(instance.limit.retry.timeout).toBe(2000);
				expect(instance.verbose).toBe(true);
			}
		});
	});

	describe('Helpers', () => {
		beforeEach(() => {
			s3Copier = new S3Copier(awsConfig, { Verbose: false });
		});

		test('isDataValid should validate null/undefined, types, arrays, and length', () => {
			expect(s3Copier.isDataValid(null)).toBe(false);
			expect(s3Copier.isDataValid(undefined)).toBe(false);
			expect(s3Copier.isDataValid('test', 'string')).toBe(true);
			expect(s3Copier.isDataValid(123, 'number')).toBe(true);
			expect(s3Copier.isDataValid({}, 'object')).toBe(true);
			expect(s3Copier.isDataValid('test', 'number')).toBe(false);
			expect(s3Copier.isDataValid([], 'object', true)).toBe(false);
			expect(s3Copier.isDataValid([1, 2], 'object', true)).toBe(true);
			expect(s3Copier.isDataValid('', 'string', true)).toBe(false);
			expect(s3Copier.isDataValid('test', 'string', true)).toBe(true);
		});

		test('encodeCopySource should encode special characters while preserving path separators', () => {
			expect(s3Copier.encodeCopySource('my-bucket', 'dir/my file+1%2#3?.txt'))
				.toBe('my-bucket/dir/my%20file%2B1%252%233%3F.txt');
		});

		test('getFormattedDuration should format hours, minutes, seconds', () => {
			expect(s3Copier.getFormattedDuration(1000000, 1065432)).toMatch(/^\d{2}:\d{2}:\d{2}\.\d+$/);
			const stop = (3 * 3600 + 25 * 60 + 45) * 1000 + 123;
			expect(s3Copier.getFormattedDuration(0, stop)).toBe('03:25:45.123');
		});

		test('getKeyPath should handle root and nested paths', () => {
			expect(s3Copier.getKeyPath('/', 'file.txt')).toBe('file.txt');
			expect(s3Copier.getKeyPath('', 'file.txt')).toBe('file.txt');
			expect(s3Copier.getKeyPath('foo/bar', 'foo/bar/file.txt')).toBe('bar/file.txt');
			expect(s3Copier.getKeyPath('foo/bar/', 'foo/bar/file.txt')).toBe('file.txt');
		});

		test('matchesSourceKey should prevent prefix over-matching', () => {
			expect(s3Copier.matchesSourceKey('/', 'anything.txt')).toBe(true);
			expect(s3Copier.matchesSourceKey('dir/', 'dir/a.txt')).toBe(true);
			expect(s3Copier.matchesSourceKey('file.txt', 'file.txt')).toBe(true);
			expect(s3Copier.matchesSourceKey('file.txt', 'file.txt.bak')).toBe(false);
			expect(s3Copier.matchesSourceKey('Bar/Foo', 'Bar/Foo/a.txt')).toBe(true);
			expect(s3Copier.matchesSourceKey('Bar/Foo', 'Bar/Foo2/a.txt')).toBe(false);
		});

		test('log should output via console.log only when verbose is true', () => {
			const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
			try {
				s3Copier.log('quiet-message');
				expect(logSpy).not.toHaveBeenCalled();

				const verboseCopier = new S3Copier(awsConfig, { Verbose: true });
				verboseCopier.log('loud-message');
				expect(logSpy).toHaveBeenCalledTimes(1);
				expect(logSpy).toHaveBeenCalledWith('loud-message');
			} finally {
				logSpy.mockRestore();
			}
		});

		test('isRetryableError should fast-fail generic 4xx except 408 and 429', () => {
			const makeHttpErr = (status, name = 'ServiceError') => {
				const err = new Error(`HTTP ${status}`);
				err.name = name;
				err.$metadata = { httpStatusCode: status };
				return err;
			};

			expect(s3Copier.isRetryableError(null)).toBe(false);
			expect(s3Copier.isRetryableError(makeHttpErr(400))).toBe(false);
			expect(s3Copier.isRetryableError(makeHttpErr(403))).toBe(false);
			expect(s3Copier.isRetryableError(makeHttpErr(412))).toBe(false);
			expect(s3Copier.isRetryableError(makeHttpErr(408))).toBe(true);
			expect(s3Copier.isRetryableError(makeHttpErr(429))).toBe(true);
			expect(s3Copier.isRetryableError(makeHttpErr(500))).toBe(true);
			expect(s3Copier.isRetryableError(makeHttpErr(503))).toBe(true);
			expect(s3Copier.isRetryableError(Object.assign(new Error('mismatch'), { code: 'SIZE_MISMATCH' }))).toBe(false);
		});

		test('validateDirectCopyParam should reject invalid Size values', () => {
			const base = {
				Source: { Bucket: 'src', Key: 'a.txt' },
				Destination: { Bucket: 'dest', Key: 'a.txt' }
			};
			for (const badSize of [-1, NaN, Infinity, '100', null]) {
				expect(() => s3Copier.validateDirectCopyParam({ ...base, Size: badSize }))
					.toThrow('Invalid copy param: Size must be a non-negative number');
			}
			expect(() => s3Copier.validateDirectCopyParam({ ...base, Size: 0 })).not.toThrow();
		});

		test('validateCopyItem should reject non-string Destination.Prefix', () => {
			for (const badPrefix of [123, null, {}, []]) {
				expect(() => s3Copier.validateCopyItem({
					Source: { Bucket: 'src', Key: 'a.txt' },
					Destination: { Bucket: 'dest', Prefix: badPrefix }
				})).toThrow('Invalid copy param: Destination.Prefix must be a string');
			}
			expect(() => s3Copier.validateCopyItem({
				Source: { Bucket: 'src', Key: 'a.txt' },
				Destination: { Bucket: 'dest', Prefix: '' }
			})).not.toThrow();
		});
	});

	describe('list', () => {
		beforeEach(() => {
			s3Copier = new S3Copier(awsConfig, { Verbose: false });
		});

		test('should list objects using ListObjectsV2Command', async () => {
			mockSend.mockResolvedValueOnce({
				Contents: [
					{ Key: 'file1.txt', Size: 100 },
					{ Key: 'file2.txt', Size: 200 }
				],
				IsTruncated: false
			});

			const result = await s3Copier.list({
				Bucket: 'test-bucket',
				Prefix: 'test/'
			});

			expect(result).toHaveLength(2);
			expect(result[0].Key).toBe('file1.txt');
			expect(mockSend.mock.calls[0][0].name).toBe('ListObjectsV2Command');
		});

		test('should handle ContinuationToken pagination', async () => {
			mockSend
				.mockResolvedValueOnce({
					Contents: [{ Key: 'file1.txt', Size: 100 }],
					IsTruncated: true,
					NextContinuationToken: 'token-1'
				})
				.mockResolvedValueOnce({
					Contents: [{ Key: 'file2.txt', Size: 200 }],
					IsTruncated: false
				});

			const result = await s3Copier.list({
				Bucket: 'test-bucket',
				Prefix: 'test/'
			});

			expect(result).toHaveLength(2);
			expect(mockSend).toHaveBeenCalledTimes(2);
			expect(mockSend.mock.calls[1][0].params.ContinuationToken).toBe('token-1');
		});

		test('should handle root prefix and omitted prefix', async () => {
			mockSend
				.mockResolvedValueOnce({
					Contents: [{ Key: 'file.txt', Size: 100 }],
					IsTruncated: false
				})
				.mockResolvedValueOnce({
					Contents: [{ Key: 'file1.txt', Size: 100 }, { Key: 'dir/file2.txt', Size: 200 }],
					IsTruncated: false
				});

			await s3Copier.list({ Bucket: 'test-bucket', Prefix: '/' });
			expect(mockSend.mock.calls[0][0].params.Prefix).toBe('');

			const result = await s3Copier.list({ Bucket: 'test-bucket' });
			expect(result).toHaveLength(2);
			expect(mockSend.mock.calls[1][0].params.Prefix).toBe('');
		});

		test('should handle invalid params and non-string Prefix', async () => {
			await expect(s3Copier.list(null)).rejects.toThrow('Invalid list param');
			await expect(s3Copier.list({})).rejects.toThrow('Invalid list param: Bucket is required');
			await expect(s3Copier.list({ Bucket: 'b', Prefix: 123 })).rejects.toThrow('Invalid list param: Prefix must be a string');
		});

		test('should support legacy callback API (success and error)', (done) => {
			mockSend.mockResolvedValueOnce({
				Contents: [{ Key: 'a.txt', Size: 10 }],
				IsTruncated: false
			});

			s3Copier.list({ Bucket: 'test-bucket', Prefix: '/' }, (err, data) => {
				expect(err).toBeNull();
				expect(data).toHaveLength(1);

				mockSend.mockRejectedValueOnce(new Error('ListBoom'));
				s3Copier.list({ Bucket: 'test-bucket' }, (err2, data2) => {
					expect(err2.message).toBe('ListBoom');
					expect(data2).toBeUndefined();
					done();
				});
			});
		});

		test('should throw when callback is not a function', () => {
			for (const badCb of [null, 'not-a-fn', 123]) {
				expect(() => s3Copier.list({}, badCb)).toThrow('Callback must be a function');
			}
		});

		test('should return a Promise without callback and undefined with callback', async () => {
			mockSend.mockResolvedValueOnce({ Contents: [], IsTruncated: false });
			const promise = s3Copier.list({ Bucket: 'b' });
			expect(promise).toBeInstanceOf(Promise);
			await expect(promise).resolves.toEqual([]);

			mockSend.mockResolvedValueOnce({ Contents: [], IsTruncated: false });
			let ret;
			await new Promise((resolve, reject) => {
				ret = s3Copier.list({ Bucket: 'b' }, (err, data) => {
					if (err) reject(err);
					else resolve(data);
				});
			});
			expect(ret).toBeUndefined();
		});

		test('should handle empty or missing Contents with IsTruncated=true pagination', async () => {
			mockSend
				.mockResolvedValueOnce({
					IsTruncated: true,
					NextContinuationToken: 'tok-1'
				})
				.mockResolvedValueOnce({
					Contents: [],
					IsTruncated: true,
					NextContinuationToken: 'tok-2'
				})
				.mockResolvedValueOnce({
					Contents: [{ Key: 'final.txt', Size: 42 }],
					IsTruncated: true
				});

			const result = await s3Copier.list({ Bucket: 'test-bucket', Prefix: 'p/' });
			expect(result).toEqual([{ Key: 'final.txt', Size: 42 }]);
			expect(mockSend).toHaveBeenCalledTimes(3);
			expect(mockSend.mock.calls[1][0].params.ContinuationToken).toBe('tok-1');
			expect(mockSend.mock.calls[2][0].params.ContinuationToken).toBe('tok-2');
		});
	});

	describe('isItemCopied', () => {
		beforeEach(() => {
			s3Copier = new S3Copier(awsConfig, { Verbose: false });
		});

		test('should return message when item exists with same size', async () => {
			mockSend.mockResolvedValueOnce({ ContentLength: 1024 });

			const result = await s3Copier.isItemCopied({
				Destination: { Bucket: 'dest', Key: 'file.txt' },
				Size: 1024
			});

			expect(result).toEqual({
				message: 'Data is already copied',
				data: expect.any(Object)
			});
		});

		test('should return null when item does not exist (404 / NotFound)', async () => {
			mockSend.mockRejectedValueOnce(notFoundError());

			const result = await s3Copier.isItemCopied({
				Destination: { Bucket: 'dest', Key: 'file.txt' },
				Size: 1024
			});

			expect(result).toBeNull();
		});

		test('should return null when size differs', async () => {
			mockSend.mockResolvedValueOnce({ ContentLength: 2048 });

			const result = await s3Copier.isItemCopied({
				Destination: { Bucket: 'dest', Key: 'file.txt' },
				Size: 1024
			});

			expect(result).toBeNull();
		});

		test('should rethrow non-404 errors such as AccessDenied', async () => {
			const accessDenied = new Error('Access Denied');
			accessDenied.name = 'AccessDenied';
			accessDenied.$metadata = { httpStatusCode: 403 };
			mockSend.mockRejectedValueOnce(accessDenied);

			await expect(s3Copier.isItemCopied({
				Destination: { Bucket: 'dest', Key: 'file.txt' },
				Size: 1024
			})).rejects.toThrow('Access Denied');
		});
	});

	describe('copySingle', () => {
		beforeEach(() => {
			s3Copier = new S3Copier(awsConfig, {
				Verbose: false,
				RetryCount: 2,
				RetryDelay: 0
			});
		});

		test('should copy single file in exactly 3 calls with encoded CopySource', async () => {
			mockSend
				.mockRejectedValueOnce(notFoundError()) // isItemCopied
				.mockResolvedValueOnce({ CopyObjectResult: {} }) // copyObject
				.mockResolvedValueOnce({ ContentLength: 1024 }); // validation headObject

			const result = await s3Copier.copySingle({
				Source: { Bucket: 'src', Key: 'my folder/file #1.txt' },
				Destination: { Bucket: 'dest', Key: 'my folder/file #1.txt' },
				Size: 1024
			});

			expect(result).toBeDefined();
			expect(mockSend).toHaveBeenCalledTimes(3);
			expect(mockSend.mock.calls[1][0].params.CopySource).toBe('src/my%20folder/file%20%231.txt');
		});

		test('should fetch source Size via HeadObject when Size is omitted', async () => {
			mockSend
				.mockResolvedValueOnce({ ContentLength: 512 }) // source headObject
				.mockRejectedValueOnce(notFoundError()) // isItemCopied
				.mockResolvedValueOnce({}) // copyObject
				.mockResolvedValueOnce({ ContentLength: 512 }); // validation headObject

			const result = await s3Copier.copySingle({
				Source: { Bucket: 'src', Key: 'file.txt' },
				Destination: { Bucket: 'dest', Key: 'file.txt' }
			});

			expect(result).toBeDefined();
			expect(mockSend).toHaveBeenCalledTimes(4);
		});

		test('should skip already copied file', async () => {
			mockSend.mockResolvedValueOnce({ ContentLength: 1024 });

			const result = await s3Copier.copySingle({
				Source: { Bucket: 'src', Key: 'file.txt' },
				Destination: { Bucket: 'dest', Key: 'file.txt' },
				Size: 1024
			});

			expect(result.message).toBe('Data is already copied');
			expect(mockSend).toHaveBeenCalledTimes(1);
		});

		test('should retry retryable errors up to RetryCount times after initial attempt', async () => {
			mockSend
				.mockRejectedValueOnce(notFoundError()) // isItemCopied
				.mockRejectedValueOnce(new Error('NetworkError')) // initial
				.mockRejectedValueOnce(new Error('NetworkError')) // retry 1
				.mockResolvedValueOnce({}) // retry 2 succeeds
				.mockResolvedValueOnce({ ContentLength: 1024 }); // validation

			const result = await s3Copier.copySingle({
				Source: { Bucket: 'src', Key: 'file.txt' },
				Destination: { Bucket: 'dest', Key: 'file.txt' },
				Size: 1024
			});

			expect(result).toBeDefined();
			expect(mockSend).toHaveBeenCalledTimes(5);
		});

		test('should NOT retry non-retryable errors or size mismatch', async () => {
			const noSuchKey = new Error('NoSuchKey');
			noSuchKey.name = 'NoSuchKey';
			noSuchKey.$metadata = { httpStatusCode: 404 };

			mockSend
				.mockRejectedValueOnce(notFoundError()) // isItemCopied
				.mockRejectedValueOnce(noSuchKey); // copyObject fails permanently

			await expect(s3Copier.copySingle({
				Source: { Bucket: 'src', Key: 'missing.txt' },
				Destination: { Bucket: 'dest', Key: 'dest.txt' },
				Size: 1024
			})).rejects.toThrow('NoSuchKey');
			expect(mockSend).toHaveBeenCalledTimes(2);

			mockSend.mockReset();
			mockSend
				.mockRejectedValueOnce(notFoundError()) // isItemCopied
				.mockResolvedValueOnce({}) // copyObject
				.mockResolvedValueOnce({ ContentLength: 999 }); // wrong size

			await expect(s3Copier.copySingle({
				Source: { Bucket: 'src', Key: 'file.txt' },
				Destination: { Bucket: 'dest', Key: 'file.txt' },
				Size: 1024
			})).rejects.toThrow('Size does not match');
			expect(mockSend).toHaveBeenCalledTimes(3);
		});

		test('should validate direct copy params', async () => {
			await expect(s3Copier.copySingle(null)).rejects.toThrow('Invalid copy param');
			await expect(s3Copier.copySingle({
				Source: { Bucket: 'src', Key: '/' },
				Destination: { Bucket: 'dest', Key: 'a.txt' },
				Size: 10
			})).rejects.toThrow('Invalid copy param');
		});

		test('should support legacy callback API', (done) => {
			mockSend
				.mockRejectedValueOnce(notFoundError())
				.mockResolvedValueOnce({ CopyObjectResult: {} })
				.mockResolvedValueOnce({ ContentLength: 1024 });

			const ret = s3Copier.copySingle({
				Source: { Bucket: 'src', Key: 'file.txt' },
				Destination: { Bucket: 'dest', Key: 'file.txt' },
				Size: 1024
			}, (err, data) => {
				expect(err).toBeNull();
				expect(data).toBeDefined();

				mockSend.mockRejectedValueOnce(new Error('SingleBoom'));
				s3Copier.copySingle({
					Source: { Bucket: 'src', Key: 'file.txt' },
					Destination: { Bucket: 'dest', Key: 'file.txt' },
					Size: 1024
				}, (err2, data2) => {
					expect(err2.message).toBe('SingleBoom');
					expect(data2).toBeUndefined();
					done();
				});
			});
			expect(ret).toBeUndefined();
		});

		test('should throw synchronously for non-function callback without unhandled rejection', () => {
			for (const badCb of [null, 'not-a-fn', 123]) {
				expect(() => s3Copier.copySingle(null, badCb)).toThrow('Callback must be a function');
			}
		});
	});

	describe('copyMultipart', () => {
		beforeEach(() => {
			s3Copier = new S3Copier(awsConfig, {
				Verbose: false,
				PartSize: 1024 * 1024 * 100,
				RetryCount: 0,
				RetryDelay: 0
			});
		});

		test('should copy large file preserving metadata and without synthetic Expires', async () => {
			const fileSize = 1024 * 1024 * 250; // 250MB -> 3 parts
			const numParts = 3;

			mockSend
				.mockRejectedValueOnce(notFoundError()) // isItemCopied
				.mockResolvedValueOnce({ // source headObject
					ContentLength: fileSize,
					ContentType: 'application/zip',
					Metadata: { owner: 'qa' }
				})
				.mockResolvedValueOnce({ UploadId: 'test-upload-id' }); // createMultipartUpload

			for (let i = 0; i < numParts; i++) {
				mockSend.mockResolvedValueOnce({
					CopyPartResult: { ETag: `etag-${i}` }
				});
			}

			mockSend
				.mockResolvedValueOnce({ ETag: 'final-etag' }) // completeMultipartUpload
				.mockResolvedValueOnce({ ContentLength: fileSize }); // validation headObject

			const result = await s3Copier.copyMultipart({
				Source: { Bucket: 'src', Key: 'dir/large file.zip' },
				Destination: { Bucket: 'dest', Key: 'dir/large file.zip' },
				Size: fileSize
			});

			expect(result).toBeDefined();
			const createCall = mockSend.mock.calls.find(c => c[0].name === 'CreateMultipartUploadCommand');
			expect(createCall[0].params.ContentType).toBe('application/zip');
			expect(createCall[0].params.Metadata).toEqual({ owner: 'qa' });
			expect(createCall[0].params.Expires).toBeUndefined();

			const partCall = mockSend.mock.calls.find(c => c[0].name === 'UploadPartCopyCommand');
			expect(partCall[0].params.CopySource).toBe('src/dir/large%20file.zip');
		});

		test('should fetch source Size when Size is omitted', async () => {
			const fileSize = 1024 * 1024 * 10; // 10MB -> 1 part
			mockSend
				.mockResolvedValueOnce({ ContentLength: fileSize, ContentType: 'text/plain' }) // source headObject
				.mockRejectedValueOnce(notFoundError()) // isItemCopied
				.mockResolvedValueOnce({ UploadId: 'uid-1' }) // createMultipartUpload
				.mockResolvedValueOnce({ CopyPartResult: { ETag: 'e1' } }) // uploadPartCopy
				.mockResolvedValueOnce({ ETag: 'done' }) // completeMultipartUpload
				.mockResolvedValueOnce({ ContentLength: fileSize }); // validation headObject

			const result = await s3Copier.copyMultipart({
				Source: { Bucket: 'src', Key: 'file.bin' },
				Destination: { Bucket: 'dest', Key: 'file.bin' }
			});

			expect(result).toBeDefined();
		});

		test('should skip already copied multipart file', async () => {
			mockSend.mockResolvedValueOnce({ ContentLength: 6000000000 });

			const result = await s3Copier.copyMultipart({
				Source: { Bucket: 'src', Key: 'file.txt' },
				Destination: { Bucket: 'dest', Key: 'file.txt' },
				Size: 6000000000
			});

			expect(result.message).toBe('Data is already copied');
			expect(mockSend).toHaveBeenCalledTimes(1);
		});

		test('should abort multipart upload when a part copy fails', async () => {
			const fileSize = 1024 * 1024 * 250; // 3 parts
			mockSend
				.mockRejectedValueOnce(notFoundError()) // isItemCopied
				.mockResolvedValueOnce({ ContentLength: fileSize }) // source headObject
				.mockResolvedValueOnce({ UploadId: 'abort-id' }) // createMultipartUpload
				.mockRejectedValueOnce(new Error('Upload failed')) // part 1 fails
				.mockRejectedValueOnce(new Error('Upload failed')) // part 2 fails
				.mockRejectedValueOnce(new Error('Upload failed')) // part 3 fails
				.mockResolvedValueOnce({}); // abortMultipartUpload

			await expect(s3Copier.copyMultipart({
				Source: { Bucket: 'src', Key: 'file.txt' },
				Destination: { Bucket: 'dest', Key: 'file.txt' },
				Size: fileSize
			})).rejects.toThrow('Upload failed');

			const abortCall = mockSend.mock.calls.find(c => c[0].name === 'AbortMultipartUploadCommand');
			expect(abortCall).toBeDefined();
			expect(abortCall[0].params.UploadId).toBe('abort-id');
		});

		test('should reject zero-byte files, tiny PartSize, and >10000 parts', async () => {
			await expect(s3Copier.copyMultipart({
				Source: { Bucket: 'src', Key: 'empty.txt' },
				Destination: { Bucket: 'dest', Key: 'empty.txt' },
				Size: 0
			})).rejects.toThrow('Multipart copy requires Size > 0');

			const tinyPartCopier = new S3Copier(awsConfig, {
				Verbose: false,
				PartSize: 1024 * 1024 // 1 MB (< 5 MB minimum)
			});
			mockSend.mockRejectedValueOnce(notFoundError());
			await expect(tinyPartCopier.copyMultipart({
				Source: { Bucket: 'src', Key: 'file.bin' },
				Destination: { Bucket: 'dest', Key: 'file.bin' },
				Size: 1024 * 1024 * 10
			})).rejects.toThrow('PartSize must be at least');

			mockSend.mockRejectedValueOnce(notFoundError());
			await expect(s3Copier.copyMultipart({
				Source: { Bucket: 'src', Key: 'huge-file.zip' },
				Destination: { Bucket: 'dest', Key: 'huge-file.zip' },
				Size: 1024 * 1024 * 1024 * 1024
			})).rejects.toThrow('Uploading of more than 10000 parts is not supported');
		});

		test('should support legacy callback API', (done) => {
			const fileSize = 1024 * 1024 * 10;
			mockSend
				.mockRejectedValueOnce(notFoundError())
				.mockResolvedValueOnce({ ContentLength: fileSize })
				.mockResolvedValueOnce({ UploadId: 'cb-uid' })
				.mockResolvedValueOnce({ CopyPartResult: { ETag: 'e1' } })
				.mockResolvedValueOnce({ ETag: 'done' })
				.mockResolvedValueOnce({ ContentLength: fileSize });

			const ret = s3Copier.copyMultipart({
				Source: { Bucket: 'src', Key: 'file.bin' },
				Destination: { Bucket: 'dest', Key: 'file.bin' },
				Size: fileSize
			}, (err, data) => {
				expect(err).toBeNull();
				expect(data).toBeDefined();

				s3Copier.copyMultipart({
					Source: { Bucket: 'src', Key: 'empty.bin' },
					Destination: { Bucket: 'dest', Key: 'empty.bin' },
					Size: 0
				}, (err2, data2) => {
					expect(err2.message).toContain('Multipart copy requires Size > 0');
					expect(data2).toBeUndefined();
					done();
				});
			});
			expect(ret).toBeUndefined();
		});

		test('should throw synchronously for non-function callback without unhandled rejection', () => {
			for (const badCb of [null, 'not-a-fn', 123]) {
				expect(() => s3Copier.copyMultipart(null, badCb)).toThrow('Callback must be a function');
			}
		});

		test('uploadPartCopyWithRetry should retry transient errors and succeed', async () => {
			const retryCopier = new S3Copier(awsConfig, {
				Verbose: false,
				RetryCount: 2,
				RetryDelay: 0
			});
			mockSend
				.mockRejectedValueOnce(new Error('TransientError'))
				.mockResolvedValueOnce({ CopyPartResult: { ETag: 'retry-ok' } });

			const res = await retryCopier.uploadPartCopyWithRetry(
				{ Bucket: 'dest', Key: 'file.bin', PartNumber: 1, UploadId: 'u1' },
				0,
				'0-99',
				() => false
			);
			expect(res.CopyPartResult.ETag).toBe('retry-ok');
			expect(mockSend).toHaveBeenCalledTimes(2);
		});

		test('uploadPartCopyWithRetry should stop retrying if aborted during retry delay', async () => {
			const retryCopier = new S3Copier(awsConfig, {
				Verbose: false,
				RetryCount: 3,
				RetryDelay: 5
			});
			let aborted = false;
			const origSetTimeout = global.setTimeout;
			const timeoutSpy = jest.spyOn(global, 'setTimeout').mockImplementation((fn, _delay, ...args) => {
				aborted = true;
				return origSetTimeout(fn, 0, ...args);
			});

			try {
				mockSend.mockRejectedValueOnce(new Error('PartTransientError'));

				await expect(retryCopier.uploadPartCopyWithRetry(
					{ Bucket: 'dest', Key: 'file.bin', PartNumber: 1, UploadId: 'u1' },
					0,
					'0-99',
					() => aborted
				)).rejects.toThrow('PartTransientError');
				expect(aborted).toBe(true);
				expect(mockSend).toHaveBeenCalledTimes(1);
			} finally {
				timeoutSpy.mockRestore();
			}
		});

		test('should abort multipart upload when completeMultipartUpload fails', async () => {
			const fileSize = 1024 * 1024 * 10;
			mockSend
				.mockRejectedValueOnce(notFoundError()) // isItemCopied
				.mockResolvedValueOnce({ ContentLength: fileSize }) // source headObject
				.mockResolvedValueOnce({ UploadId: 'cmp-fail-id' }) // createMultipartUpload
				.mockResolvedValueOnce({ CopyPartResult: { ETag: 'e1' } }) // part 1
				.mockRejectedValueOnce(new Error('CompleteBoom')) // completeMultipartUpload fails
				.mockResolvedValueOnce({}); // abortMultipartUpload

			await expect(s3Copier.copyMultipart({
				Source: { Bucket: 'src', Key: 'file.bin' },
				Destination: { Bucket: 'dest', Key: 'file.bin' },
				Size: fileSize
			})).rejects.toThrow('CompleteBoom');

			const abortCall = mockSend.mock.calls.find(c => c[0].name === 'AbortMultipartUploadCommand');
			expect(abortCall).toBeDefined();
			expect(abortCall[0].params.UploadId).toBe('cmp-fail-id');
		});

		test('should abort multipart upload and throw SIZE_MISMATCH on post-complete size mismatch', async () => {
			const fileSize = 1024 * 1024 * 10;
			mockSend
				.mockRejectedValueOnce(notFoundError()) // isItemCopied
				.mockResolvedValueOnce({ ContentLength: fileSize }) // source headObject
				.mockResolvedValueOnce({ UploadId: 'mismatch-id' }) // createMultipartUpload
				.mockResolvedValueOnce({ CopyPartResult: { ETag: 'e1' } }) // part 1
				.mockResolvedValueOnce({ ETag: 'done' }) // completeMultipartUpload
				.mockResolvedValueOnce({ ContentLength: fileSize - 1 }) // validation headObject mismatch
				.mockResolvedValueOnce({}); // abortMultipartUpload

			await expect(s3Copier.copyMultipart({
				Source: { Bucket: 'src', Key: 'file.bin' },
				Destination: { Bucket: 'dest', Key: 'file.bin' },
				Size: fileSize
			})).rejects.toMatchObject({
				code: 'SIZE_MISMATCH',
				message: expect.stringContaining('Size does not match')
			});

			const abortCall = mockSend.mock.calls.find(c => c[0].name === 'AbortMultipartUploadCommand');
			expect(abortCall).toBeDefined();
			expect(abortCall[0].params.UploadId).toBe('mismatch-id');
		});

		test('should rethrow original error even when AbortMultipartUploadCommand fails', async () => {
			const fileSize = 1024 * 1024 * 10;
			mockSend
				.mockRejectedValueOnce(notFoundError()) // isItemCopied
				.mockResolvedValueOnce({ ContentLength: fileSize }) // source headObject
				.mockResolvedValueOnce({ UploadId: 'abort-fail-id' }) // createMultipartUpload
				.mockRejectedValueOnce(new Error('OriginalPartError')) // part 1 fails
				.mockRejectedValueOnce(new Error('AbortAlsoFailed')); // abort fails

			await expect(s3Copier.copyMultipart({
				Source: { Bucket: 'src', Key: 'file.bin' },
				Destination: { Bucket: 'dest', Key: 'file.bin' },
				Size: fileSize
			})).rejects.toThrow('OriginalPartError');

			const abortCall = mockSend.mock.calls.find(c => c[0].name === 'AbortMultipartUploadCommand');
			expect(abortCall).toBeDefined();
			expect(abortCall[0].params.UploadId).toBe('abort-fail-id');
		});
	});

	describe('copy', () => {
		beforeEach(() => {
			s3Copier = new S3Copier(awsConfig, { Verbose: false, RetryCount: 0, RetryDelay: 0 });
		});

		test('should copy only exact matching key and ignore sibling prefixes', async () => {
			mockSend
				.mockResolvedValueOnce({ // list returns both exact file and sibling prefix match
					Contents: [
						{ Key: 'file.txt', Size: 1024 },
						{ Key: 'file.txt.bak', Size: 2048 }
					],
					IsTruncated: false
				})
				.mockRejectedValueOnce(notFoundError()) // isItemCopied
				.mockResolvedValueOnce({}) // copyObject
				.mockResolvedValueOnce({ ContentLength: 1024 }); // validation

			const result = await s3Copier.copy({
				Source: { Bucket: 'src', Key: 'file.txt' },
				Destination: { Bucket: 'dest', Key: 'renamed.txt' }
			});

			expect(result).toBe('Copy operation is completed');
			expect(mockSend).toHaveBeenCalledTimes(4);
			expect(mockSend.mock.calls[2][0].params.CopySource).toBe('src/file.txt');
			expect(mockSend.mock.calls[2][0].params.Key).toBe('renamed.txt');
		});

		test('should skip 0-byte directory placeholder markers', async () => {
			mockSend
				.mockResolvedValueOnce({
					Contents: [
						{ Key: 'folder/', Size: 0 },
						{ Key: 'folder/file1.txt', Size: 1024 }
					],
					IsTruncated: false
				})
				.mockRejectedValueOnce(notFoundError())
				.mockResolvedValueOnce({})
				.mockResolvedValueOnce({ ContentLength: 1024 });

			const result = await s3Copier.copy({
				Source: { Bucket: 'src', Key: 'folder/' },
				Destination: { Bucket: 'dest' }
			});

			expect(result).toBe('Copy operation is completed');
			expect(mockSend.mock.calls[2][0].params.Key).toBe('file1.txt');
		});

		test('should reject Destination.Key when Source.Key matches multiple objects', async () => {
			mockSend.mockResolvedValueOnce({
				Contents: [
					{ Key: 'folder/a.txt', Size: 10 },
					{ Key: 'folder/b.txt', Size: 20 }
				],
				IsTruncated: false
			});

			await expect(s3Copier.copy({
				Source: { Bucket: 'src', Key: 'folder/' },
				Destination: { Bucket: 'dest', Key: 'single.txt' }
			})).rejects.toThrow('Destination.Key cannot be used when Source.Key matches multiple objects');
		});

		test('should validate invalid params including empty arrays and null elements', async () => {
			await expect(s3Copier.copy(null)).rejects.toThrow('Invalid copy param');
			await expect(s3Copier.copy({})).rejects.toThrow('Invalid copy param');
			await expect(s3Copier.copy([])).rejects.toThrow('Invalid copy param');
			await expect(s3Copier.copy([null])).rejects.toThrow('Invalid copy param');
			await expect(s3Copier.copy({
				Source: { Bucket: 'src', Key: 'a.txt' },
				Destination: { Bucket: 'dest', Key: '' }
			})).rejects.toThrow('Destination.Key must be a non-empty string');
		});

		test('should support legacy callback API (success and error)', (done) => {
			mockSend
				.mockResolvedValueOnce({
					Contents: [{ Key: 'file.txt', Size: 1024 }],
					IsTruncated: false
				})
				.mockRejectedValueOnce(notFoundError())
				.mockResolvedValueOnce({})
				.mockResolvedValueOnce({ ContentLength: 1024 });

			s3Copier.copy({
				Source: { Bucket: 'src', Key: 'file.txt' },
				Destination: { Bucket: 'dest', Prefix: 'backup/' }
			}, (err, data) => {
				expect(err).toBeNull();
				expect(data).toBe('Copy operation is completed');

				mockSend.mockRejectedValueOnce(new Error('S3 Error'));
				s3Copier.copy({
					Source: { Bucket: 'src', Key: 'file.txt' },
					Destination: { Bucket: 'dest', Prefix: 'backup/' }
				}, (err2, data2) => {
					expect(err2.message).toBe('S3 Error');
					expect(data2).toBeUndefined();
					done();
				});
			});
		});

		test('should not invoke callback twice if callback throws on success', () => {
			const calls = [];
			const cb = (err, data) => {
				calls.push({ err, data });
				if (!err) {
					throw new Error('User callback error');
				}
			};

			// Pass a promise stub so we can inspect the exact two-arg .then handlers without triggering Jest's unhandledRejection hook
			let capturedOnFulfilled;
			let capturedOnRejected;
			const fakePromise = {
				then(onFulfilled, onRejected) {
					capturedOnFulfilled = onFulfilled;
					capturedOnRejected = onRejected;
				}
			};

			s3Copier.invokeWithOptionalCallback(fakePromise, cb);

			expect(typeof capturedOnFulfilled).toBe('function');
			expect(typeof capturedOnRejected).toBe('function');
			expect(() => capturedOnFulfilled('Copy operation is completed')).toThrow('User callback error');
			expect(calls).toHaveLength(1);
			expect(calls[0].err).toBeNull();
			expect(calls[0].data).toBe('Copy operation is completed');
		});

		test('should throw error when source file does not exist', async () => {
			mockSend.mockResolvedValueOnce({
				Contents: [],
				IsTruncated: false
			});

			await expect(s3Copier.copy({
				Source: { Bucket: 'src', Key: 'non-existent.txt' },
				Destination: { Bucket: 'dest', Prefix: 'backup/' }
			})).rejects.toThrow('No files found at source. Key does not exist or is empty.');
		});

		test('should support array input path in copy()', async () => {
			mockSend.mockImplementation(async (cmd) => {
				if (cmd.name === 'ListObjectsV2Command') {
					const key = cmd.params.Prefix;
					return { Contents: [{ Key: key, Size: 128 }], IsTruncated: false };
				}
				if (cmd.name === 'HeadObjectCommand') {
					if (cmd.params.Bucket === 'dest') {
						if (mockSend.mock.calls.some(c => c[0].name === 'CopyObjectCommand' && c[0].params.Key === cmd.params.Key)) {
							return { ContentLength: 128 };
						}
						throw notFoundError();
					}
					return { ContentLength: 128 };
				}
				if (cmd.name === 'CopyObjectCommand') {
					return { CopyObjectResult: {} };
				}
				throw new Error(`Unexpected command: ${cmd.name}`);
			});

			const result = await s3Copier.copy([
				{ Source: { Bucket: 'src', Key: 'a.txt' }, Destination: { Bucket: 'dest', Key: 'out-a.txt' } },
				{ Source: { Bucket: 'src', Key: 'b.txt' }, Destination: { Bucket: 'dest', Key: 'out-b.txt' } }
			]);

			expect(result).toBe('Copy operation is completed');
			const copyCalls = mockSend.mock.calls.filter(c => c[0].name === 'CopyObjectCommand');
			expect(copyCalls.map(c => c[0].params.Key)).toEqual(['out-a.txt', 'out-b.txt']);
		});

		test('should skip items that resolve to an empty destKey', async () => {
			mockSend
				.mockResolvedValueOnce({
					Contents: [
						{ Key: 'folder/', Size: 5 },
						{ Key: 'folder/keep.txt', Size: 100 }
					],
					IsTruncated: false
				})
				.mockRejectedValueOnce(notFoundError()) // isItemCopied for keep.txt
				.mockResolvedValueOnce({ CopyObjectResult: {} }) // copyObject for keep.txt
				.mockResolvedValueOnce({ ContentLength: 100 }); // validation headObject

			const result = await s3Copier.copy({
				Source: { Bucket: 'src', Key: 'folder/' },
				Destination: { Bucket: 'dest' }
			});

			expect(result).toBe('Copy operation is completed');
			const copyCalls = mockSend.mock.calls.filter(c => c[0].name === 'CopyObjectCommand');
			expect(copyCalls).toHaveLength(1);
			expect(copyCalls[0][0].params.Key).toBe('keep.txt');
		});

		test('should execute single and multipart copies concurrently for >=5GB items', async () => {
			const fiveGB = 1024 * 1024 * 1024 * 5;
			const bigPartCopier = new S3Copier(awsConfig, {
				Verbose: false,
				PartSize: 1024 * 1024 * 1024, // 1 GB -> 5 parts
				RetryCount: 0,
				RetryDelay: 0
			});

			let singleStarted;
			let multipartStarted;
			const singleStartedPromise = new Promise(resolve => { singleStarted = resolve; });
			const multipartStartedPromise = new Promise(resolve => { multipartStarted = resolve; });

			mockSend.mockImplementation(async (cmd) => {
				if (cmd.name === 'ListObjectsV2Command') {
					return {
						Contents: [
							{ Key: 'small.txt', Size: 1024 },
							{ Key: 'large.bin', Size: fiveGB }
						],
						IsTruncated: false
					};
				}
				if (cmd.name === 'HeadObjectCommand') {
					if (cmd.params.Bucket === 'src') {
						return { ContentLength: fiveGB, ContentType: 'application/octet-stream' };
					}
					const completed = cmd.params.Key === 'small.txt'
						? mockSend.mock.calls.some(c => c[0].name === 'CopyObjectCommand')
						: mockSend.mock.calls.some(c => c[0].name === 'CompleteMultipartUploadCommand');
					if (!completed) throw notFoundError();
					return { ContentLength: cmd.params.Key === 'small.txt' ? 1024 : fiveGB };
				}
				if (cmd.name === 'CopyObjectCommand') {
					singleStarted();
					await multipartStartedPromise;
					return { CopyObjectResult: {} };
				}
				if (cmd.name === 'CreateMultipartUploadCommand') {
					multipartStarted();
					await singleStartedPromise;
					return { UploadId: 'mp-1' };
				}
				if (cmd.name === 'UploadPartCopyCommand') {
					return { CopyPartResult: { ETag: `etag-${cmd.params.PartNumber}` } };
				}
				if (cmd.name === 'CompleteMultipartUploadCommand') {
					return { ETag: 'final-mp' };
				}
				throw new Error(`Unexpected command: ${cmd.name}`);
			});

			const result = await bigPartCopier.copy({
				Source: { Bucket: 'src', Key: '/' },
				Destination: { Bucket: 'dest' }
			});

			expect(result).toBe('Copy operation is completed');
			expect(mockSend.mock.calls.filter(c => c[0].name === 'CopyObjectCommand')).toHaveLength(1);
			expect(mockSend.mock.calls.filter(c => c[0].name === 'CreateMultipartUploadCommand')).toHaveLength(1);
			expect(mockSend.mock.calls.filter(c => c[0].name === 'UploadPartCopyCommand')).toHaveLength(5);
			expect(mockSend.mock.calls.filter(c => c[0].name === 'CompleteMultipartUploadCommand')).toHaveLength(1);
		});

		test('should throw synchronously for non-function callback without unhandled rejection', () => {
			for (const badCb of [null, 'not-a-fn', 123]) {
				expect(() => s3Copier.copy(null, badCb)).toThrow('Callback must be a function');
			}
		});

		test('should not invoke callback twice if callback throws on error', () => {
			const calls = [];
			const cb = (err, data) => {
				calls.push({ err, data });
				throw new Error('User callback failure');
			};

			let capturedOnFulfilled;
			let capturedOnRejected;
			const fakePromise = {
				then(onFulfilled, onRejected) {
					capturedOnFulfilled = onFulfilled;
					capturedOnRejected = onRejected;
				}
			};

			const ret = s3Copier.invokeWithOptionalCallback(fakePromise, cb);
			expect(ret).toBeUndefined();
			expect(typeof capturedOnFulfilled).toBe('function');
			expect(typeof capturedOnRejected).toBe('function');
			expect(() => capturedOnRejected(new Error('Original error'))).toThrow('User callback failure');
			expect(calls).toHaveLength(1);
			expect(calls[0].err.message).toBe('Original error');
			expect(calls[0].data).toBeUndefined();
		});
	});

	describe('parallelLimit', () => {
		beforeEach(() => {
			s3Copier = new S3Copier(awsConfig, { Verbose: false });
		});

		test('should execute tasks within concurrency limit and preserve order', async () => {
			const items = [1, 2, 3, 4, 5];
			let active = 0;
			let maxActive = 0;

			const results = await s3Copier.parallelLimit(items, 2, async (item) => {
				active++;
				maxActive = Math.max(maxActive, active);
				await new Promise(resolve => setTimeout(resolve, 10));
				active--;
				return item * 2;
			});

			expect(maxActive).toBeLessThanOrEqual(2);
			expect(results).toEqual([2, 4, 6, 8, 10]);
		});

		test('should wait for in-flight workers and throw first error without unhandled rejections', async () => {
			const finished = [];
			const items = [1, 2, 3, 4];

			await expect(s3Copier.parallelLimit(items, 2, async (item) => {
				await new Promise(resolve => setTimeout(resolve, item === 1 ? 5 : 20));
				finished.push(item);
				if (item === 1) throw new Error('boom-1');
				if (item === 2) throw new Error('boom-2');
				return item;
			})).rejects.toThrow('boom-1');

			// Worker 2 already started and should have settled before parallelLimit rejected
			expect(finished).toEqual([1, 2]);
		});

		test('should return empty array for empty or non-array inputs', async () => {
			const iterator = jest.fn();
			for (const input of [[], null, undefined, 'not-array']) {
				await expect(s3Copier.parallelLimit(input, 2, iterator)).resolves.toEqual([]);
			}
			expect(iterator).not.toHaveBeenCalled();
		});

		test('should clamp limit=0 and negative limits to concurrency 1', async () => {
			for (const limit of [0, -2]) {
				let active = 0;
				let maxActive = 0;
				const results = await s3Copier.parallelLimit([1, 2, 3], limit, async (item) => {
					active++;
					maxActive = Math.max(maxActive, active);
					await Promise.resolve();
					active--;
					return item * 10;
				});
				expect(maxActive).toBe(1);
				expect(results).toEqual([10, 20, 30]);
			}
		});
	});
});
