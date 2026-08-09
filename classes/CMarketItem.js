var SteamCommunity = require('../index.js');
var Cheerio = require('cheerio');

SteamCommunity.prototype.getMarketItem = function(appid, hashName, currency, callback) {
	if (typeof currency == "function") {
		callback = currency;
		currency = 1;
	}
	var self = this;
	this.httpRequest({
		"uri": "https://steamcommunity.com/market/listings/" + appid + "/" + encodeURIComponent(hashName),
		// The new market page only embeds its JSON data in uncompressed responses
		"gzip": false
	}, function(err, response, body) {
		if (err) {
			callback(err);
			return;
		}

		var $ = Cheerio.load(body);
		if($('.market_listing_table_message') && $('.market_listing_table_message').text().trim() == 'There are no listings for this item.') {
			callback(new Error("There are no listings for this item."));
			return;
		}

		var item = new CMarketItem(appid, hashName, self, body, $);
		item.updatePrice(currency, function(err) {
			if(err) {
				callback(err);
			} else {
				callback(null, item);
			}
		});
	}, "steamcommunity");
};

function CMarketItem(appid, hashName, community, body, $) {
	this._appid = appid;
	this._hashName = hashName;
	this._community = community;
	this._$ = $;

	this._country = "US";
	var match = body.match(/var g_strCountryCode = "([^"]+)";/);
	if(match) {
		this._country = match[1];
	}

	this._language = "english";
	match = body.match(/var g_strLanguage = "([^"]+)";/);
	if(match) {
		this._language = match[1];
	}

	this.commodity = false;
	match = body.match(/Market_LoadOrderSpread\(\s*(\d+)\s*\);/);
	if(match) {
		this.commodity = true;
		this.commodityID = parseInt(match[1], 10);
	}

	this.medianSalePrices = null;
	match = body.match(/var line1=([^;]+);/);
	if(match) {
		try {
			this.medianSalePrices = JSON.parse(match[1]);
			this.medianSalePrices = this.medianSalePrices.map(function(item) {
				return {
					"hour": new Date(item[0]),
					"price": item[1],
					"quantity": parseInt(item[2], 10)
				};
			});
		} catch(e) {
			// ignore
		}
	}

	this.firstAsset = null;
	this.assets = null;
	match = body.match(/var g_rgAssets = (.*);/);
	if (match) {
		try {
			this.assets = JSON.parse(match[1]);
			this.assets = this.assets[appid];
			this.assets = this.assets[Object.keys(this.assets)[0]];
			this.firstAsset = this.assets[Object.keys(this.assets)[0]];
		} catch (e) {
			// ignore
		}
	}

	this.quantity = 0;
	this.lowestPrice = 0;

	this._isNewMarketPage = false;
	this._loadFailed = false;
	this._orderbook = null;
	this._bucketPrice = false;
	var loaderDataMatch = body.match(/SSR\.loaderData\s*=\s*([\s\S]*?);\s*window\.SSR\.client/);
	if (loaderDataMatch) {
		// The new market page is server-side rendered and embeds its data as JSON
		this._isNewMarketPage = true;
		try {
			var loaderData = JSON.parse(loaderDataMatch[1]);
			var pageData = JSON.parse(loaderData[3]);
			this.commodity = pageData.bCommodity === true;

			if (pageData.success === false) {
				this._loadFailed = true;
			}

			var renderContextMatch = body.match(/SSR\.renderContext\s*=\s*JSON\.parse\(("(?:\\.|[^"\\])*")\);/);
			if (renderContextMatch) {
				var renderContext = JSON.parse(JSON.parse(renderContextMatch[1]));
				var queries = JSON.parse(renderContext.queryData).queries || [];
				var i, queryHash;
				for (i = 0; i < queries.length; i++) {
					queryHash = JSON.parse(queries[i].queryHash);
					if (queryHash[0] == "market" && queryHash[1] == "orderbook" && queryHash[2] == appid && queryHash[3] == hashName) {
						this._orderbook = queries[i].state && queries[i].state.data;
						break;
					}
				}

				if (!this._orderbook && !this.commodity) {
					// This item belongs to a group page and only the group's fallback item has an embedded order book
					var buckets = pageData.buckets || [];
					for (i = 0; i < buckets.length; i++) {
						if (buckets[i].bucket_id == hashName && buckets[i].min_price) {
							this.lowestPrice = parseInt(buckets[i].min_price, 10) / 100;
							this._bucketPrice = true;
							break;
						}
					}
				}
			}

			var browseContext = JSON.parse(loaderData[0]).storeBrowseContext || {};
			this._country = browseContext.country || this._country;
			this._language = browseContext.language || this._language;
		} catch (e) {
			// ignore
		}
	}
	// TODO: Buying listings and placing buy orders
}

CMarketItem.prototype.updatePrice = function (currency, callback) {
	if (this._loadFailed) {
		callback && callback(new Error("There are no listings for this item."));
		return;
	}

	if (this.commodity) {
		this.updatePriceForCommodity(currency, callback);
	} else {
		this.updatePriceForNonCommodity(currency, callback);
	}
};

CMarketItem.prototype.updatePriceForCommodity = function(currency, callback) {
	if(!this.commodity) {
		throw new Error("Cannot update price for non-commodity item");
	}

	if (this._orderbook) {
		// The new market page embeds the order book in the page itself
		this.quantity = parseInt(this._orderbook.cSellOrders, 10) || 0;
		this.buyQuantity = parseInt(this._orderbook.cBuyOrders, 10) || 0;
		this.lowestPrice = parseInt(this._orderbook.amtMinSellOrder, 10) || 0;
		this.highestBuyOrder = parseInt(this._orderbook.amtMaxBuyOrder, 10) || 0;

		if(callback) {
			callback(null);
		}

		return;
	}

	if (this._isNewMarketPage) {
		// The order book couldn't be read from the new market page, and it no longer provides an item_nameid
		if(callback) {
			callback(new Error("Unable to parse order book data from market page"));
		}

		return;
	}

	var self = this;
	this._community.httpRequest({
		"uri": "https://steamcommunity.com/market/itemordershistogram?country=US&language=english&currency=" + currency + "&item_nameid=" + this.commodityID,
		"json": true
	}, function(err, response, body) {
		if (err) {
			callback(err);
			return;
		}

		if(body.success != 1) {
			if(callback) {
				callback(new Error("Error " + body.success));
			}

			return;
		}

		var match = (body.sell_order_summary || '').match(/<span class="market_commodity_orders_header_promote">(\d+)<\/span>/);
		if(match) {
			self.quantity = parseInt(match[1], 10);
		}

		self.buyQuantity = 0;
		match = (body.buy_order_summary || '').match(/<span class="market_commodity_orders_header_promote">(\d+)<\/span>/);
		if(match) {
			self.buyQuantity = parseInt(match[1], 10);
		}

		self.lowestPrice = parseInt(body.lowest_sell_order, 10);
		self.highestBuyOrder = parseInt(body.highest_buy_order, 10);

		// TODO: The tables?
		if(callback) {
			callback(null);
		}
	}, "steamcommunity");
};

CMarketItem.prototype.updatePriceForNonCommodity = function (currency, callback) {
	if(this.commodity) {
		throw new Error("Cannot update price for commodity item");
	}

	if (this._orderbook) {
		// The new market page embeds the order book in the page itself
		this.quantity = parseInt(this._orderbook.cSellOrders, 10) || 0;
		this.lowestPrice = (parseInt(this._orderbook.amtMinSellOrder, 10) || 0) / 100;

		callback && callback(null);
		return;
	}

	if (this._isNewMarketPage) {
		if (this._bucketPrice) {
			// The new market page only embeds an order book for one item per group; the lowest price
			// for other items in the group was already read from their bucket in the constructor
			callback && callback(null);
		} else {
			callback && callback(new Error("Unable to parse order book data from market page"));
		}

		return;
	}

	var self = this;
	this._community.httpRequest({
		"uri": "https://steamcommunity.com/market/listings/" +
			this._appid + "/" +
			encodeURIComponent(this._hashName) +
			"/render/?query=&start=0&count=10&country=US&language=english&currency=" + currency,
		"json": true
	}, function(err, response, body) {
		if (err) {
			callback(err);
			return;
		}

		if (body.success != 1) {
			callback && callback(new Error("Error " + body.success));
			return;
		}

		var match = body.total_count;
		if (match) {
			self.quantity = parseInt(match, 10);
		}

		var lowestPrice;
		var $ = Cheerio.load(body.results_html);
		match = $(".market_listing_price.market_listing_price_with_fee");
		if (match) {
			for (var i = 0; i < match.length; i++) {
				lowestPrice = parseFloat($(match[i]).text().replace(",", ".").replace(/[^\d.]/g, ''));
				if (!isNaN(lowestPrice)) {
					self.lowestPrice = lowestPrice;
					break;
				}
			}
		}

		callback && callback(null);
	}, "steamcommunity");
};
