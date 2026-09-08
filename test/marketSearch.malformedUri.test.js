/**
 * Regression test for https://github.com/DoctorMcKay/node-steamcommunity/issues/198
 *
 * marketSearch() used to throw an uncaught "URIError: URI malformed" out of its HTTP response
 * handler when an item's market_hash_name contained a byte sequence that isn't valid
 * percent-encoded UTF-8. The parser decode stays strict; the search now reports such parse
 * failures through its existing error-first callback (once), stops paginating, and never
 * delivers a partial success.
 *
 * Run with: node test/marketSearch.malformedUri.test.js
 */

const assert = require('assert');
const SteamCommunity = require('../index.js');

function buildRow(appid, encodedName) {
	return '<a class="market_listing_row_link" href="https://steamcommunity.com/market/listings/' +
		appid + '/' + encodedName + '">' +
		'<img class="market_listing_item_img" src="https://community.cloudflare.steamstatic.com/economy/image/abc/62fx62f"/>' +
		'<div class="market_listing_their_price"><span class="market_table_value"><span class="normal_price">$1.00 USD</span></span></div>' +
		'<span class="market_listing_num_listings_qty">5</span>' +
		'</a>';
}

function makeBody(rowsHtml, start, pagesize, totalCount) {
	return {
		success: true,
		start: start,
		pagesize: pagesize,
		total_count: totalCount,
		results_html: rowsHtml
	};
}

// Installs an async (setImmediate) httpRequest stub that serves the supplied page bodies in order.
// Returns an object exposing how many requests were made.
function stubHttp(community, pages) {
	let state = {requestCount: 0};
	community.httpRequest = function(options, callback, source) {
		let body = pages[state.requestCount];
		state.requestCount++;
		// Deliver asynchronously to mirror real HTTP callbacks.
		setImmediate(function() {
			callback(null, {statusCode: 200}, body);
		});
	};
	return state;
}

let pending = 0;
function testCase(name, fn) {
	pending++;
	fn(function() {
		console.log('PASS: ' + name);
		pending--;
	});
}

// 1) Malformed UTF-8 lead byte (%DA followed by non-continuation) on the only page.
testCase('malformed UTF-8 name -> single error callback, one request', function(done) {
	let community = new SteamCommunity();
	let state = stubHttp(community, [makeBody(buildRow(570, 'Autograph%3A%20p%DA%29r'), 0, 100, 1)]);

	let calls = 0;
	community.marketSearch('anything', function(err, results) {
		calls++;
		assert.strictEqual(calls, 1, 'callback must fire exactly once');
		assert.ok(err instanceof Error, 'should get an Error');
		assert.strictEqual(results, undefined, 'no partial success payload');
		// Give any (incorrect) extra requests/callbacks a tick to surface before asserting.
		setImmediate(function() {
			assert.strictEqual(calls, 1, 'callback must not fire again');
			assert.strictEqual(state.requestCount, 1, 'no further requests after error');
			done();
		});
	});
});

// 2) Bad percent escape (%ZZ is not valid hex).
testCase('bad percent escape name -> error callback once', function(done) {
	let community = new SteamCommunity();
	let state = stubHttp(community, [makeBody(buildRow(730, 'Bad%ZZName'), 0, 100, 1)]);

	let calls = 0;
	community.marketSearch('anything', function(err, results) {
		calls++;
		assert.ok(err instanceof Error, 'should get an Error');
		assert.strictEqual(results, undefined, 'no partial success payload');
		setImmediate(function() {
			assert.strictEqual(calls, 1, 'callback must fire exactly once');
			assert.strictEqual(state.requestCount, 1, 'no further requests after error');
			done();
		});
	});
});

// 3) Valid encoded Unicode name -> decodes normally, success.
testCase('valid encoded Unicode name -> decoded success', function(done) {
	let community = new SteamCommunity();
	// "Tw★" encoded: star U+2605 -> %E2%98%85
	let state = stubHttp(community, [makeBody(buildRow(440, 'Tw%E2%98%85'), 0, 100, 1)]);

	let calls = 0;
	community.marketSearch('anything', function(err, results) {
		calls++;
		assert.ifError(err);
		assert.ok(Array.isArray(results));
		assert.strictEqual(results.length, 1);
		assert.strictEqual(results[0].appid, 440);
		assert.strictEqual(results[0].market_hash_name, 'Tw\u2605', 'name should be decoded, not double-encoded');
		setImmediate(function() {
			assert.strictEqual(calls, 1, 'callback must fire exactly once');
			assert.strictEqual(state.requestCount, 1);
			done();
		});
	});
});

// 4) Pagination: page 1 is fine, page 2 contains the malformed item.
//    Expect exactly one error callback, no third request, and no partial success.
testCase('malformed item on later page -> error once, stops paginating', function(done) {
	let community = new SteamCommunity();
	let page1 = makeBody(buildRow(570, 'Good%20Item'), 0, 100, 300);      // start 0, more pages remain
	let page2 = makeBody(buildRow(570, 'Autograph%3A%20p%DA%29r'), 100, 100, 300); // start 100, malformed, more pages remain
	let state = stubHttp(community, [page1, page2, makeBody(buildRow(570, 'Third%20Item'), 200, 100, 300)]);

	let calls = 0;
	community.marketSearch('anything', function(err, results) {
		calls++;
		assert.ok(err instanceof Error, 'should get an Error from the later page');
		assert.strictEqual(results, undefined, 'no partial success payload');
		setImmediate(function() {
			assert.strictEqual(calls, 1, 'callback must fire exactly once');
			assert.strictEqual(state.requestCount, 2, 'must stop after the failing page (no 3rd request)');
			done();
		});
	});
});

// A consumer's callback exception must propagate without a second invocation.
['Good%20Item', 'Bad%ZZName'].forEach(function(encodedName) {
	let community = new SteamCommunity();
	community.httpRequest = function(options, callback) {
		callback(null, {statusCode: 200}, makeBody(buildRow(570, encodedName), 0, 100, 1));
	};
	let calls = 0;
	let callbackError = new Error('consumer callback');
	assert.throws(function() {
		community.marketSearch('anything', function() {
			calls++;
			throw callbackError;
		});
	}, function(err) {
		return err === callbackError;
	});
	assert.strictEqual(calls, 1);
});

process.on('exit', function(code) {
	if (code === 0) {
		assert.strictEqual(pending, 0, 'all async test cases must complete');
		console.log('ALL PASS: marketSearch malformed-URI error propagation (issue #198)');
	}
});
