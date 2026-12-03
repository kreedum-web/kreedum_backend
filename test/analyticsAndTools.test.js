// Traffic insights (location, most viewed, time spent), copy a product, move many to a category. Run with: npm test
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");

const app = require("../src/app");
const PageView = require("../src/models/PageView");
const Product = require("../src/models/Product");
const Category = require("../src/models/Category");
const Brand = require("../src/models/Brand");
const SearchLog = require("../src/models/SearchLog");
const { recordTime, MAX_PAGE_MS } = require("../src/services/trackingService");
const { lookUp, regionName, queueLocation } = require("../src/utils/visitorLocation");
const stats = require("../src/services/admin/adminStatsService");
const products = require("../src/services/admin/adminProductService");

const lean = (rows) => ({ lean: async () => rows, sort: () => ({ lean: async () => rows }) });

test("location: from the internet address, in a helper that ends (Lucknow, UP)", async () => {
  const [[, place], [, none]] = await lookUp([["v1", "2405:201:6000::1"], ["v2", "not-an-ip"]]);
  assert.deepEqual(place, { country: "IN", region: "UP", city: "Lucknow" });
  assert.equal(none, null);
  assert.equal(regionName("IN", "UP"), "Uttar Pradesh");
  assert.equal(regionName("US", "CA"), "CA");
  queueLocation("v3", "127.0.0.1"); // own server / private: ignored, nothing queued (no timer keeps the test alive)
});

test("time on page: biggest number kept, 30 min at most, same visitor only, junk ignored", async (t) => {
  const calls = [];
  t.mock.method(PageView, "updateOne", async (q, u) => (calls.push({ q, u }), { matchedCount: 1 }));
  assert.equal(await recordTime({ id: "6650a1b2c3d4e5f6a7b8c9d0", visitorId: "visitor-12345678", ms: 42_000 }), true);
  assert.deepEqual(calls[0].u, { $max: { durationMs: 42_000 } });
  assert.equal(calls[0].q.visitorId, "visitor-12345678");
  await recordTime({ id: "6650a1b2c3d4e5f6a7b8c9d0", visitorId: "visitor-12345678", ms: 5 * 60 * 60 * 1000 });
  assert.equal(calls[1].u.$max.durationMs, MAX_PAGE_MS);
  assert.equal(await recordTime({ id: "nope", visitorId: "visitor-12345678", ms: 1000 }), false);
  assert.equal(await recordTime({ id: "6650a1b2c3d4e5f6a7b8c9d0", visitorId: "visitor-12345678", ms: "x" }), false);
  assert.equal(calls.length, 2);
});

test("POST /api/v1/track/time takes the browser's plain-text beacon", async (t) => {
  const calls = [];
  t.mock.method(PageView, "updateOne", async (q, u) => (calls.push(u), { matchedCount: 1 }));
  const status = await new Promise((resolve, reject) => {
    const server = app.listen(0, () => {
      const data = JSON.stringify({ id: "6650a1b2c3d4e5f6a7b8c9d0", visitorId: "visitor-12345678", ms: 12_500 });
      const req = http.request({ port: server.address().port, path: "/api/v1/track/time", method: "POST", headers: { "content-type": "text/plain;charset=UTF-8" } }, (res) => {
        res.resume();
        res.on("end", () => (server.close(), resolve(res.statusCode)));
      });
      req.on("error", reject);
      req.end(data);
    });
  });
  assert.equal(status, 204);
  assert.deepEqual(calls[0], { $max: { durationMs: 12_500 } });
});

test("insights: states, most viewed with names, top searches, time per visit", async (t) => {
  t.mock.method(PageView, "aggregate", async (pipeline) => {
    const m = pipeline[0].$match;
    if (m.country === "IN") return [{ _id: "UP", visitors: 12, views: 40 }];
    if (m.city) return [{ _id: { city: "Lucknow", region: "UP", country: "IN" }, visitors: 9 }];
    if (m.country) return [{ _id: "IN", visitors: 14 }];
    if (String(m.path) === String(/^\/products\/[^/]+$/)) return [{ _id: "/products/hex-dumbbell", views: 30, visitors: 20, avgMs: 45_400 }];
    if (String(m.path) === String(/^\/categories\/[^/]+$/)) return [{ _id: "/categories/dumbbells", views: 18, visitors: 11, avgMs: null }];
    if (m.path) return [];
    if (m.sessionId) return [{ _id: null, visits: 10, avgMs: 185_000, avgPages: 3.46, totalMs: 1_850_000 }];
    if (m.durationMs) return [{ _id: null, avgMs: 52_000, pages: 34 }];
    return [];
  });
  t.mock.method(SearchLog, "aggregate", async () => [{ _id: "treadmill", searches: 25, noResults: 0 }]);
  t.mock.method(Product, "find", () => lean([{ slug: "hex-dumbbell", name: "Hex Dumbbell", brand: "Kreedum", thumbnail: "x.jpg", sellingPrice: 899 }]));
  t.mock.method(Category, "find", () => lean([{ slug: "dumbbells", name: "Dumbbells" }]));
  t.mock.method(Brand, "find", () => lean([]));

  const r = await stats.insights({ day: { $gte: "2026-11-01" } }, new Date("2026-11-01"));
  assert.deepEqual(r.locations.states[0], { code: "UP", name: "Uttar Pradesh", visitors: 12, views: 40 });
  assert.equal(r.locations.cities[0].region, "Uttar Pradesh");
  assert.equal(r.topProducts[0].name, "Hex Dumbbell");
  assert.equal(r.topProducts[0].avgSeconds, 45);
  assert.equal(r.topCategories[0].name, "Dumbbells");
  assert.equal(r.topCategories[0].avgSeconds, null, "no time measured yet");
  assert.deepEqual(r.topSearches[0], { term: "treadmill", searches: 25, noResults: 0 });
  assert.deepEqual(r.time, { visits: 10, avgVisitSeconds: 185, avgPagesPerVisit: 3.5, totalHours: 0.5, avgPageSeconds: 52 });
});

test("copy a product: hidden copy added here, own version ids, original untouched", async (t) => {
  const original = {
    _id: "6650a1b2c3d4e5f6a7b8c9d0", supplier: "metro", name: "Hex Dumbbell", sku: "HX-5", brand: "Kreedum", brandSlug: "kreedum",
    categoryPath: ["strength", "dumbbells"], department: "strength", parentCategory: "dumbbells", sellingPrice: 899, mrp: 999,
    images: ["a.jpg"], thumbnail: "a.jpg", options: [{ name: "Weight", values: ["5 kg"] }],
    variants: [{ variantId: "v1", options: { Weight: "5 kg" }, sellingPrice: 899, sku: "HX-5-5" }], isActive: true, visibility: "published",
  };
  t.mock.method(Product, "findById", (id) => (id === original._id ? lean(original) : lean(created)));
  t.mock.method(Product, "exists", async () => null);
  t.mock.method(Product, "findOne", () => lean(null));
  let created;
  t.mock.method(Product, "create", async (doc) => {
    created = { ...doc, _id: "6650a1b2c3d4e5f6a7b8c9d1", save: async () => {} };
    return created;
  });
  t.mock.method(Product, "updateMany", async () => ({}));
  t.mock.method(Product, "aggregate", async () => []);
  t.mock.method(Category, "bulkWrite", async () => ({}));
  t.mock.method(Brand, "bulkWrite", async () => ({}));
  t.mock.method(Category, "updateMany", async () => ({}));
  t.mock.method(Brand, "updateMany", async () => ({}));

  await products.duplicate(original._id);
  assert.equal(created.name, "Hex Dumbbell (copy)");
  assert.equal(created.supplier, "manual");
  assert.equal(created.sku, "");
  assert.equal(created.isActive, false);
  assert.equal(created.hiddenBy, "admin");
  assert.deepEqual(created.categoryPath, ["strength", "dumbbells"]);
  assert.deepEqual(created.images, ["a.jpg"]);
  assert.notEqual(created.variants[0].variantId, "v1");
  assert.equal(created.variants[0].sellingPrice, 899);
  assert.equal(original.variants[0].variantId, "v1");
});

test("move many to a category: needs a filter, counts first, Metro products keep it", async (t) => {
  await assert.rejects(products.bulkSetCategory({ filters: {}, categorySlug: "dumbbells" }), /at least one filter/);
  const list = [
    { _id: "p1", supplier: "metro", name: "A", brandSlug: "k", categoryPath: ["strength"], isActive: true, visibility: "published", hiddenBy: "" },
    { _id: "p2", supplier: "manual", name: "B", brandSlug: "k", categoryPath: ["strength", "dumbbells"], isActive: true, visibility: "published", hiddenBy: "" },
  ];
  t.mock.method(Category, "findOne", () => lean({ slug: "dumbbells", name: "Dumbbells", path: ["strength", "dumbbells"] }));
  t.mock.method(Category, "find", () => lean([{ slug: "strength", name: "Strength", isActive: true }, { slug: "dumbbells", name: "Dumbbells", isActive: true }]));
  t.mock.method(Brand, "find", () => lean([{ slug: "k", isActive: true }]));
  t.mock.method(Product, "find", () => lean(list));
  const writes = [];
  t.mock.method(Product, "bulkWrite", async (ops) => writes.push(...ops));
  t.mock.method(Product, "aggregate", async () => []);
  t.mock.method(Product, "updateMany", async () => ({}));
  t.mock.method(Category, "bulkWrite", async () => ({}));
  t.mock.method(Brand, "bulkWrite", async () => ({}));
  t.mock.method(Category, "updateMany", async () => ({}));
  t.mock.method(Brand, "updateMany", async () => ({}));

  const count = await products.bulkSetCategory({ filters: { brand: "k" }, categorySlug: "dumbbells", dryRun: true });
  assert.deepEqual([count.matched, count.changed, count.already], [2, 1, 1]);
  assert.equal(writes.length, 0, "count only");

  const done = await products.bulkSetCategory({ filters: { brand: "k" }, categorySlug: "dumbbells" });
  assert.equal(done.changed, 1);
  assert.equal(writes.length, 1);
  const { $set, $addToSet } = writes[0].updateOne.update;
  assert.deepEqual($set.categoryPath, ["strength", "dumbbells"]);
  assert.equal($set.parentCategory, "dumbbells");
  assert.ok($addToSet.adminLocked.$each.includes("categoryPath"), "kept when the catalogue syncs");
});

test("traffic periods: today by hour, a whole month, this month up to today", async (t) => {
  const matches = [];
  t.mock.method(PageView, "aggregate", async (pipeline) => {
    matches.push(pipeline[0].$match);
    if (pipeline[1]?.$group?._id?.$hour) return [{ _id: 9, views: 12, visitors: 5 }, { _id: 11, views: 3, visitors: 2 }];
    return [];
  });
  t.mock.method(PageView, "distinct", async () => []);
  t.mock.method(SearchLog, "aggregate", async (pipeline) => (matches.push({ search: pipeline[0].$match }), []));
  for (const model of [Product, Category, Brand]) t.mock.method(model, "find", () => lean([]));

  const now = new Date("2026-12-03T07:00:00Z"); // 12:30 pm in India
  const today = await stats.traffic({ days: 1 }, now);
  assert.equal(today.period.label, "Today");
  assert.equal(today.byHour.length, 13, "0:00 to 12:00");
  assert.deepEqual(today.byHour[9], { hour: 9, visitors: 5, pageViews: 12 });

  matches.length = 0;
  const november = await stats.traffic({ month: "2026-11" }, now);
  assert.equal(november.period.label, "November 2026");
  assert.equal(november.byDay.length, 30);
  assert.deepEqual(matches[0].day, { $gte: "2026-11-01", $lte: "2026-11-30" });
  const search = matches.find((m) => m.search).search.at;
  assert.equal(search.$lt.toISOString(), "2026-11-30T18:30:00.000Z", "searches up to the end of 30 Nov, India time");
  assert.equal(november.byHour, null);

  const december = await stats.traffic({ month: "2026-12" }, now);
  assert.equal(december.byDay.length, 3, "1 to 3 December so far");
  await assert.rejects(stats.traffic({ month: "2027-01" }, now), /hasn't started/);
});
