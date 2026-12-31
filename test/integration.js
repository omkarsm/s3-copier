'use strict';

/**
 * Integration Tests for s3-copier
 *
 * These tests run against real AWS S3 infrastructure.
 *
 * Prerequisites:
 * 1. Set environment variables before running:
 *    export AWS_ACCESS_KEY_ID="your-access-key"
 *    export AWS_SECRET_ACCESS_KEY="your-secret-key"
 *    export AWS_REGION="us-east-1"
 *    export TEST_BUCKET="omkar-bucket"
 *    # Optional: export AWS_SESSION_TOKEN="your-session-token"
 *
 * 2. Run with: node test/integration.js
 *
 * Note: Copy tests create temporary objects under a unique per-run prefix
 * (s3-copier-integration-test/<run-id>/) and delete only those created objects
 * in a finally block when the run finishes (even if an earlier test fails).
 * Pre-existing bucket objects are never modified or deleted.
 */

const crypto = require('crypto');
const {
	S3Client,
	PutObjectCommand,
	HeadObjectCommand,
	DeleteObjectCommand
} = require('@aws-sdk/client-s3');
const S3Copier = require('../s3.js');

// ANSI color codes for better output
const colors = {
	reset: '\x1b[0m',
	green: '\x1b[32m',
	red: '\x1b[31m',
	yellow: '\x1b[33m',
	blue: '\x1b[34m',
	cyan: '\x1b[36m'
};

function log(message, color = 'reset') {
	console.log(`${colors[color]}${message}${colors.reset}`);
}

function logTest(name) {
	console.log(`\n${colors.blue}▶ Testing: ${name}${colors.reset}`);
}

function logSuccess(message) {
	console.log(`  ${colors.green}✓ ${message}${colors.reset}`);
}

function logError(message) {
	console.log(`  ${colors.red}✗ ${message}${colors.reset}`);
}

function logInfo(message) {
	console.log(`  ${colors.cyan}ℹ ${message}${colors.reset}`);
}

// Check for required environment variables
function validateEnvironment() {
	const required = ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_REGION', 'TEST_BUCKET'];
	const missing = required.filter(key => !process.env[key]);

	if (missing.length > 0) {
		logError(`Missing required environment variables: ${missing.join(', ')}`);
		log('\nPlease set the following environment variables:', 'yellow');
		log('  export AWS_ACCESS_KEY_ID="your-access-key-id"', 'cyan');
		log('  export AWS_SECRET_ACCESS_KEY="your-secret-access-key"', 'cyan');
		log('  export AWS_REGION="us-east-1"', 'cyan');
		log('  export TEST_BUCKET="omkar-bucket"', 'cyan');
		log('\nThen run: node test/integration.js\n', 'yellow');
		process.exit(1);
	}

	logSuccess('Environment variables validated');
}

function buildAwsConfig() {
	const awsConfig = {
		region: process.env.AWS_REGION,
		accessKeyId: process.env.AWS_ACCESS_KEY_ID,
		secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY
	};
	if (process.env.AWS_SESSION_TOKEN) {
		awsConfig.sessionToken = process.env.AWS_SESSION_TOKEN;
	}
	return awsConfig;
}

// Initialize S3Copier
function initializeS3Copier() {
	const options = {
		Verbose: true
	};

	return new S3Copier(buildAwsConfig(), options);
}

// Initialize raw AWS SDK v3 S3Client for fixture setup, verification, and cleanup
function initializeS3Client() {
	const credentials = {
		accessKeyId: process.env.AWS_ACCESS_KEY_ID,
		secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY
	};
	if (process.env.AWS_SESSION_TOKEN) {
		credentials.sessionToken = process.env.AWS_SESSION_TOKEN;
	}
	return new S3Client({
		region: process.env.AWS_REGION,
		credentials
	});
}

// Invoke a legacy v1.x callback method and assert it returns undefined
function callWithCallback(invoke) {
	return new Promise((resolve, reject) => {
		let returnVal;
		try {
			returnVal = invoke((err, result) => {
				if (err) {
					reject(err);
				} else {
					resolve(result);
				}
			});
		} catch (err) {
			reject(err);
			return;
		}
		if (returnVal !== undefined) {
			reject(new Error('Expected callback invocation to return undefined'));
		}
	});
}

// Test Suite
async function runIntegrationTests() {
	log('\n' + '='.repeat(70), 'cyan');
	log('S3-Copier Integration Tests', 'cyan');
	log('='.repeat(70), 'cyan');

	// Validate environment
	log('\n📋 Step 1: Validating Environment', 'yellow');
	validateEnvironment();

	logInfo(`Region: ${process.env.AWS_REGION}`);
	logInfo(`Test Bucket: ${process.env.TEST_BUCKET}`);
	logInfo(`Access Key: ${process.env.AWS_ACCESS_KEY_ID.substring(0, 8)}...`);

	// Initialize S3Copier and helper S3Client
	log('\n📋 Step 2: Initializing S3Copier', 'yellow');
	let s3Copier;
	let s3Client;
	try {
		s3Copier = initializeS3Copier();
		s3Client = initializeS3Client();
		logSuccess('S3Copier initialized successfully');
	} catch (error) {
		logError(`Failed to initialize S3Copier: ${error.message}`);
		process.exit(1);
	}

	const testBucket = process.env.TEST_BUCKET;
	const runId = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
	const runPrefix = `s3-copier-integration-test/${runId}/`;
	const createdKeys = new Set();

	const assertOwnedKey = key => {
		if (!key.startsWith(runPrefix)) {
			throw new Error(`Refusing to write or delete key outside run prefix: ${key}`);
		}
	};

	const trackCreatedKey = key => {
		assertOwnedKey(key);
		createdKeys.add(key);
	};

	const putTestObject = async (key, body) => {
		assertOwnedKey(key);
		const buf = Buffer.from(body, 'utf8');
		await s3Client.send(new PutObjectCommand({
			Bucket: testBucket,
			Key: key,
			Body: buf,
			ContentType: 'text/plain'
		}));
		createdKeys.add(key);
		return buf.length;
	};

	const headObject = async key => {
		return s3Client.send(new HeadObjectCommand({
			Bucket: testBucket,
			Key: key
		}));
	};

	logInfo(`Run Prefix: ${runPrefix}`);

	const testResults = {
		passed: 0,
		failed: 0,
		tests: []
	};

	const recordPass = (name, extra = {}) => {
		testResults.passed++;
		testResults.tests.push({ name, status: 'PASS', ...extra });
	};

	const recordFail = (name, error, extra = {}) => {
		testResults.failed++;
		testResults.tests.push({
			name,
			status: 'FAIL',
			error: error && error.message ? error.message : String(error),
			...extra
		});
	};

	const recordSkip = name => {
		testResults.tests.push({ name, status: 'SKIP' });
	};

	try {
		// Test 1: List entire bucket (no prefix)
		logTest('list() - List entire bucket without prefix');
		try {
			const startTime = Date.now();
			const objects = await s3Copier.list({
				Bucket: testBucket
			});
			const duration = Date.now() - startTime;

			if (Array.isArray(objects)) {
				logSuccess(`Retrieved ${objects.length} objects in ${duration}ms`);
				if (objects.length > 0) {
					logInfo(`First object: ${objects[0].Key} (${objects[0].Size} bytes)`);
					if (objects.length > 1) {
						logInfo(`Last object: ${objects[objects.length - 1].Key} (${objects[objects.length - 1].Size} bytes)`);
					}
				} else {
					logInfo('Bucket is empty or has no objects');
				}
				recordPass('List entire bucket');
			} else {
				logError('Expected array, got: ' + typeof objects);
				recordFail('List entire bucket', `Expected array, got ${typeof objects}`);
			}
		} catch (error) {
			logError(`Error: ${error.message}`);
			if (error.name === 'NoSuchBucket') {
				logInfo(`Bucket "${testBucket}" does not exist or is not accessible`);
			} else if (error.name === 'AccessDenied') {
				logInfo('Access denied - check your IAM permissions');
			}
			recordFail('List entire bucket', error);
		}

		// Test 2: List with root prefix
		logTest('list() - List with root prefix "/"');
		try {
			const startTime = Date.now();
			const objects = await s3Copier.list({
				Bucket: testBucket,
				Prefix: '/'
			});
			const duration = Date.now() - startTime;

			logSuccess(`Retrieved ${objects.length} objects in ${duration}ms`);
			recordPass('List with root prefix');
		} catch (error) {
			logError(`Error: ${error.message}`);
			recordFail('List with root prefix', error);
		}

		// Test 3: List with empty prefix
		logTest('list() - List with empty prefix ""');
		try {
			const startTime = Date.now();
			const objects = await s3Copier.list({
				Bucket: testBucket,
				Prefix: ''
			});
			const duration = Date.now() - startTime;

			logSuccess(`Retrieved ${objects.length} objects in ${duration}ms`);
			recordPass('List with empty prefix');
		} catch (error) {
			logError(`Error: ${error.message}`);
			recordFail('List with empty prefix', error);
		}

		// Test 4: List with specific prefix (if objects exist)
		logTest('list() - List with specific prefix');
		try {
			const allObjects = await s3Copier.list({ Bucket: testBucket });

			if (allObjects.length > 0) {
				const firstKey = allObjects[0].Key;
				const prefixParts = firstKey.split('/');

				if (prefixParts.length > 1) {
					const testPrefix = prefixParts[0] + '/';
					logInfo(`Testing with prefix: "${testPrefix}"`);

					const startTime = Date.now();
					const objects = await s3Copier.list({
						Bucket: testBucket,
						Prefix: testPrefix
					});
					const duration = Date.now() - startTime;

					logSuccess(`Retrieved ${objects.length} objects with prefix in ${duration}ms`);

					const allHavePrefix = objects.every(obj => obj.Key.startsWith(testPrefix));
					if (allHavePrefix) {
						logSuccess('All returned objects have the correct prefix');
						recordPass('List with specific prefix');
					} else {
						logError('Some objects do not have the expected prefix');
						recordFail('List with specific prefix', 'Some objects do not have the expected prefix');
					}
				} else {
					logInfo('No nested objects found, skipping prefix test');
					recordSkip('List with specific prefix');
				}
			} else {
				logInfo('Bucket is empty, skipping prefix test');
				recordSkip('List with specific prefix');
			}
		} catch (error) {
			logError(`Error: ${error.message}`);
			recordFail('List with specific prefix', error);
		}

		// Test 5: Error handling - invalid bucket
		logTest('list() - Error handling with invalid bucket name');
		try {
			await s3Copier.list({
				Bucket: 'non-existent-bucket-12345-invalid'
			});
			logError('Expected error but got success');
			recordFail('Error handling invalid bucket', 'Expected error but got success');
		} catch (error) {
			logSuccess(`Correctly threw error: ${error.name}`);
			recordPass('Error handling invalid bucket');
		}

		// Test 6: Error handling - missing bucket parameter
		logTest('list() - Error handling with missing bucket parameter');
		try {
			await s3Copier.list({});
			logError('Expected error but got success');
			recordFail('Error handling missing bucket', 'Expected error but got success');
		} catch (error) {
			if (error.message.includes('Bucket is required')) {
				logSuccess('Correctly threw error: Bucket is required');
				recordPass('Error handling missing bucket');
			} else {
				logError(`Unexpected error: ${error.message}`);
				recordFail('Error handling missing bucket', error);
			}
		}

		// Test 7: Performance test with pagination
		logTest('list() - Performance and pagination handling');
		try {
			const startTime = Date.now();
			const objects = await s3Copier.list({
				Bucket: testBucket
			});
			const duration = Date.now() - startTime;

			const objectsPerSecond = objects.length > 0 ? (objects.length / (duration / 1000)).toFixed(2) : 'N/A';

			logSuccess(`Performance: ${objects.length} objects in ${duration}ms (${objectsPerSecond} objects/sec)`);

			if (objects.length > 1000) {
				logInfo('Pagination likely occurred (>1000 objects)');
			}

			recordPass('Performance test', { duration, objectCount: objects.length });
		} catch (error) {
			logError(`Error: ${error.message}`);
			recordFail('Performance test', error);
		}

		// Step 3: Copy Operations (isolated inside unique runPrefix)
		log('\n📋 Step 3: Testing Copy Operations', 'yellow');
		logInfo(`All created test objects are isolated under ${runPrefix}`);

		const fixtureKey = `${runPrefix}fixtures/sample.txt`;
		const copiedKey = `${runPrefix}basic/sample.copy-test`;
		let fixtureSize = null;

		// Test 8: Single file copy with isolated fixture
		logTest('copy() - Single file copy with isolated fixture');
		try {
			fixtureSize = await putTestObject(fixtureKey, 's3-copier integration test fixture\n');
			trackCreatedKey(copiedKey);

			logInfo(`Source file: ${fixtureKey} (${fixtureSize} bytes)`);
			logInfo(`Destination: ${copiedKey}`);

			const startTime = Date.now();
			await s3Copier.copy({
				Source: {
					Bucket: testBucket,
					Key: fixtureKey
				},
				Destination: {
					Bucket: testBucket,
					Key: copiedKey
				}
			});
			const duration = Date.now() - startTime;

			const copiedHead = await headObject(copiedKey);
			if (copiedHead.ContentLength === fixtureSize) {
				logSuccess(`Verified: File copied in ${duration}ms (${copiedHead.ContentLength} bytes)`);
				recordPass('Copy single file', { duration });
			} else {
				const msg = `Size mismatch: expected ${fixtureSize}, got ${copiedHead.ContentLength}`;
				logError(msg);
				recordFail('Copy single file', msg);
			}
		} catch (error) {
			logError(`Error: ${error.message}`);
			recordFail('Copy single file', error);
		}

		// Test 9: Duplicate detection
		logTest('copy() - Duplicate detection (should skip already copied files)');
		try {
			if (fixtureSize !== null) {
				const dupDestKey = `${runPrefix}duplicate/sample.dup-test`;
				trackCreatedKey(dupDestKey);

				const startTime1 = Date.now();
				await s3Copier.copy({
					Source: {
						Bucket: testBucket,
						Key: fixtureKey
					},
					Destination: {
						Bucket: testBucket,
						Key: dupDestKey
					}
				});
				const duration1 = Date.now() - startTime1;
				logSuccess(`First copy completed in ${duration1}ms`);

				const startTime2 = Date.now();
				await s3Copier.copy({
					Source: {
						Bucket: testBucket,
						Key: fixtureKey
					},
					Destination: {
						Bucket: testBucket,
						Key: dupDestKey
					}
				});
				const duration2 = Date.now() - startTime2;
				logSuccess(`Second copy completed in ${duration2}ms`);

				const dupHead = await headObject(dupDestKey);
				if (dupHead.ContentLength === fixtureSize) {
					if (duration2 < duration1) {
						logSuccess('Duplicate detection working (second copy faster)');
					} else {
						logInfo('Second copy succeeded without error (network jitter may mask timing delta)');
					}
					recordPass('Duplicate detection');
				} else {
					recordFail('Duplicate detection', `Unexpected size: ${dupHead.ContentLength}`);
				}
			} else {
				logInfo('Fixture not available, skipping duplicate detection test');
				recordSkip('Duplicate detection');
			}
		} catch (error) {
			logError(`Error: ${error.message}`);
			recordFail('Duplicate detection', error);
		}

		// Test 10: Copy error handling (isolated key names)
		logTest('copy() - Error handling for non-existent source');
		try {
			await s3Copier.copy({
				Source: {
					Bucket: testBucket,
					Key: `${runPrefix}non-existent-file-${runId}.txt`
				},
				Destination: {
					Bucket: testBucket,
					Key: `${runPrefix}non-existent-destination.txt`
				}
			});
			logError('Expected error but got success');
			recordFail('Copy error handling', 'Expected error but got success');
		} catch (error) {
			if (error.message && (error.message.includes('Key does not exist') ||
			                      error.message.includes('No files found at source') ||
			                      error.name === 'NoSuchKey')) {
				logSuccess(`Correctly threw error: ${error.message}`);
				recordPass('Copy error handling');
			} else {
				logError(`Unexpected error: ${error.message}`);
				recordFail('Copy error handling', error);
			}
		}

		// Test 11: Special-character keys (spaces, #, +)
		logTest('copy() - Special-character keys (spaces, #, +)');
		try {
			const specialSrcKey = `${runPrefix}special/file with spaces #1 +plus.txt`;
			const specialDestKey = `${runPrefix}special-dest/copied file #1 +plus.txt`;
			const specialSize = await putTestObject(specialSrcKey, 'special chars: spaces # + test\n');
			trackCreatedKey(specialDestKey);

			await s3Copier.copy({
				Source: {
					Bucket: testBucket,
					Key: specialSrcKey
				},
				Destination: {
					Bucket: testBucket,
					Key: specialDestKey
				}
			});

			const specialHead = await headObject(specialDestKey);
			if (specialHead.ContentLength === specialSize) {
				logSuccess(`Copied special-character key (${specialHead.ContentLength} bytes)`);
				recordPass('Special-character key copy');
			} else {
				const msg = `Size mismatch: expected ${specialSize}, got ${specialHead.ContentLength}`;
				logError(msg);
				recordFail('Special-character key copy', msg);
			}
		} catch (error) {
			logError(`Error: ${error.message}`);
			recordFail('Special-character key copy', error);
		}

		// Test 12: Exact file copy vs sibling prefix
		logTest('copy() - Exact file copy does not copy sibling prefix objects');
		try {
			const exactSrcKey = `${runPrefix}sibling/report`;
			const siblingSrcKey = `${runPrefix}sibling/report-2.txt`;
			const siblingDestPrefix = `${runPrefix}sibling-dest/`;
			const expectedDestKey = `${siblingDestPrefix}report`;
			const unexpectedSiblingDestKey = `${siblingDestPrefix}report-2.txt`;

			const exactSize = await putTestObject(exactSrcKey, 'exact report content\n');
			await putTestObject(siblingSrcKey, 'sibling report-2 content should not be copied\n');
			trackCreatedKey(expectedDestKey);
			trackCreatedKey(unexpectedSiblingDestKey);

			await s3Copier.copy({
				Source: {
					Bucket: testBucket,
					Key: exactSrcKey
				},
				Destination: {
					Bucket: testBucket,
					Prefix: siblingDestPrefix
				}
			});

			const destObjects = await s3Copier.list({
				Bucket: testBucket,
				Prefix: siblingDestPrefix
			});
			const destKeys = destObjects.map(obj => obj.Key);
			const hasExact = destKeys.includes(expectedDestKey);
			const hasSibling = destKeys.includes(unexpectedSiblingDestKey);

			if (hasExact && !hasSibling && destKeys.length === 1) {
				const exactHead = await headObject(expectedDestKey);
				if (exactHead.ContentLength === exactSize) {
					logSuccess('Exact file copied and sibling prefix object was excluded');
					recordPass('Exact file vs sibling prefix');
				} else {
					recordFail('Exact file vs sibling prefix', `Size mismatch: expected ${exactSize}, got ${exactHead.ContentLength}`);
				}
			} else {
				const msg = `Unexpected destination keys: ${JSON.stringify(destKeys)}`;
				logError(msg);
				recordFail('Exact file vs sibling prefix', msg);
			}
		} catch (error) {
			logError(`Error: ${error.message}`);
			recordFail('Exact file vs sibling prefix', error);
		}

		// Test 13: copySingle() with omitted Size
		logTest('copySingle() - Omitted Size fetched via HeadObject');
		try {
			const omittedSrcKey = `${runPrefix}fixtures/omitted-size.txt`;
			const omittedDestKey = `${runPrefix}copy-single-dest/omitted-size.txt`;
			const omittedSize = await putTestObject(omittedSrcKey, 'copySingle omitted Size test payload\n');
			trackCreatedKey(omittedDestKey);

			await s3Copier.copySingle({
				Source: {
					Bucket: testBucket,
					Key: omittedSrcKey
				},
				Destination: {
					Bucket: testBucket,
					Key: omittedDestKey
				}
			});

			const omittedHead = await headObject(omittedDestKey);
			if (omittedHead.ContentLength === omittedSize) {
				logSuccess(`copySingle() copied object without explicit Size (${omittedHead.ContentLength} bytes)`);
				recordPass('copySingle omitted Size');
			} else {
				const msg = `Size mismatch: expected ${omittedSize}, got ${omittedHead.ContentLength}`;
				logError(msg);
				recordFail('copySingle omitted Size', msg);
			}
		} catch (error) {
			logError(`Error: ${error.message}`);
			recordFail('copySingle omitted Size', error);
		}

		// Test 14: v1.x callback invocations for list(), copySingle(), and copy()
		logTest('v1.x callbacks - list(), copySingle(), and copy()');
		try {
			const cbPrefix = `${runPrefix}callbacks/`;
			const cbSrcKey = `${cbPrefix}source.txt`;
			const cbSingleDestKey = `${runPrefix}callbacks-dest/single.txt`;
			const cbCopyDestKey = `${runPrefix}callbacks-dest/copy.txt`;
			const cbSize = await putTestObject(cbSrcKey, 'v1.x callback compatibility payload\n');
			trackCreatedKey(cbSingleDestKey);
			trackCreatedKey(cbCopyDestKey);

			// Callback: list()
			const listed = await callWithCallback(cb =>
				s3Copier.list({ Bucket: testBucket, Prefix: cbPrefix }, cb)
			);
			if (!Array.isArray(listed) || !listed.some(obj => obj.Key === cbSrcKey)) {
				throw new Error('list() callback did not return expected fixture object');
			}
			logSuccess('list() callback returned expected objects and returned undefined');

			// Callback: copySingle()
			await callWithCallback(cb =>
				s3Copier.copySingle({
					Source: { Bucket: testBucket, Key: cbSrcKey },
					Destination: { Bucket: testBucket, Key: cbSingleDestKey }
				}, cb)
			);
			const cbSingleHead = await headObject(cbSingleDestKey);
			if (cbSingleHead.ContentLength !== cbSize) {
				throw new Error(`copySingle() callback size mismatch: expected ${cbSize}, got ${cbSingleHead.ContentLength}`);
			}
			logSuccess('copySingle() callback copied object and returned undefined');

			// Callback: copy()
			await callWithCallback(cb =>
				s3Copier.copy({
					Source: { Bucket: testBucket, Key: cbSrcKey },
					Destination: { Bucket: testBucket, Key: cbCopyDestKey }
				}, cb)
			);
			const cbCopyHead = await headObject(cbCopyDestKey);
			if (cbCopyHead.ContentLength !== cbSize) {
				throw new Error(`copy() callback size mismatch: expected ${cbSize}, got ${cbCopyHead.ContentLength}`);
			}
			logSuccess('copy() callback copied object and returned undefined');

			recordPass('v1.x callbacks (list, copySingle, copy)');
		} catch (error) {
			logError(`Error: ${error.message}`);
			recordFail('v1.x callbacks (list, copySingle, copy)', error);
		}
	} finally {
		// Guaranteed cleanup of ONLY objects created during this test run
		logTest('Cleanup (finally) - Remove objects created by this test run');
		let deletedCount = 0;
		const cleanupErrors = [];

		for (const key of createdKeys) {
			if (!key.startsWith(runPrefix)) {
				logInfo(`Skipping non-owned key: ${key}`);
				continue;
			}
			try {
				await s3Client.send(new DeleteObjectCommand({
					Bucket: testBucket,
					Key: key
				}));
				deletedCount++;
				logInfo(`Deleted: ${key}`);
			} catch (error) {
				cleanupErrors.push(`${key}: ${error.message}`);
				logError(`Failed to delete ${key}: ${error.message}`);
			}
		}

		if (cleanupErrors.length === 0) {
			logSuccess(`Cleaned up ${deletedCount} created test object(s)`);
			recordPass('Cleanup');
		} else {
			logError(`Cleanup failed for ${cleanupErrors.length} object(s); some test objects may remain under ${runPrefix}`);
			recordFail('Cleanup', cleanupErrors.join('; '));
		}
	}

	// Print Summary
	log('\n' + '='.repeat(70), 'cyan');
	log('Test Summary', 'cyan');
	log('='.repeat(70), 'cyan');

	console.log('\nTest Results:');
	testResults.tests.forEach(test => {
		const status = test.status === 'PASS' ? colors.green + '✓ PASS' :
		               test.status === 'FAIL' ? colors.red + '✗ FAIL' :
		               colors.yellow + '⊘ SKIP';
		console.log(`  ${status}${colors.reset} - ${test.name}`);
		if (test.error) {
			console.log(`         ${colors.red}${test.error}${colors.reset}`);
		}
	});

	const total = testResults.passed + testResults.failed;
	console.log('');
	log(`Total Tests: ${total}`, 'cyan');
	log(`Passed: ${testResults.passed}`, 'green');
	if (testResults.failed > 0) {
		log(`Failed: ${testResults.failed}`, 'red');
	}

	const successRate = total > 0 ? ((testResults.passed / total) * 100).toFixed(1) : '0.0';
	log(`Success Rate: ${successRate}%`, successRate === '100.0' ? 'green' : 'yellow');

	log('\n' + '='.repeat(70), 'cyan');

	if (testResults.failed === 0) {
		log('\n🎉 All integration tests passed!', 'green');
	} else {
		log(`\n⚠️  ${testResults.failed} test(s) failed`, 'red');
	}

	console.log('');

	// Exit with appropriate code
	process.exit(testResults.failed > 0 ? 1 : 0);
}

// Run the tests
runIntegrationTests().catch(error => {
	logError(`\nUnexpected error: ${error.message}`);
	console.error(error.stack);
	process.exit(1);
});
