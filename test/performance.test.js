// Fewer database queries for the website's shared pages. Run with: npm test
const test = require("node:test");
const assert = require("node:assert/strict");

const Product = require("../src/models/Product");
const Brand = require("../src/models/Brand");
const Category = require("../src/models/Category");
const { remember, forgetAll } = require("../src/utils/memoCache");

const lean = (rows) => ({ sort: () => ({ lean: async () => rows }), lean: async () => rows });

const products = [
  { brandSlug: "aerofit", department: "cardio", parentCategory: "treadmills", childCategory: "home-treadmills", visibility: "published", isActive: true },
  { brandSlug: "aerofit", department: "cardio", parentCategory: "bikes", childCategory: "", visibility: "published", isActive: true },
  { brandSlug: "cockatoo", department: "strength", parentCategory: "dumbbells", childCategory: "", visibility: "published", isActive: true },
  { brandSlug: "cockatoo", department: "strength", parentCategory: "dumbbells", childCategory: "", visibility: "hidden", isActive: false },
];

function fakeCatalog(t) {
  const calls = { aggregate: 0, count: 0 };
  t.mock.method(Product, "aggregate", async (pipeline) => {
    calls.aggregate++;
    const live = products.filter((p) => p.visibility === "published" && p.isActive);
    const counts = new Map();
    const add = (k) => k && counts.set(k, (counts.get(k) || 0) + 1);
    if (pipeline.some((s) => s.$unwind)) live.forEach((p) => new Set([p.department, p.parentCategory, p.childCategory]).forEach(add));
    else live.forEach((p) => add(p.brandSlug));
    return [...counts].map(([_id, n]) => ({ _id, n }));
  });
  t.mock.method(Product, "countDocuments", async () => (calls.count++, 0));
  t.mock.method(Product, "find", () => lean([]));
  t.mock.method(Brand, "find", () => lean([{ name: "Aerofit", slug: "aerofit" }, { name: "Cockatoo", slug: "cockatoo" }, { name: "Empty", slug: "empty" }]));
  t.mock.method(Category, "find", () => lean([{ name: "Cardio", slug: "cardio", level: 1 }, { name: "Strength", slug: "strength", level: 1 }]));
  return calls;
}

test("cache: one database call for many visitors at once; forgetAll starts again", async () => {
  forgetAll();
  let runs = 0;
  const slow = () => new Promise((r) => setTimeout(() => r(++runs), 20));
  const answers = await Promise.all(Array.from({ length: 10 }, () => remember("x", 60_000, slow)));
  assert.deepEqual(new Set(answers), new Set([1]));
  assert.equal(await remember("x", 60_000, slow), 1, "saved");
  forgetAll();
  assert.equal(await remember("x", 60_000, slow), 2, "asked again after an admin change");
  await assert.rejects(remember("y", 60_000, async () => { throw new Error("db down"); }));
  assert.equal(await remember("y", 60_000, async () => "ok"), "ok", "a failure isn't saved");
});

test("brands page: counts from one query instead of one per brand", async (t) => {
  forgetAll();
  const calls = fakeCatalog(t);
  const brands = await require("../src/services/brandService").getAllBrands();
  assert.deepEqual(brands.map((b) => [b.slug, b.productCount]), [["aerofit", 2], ["cockatoo", 1], ["empty", 0]]);
  assert.equal(calls.count, 0, "no count per brand");
  await require("../src/services/brandService").getAllBrands();
  assert.equal(calls.aggregate, 2, "second visitor: nothing asked");
});

test("homepage: departments and popular brands counted the same way as before, no joins", async (t) => {
  forgetAll();
  fakeCatalog(t);
  const home = require("../src/services/homepageService");
  const cats = await home.getCategories();
  assert.deepEqual(cats.map((c) => [c.slug, c.productCount]), [["cardio", 2], ["strength", 1]]);
  const brands = await home.getPopularBrands(2);
  assert.deepEqual(brands.map((b) => b.slug), ["aerofit", "cockatoo"]);
});
