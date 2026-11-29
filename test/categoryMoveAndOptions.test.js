// Moving categories in the admin, and options for products added by hand. Run with: npm test
const test = require("node:test");
const assert = require("node:assert/strict");

const { withAdminCategories, moveBranch, movedProductPath } = require("../src/utils/adminCategories");
const { cleanManualOptions } = require("../src/services/admin/adminProductService");

const tree = () => [
  { slug: "accessories", name: "Accessories", level: 1, path: ["accessories"] },
  { slug: "boxing-and-punching-bags", name: "Boxing", level: 2, parentSlug: "accessories", path: ["accessories", "boxing-and-punching-bags"] },
  { slug: "punching-bags", name: "Punching Bags", level: 3, parentSlug: "boxing-and-punching-bags", path: ["accessories", "boxing-and-punching-bags", "punching-bags"] },
  { slug: "cardio", name: "Cardio", level: 1, path: ["cardio"] },
  { slug: "treadmills", name: "Treadmills", level: 2, parentSlug: "cardio", path: ["cardio", "treadmills"] },
];
const bySlug = (list) => new Map(list.map((c) => [c.slug, c]));

test("move: a sub-category becomes its own category, its sub-categories come along", () => {
  const list = tree();
  assert.equal(moveBranch(list, "boxing-and-punching-bags", null), null);
  const c = bySlug(list);
  assert.deepEqual(c.get("boxing-and-punching-bags").path, ["boxing-and-punching-bags"]);
  assert.equal(c.get("boxing-and-punching-bags").level, 1);
  assert.equal(c.get("boxing-and-punching-bags").parentSlug, undefined);
  assert.deepEqual(c.get("punching-bags").path, ["boxing-and-punching-bags", "punching-bags"]);
  assert.equal(c.get("punching-bags").level, 2);
  assert.deepEqual(c.get("treadmills").path, ["cardio", "treadmills"], "others untouched");
});

test("move: refused when too deep or inside itself", () => {
  let list = tree();
  assert.match(moveBranch(list, "boxing-and-punching-bags", "treadmills"), /level 4/);
  assert.deepEqual(bySlug(list).get("punching-bags").path, tree()[2].path, "nothing changed");
  list = tree();
  assert.match(moveBranch(list, "accessories", "punching-bags"), /inside itself/);
  list = tree();
  assert.equal(moveBranch(list, "punching-bags", "cardio"), null, "a leaf can go anywhere 3 deep");
  assert.deepEqual(bySlug(list).get("punching-bags").path, ["cardio", "punching-bags"]);
});

test("move: products follow", () => {
  assert.deepEqual(
    movedProductPath(["accessories", "boxing-and-punching-bags", "punching-bags"], "boxing-and-punching-bags", ["boxing-and-punching-bags"]),
    ["boxing-and-punching-bags", "punching-bags"]
  );
  assert.deepEqual(movedProductPath(["cardio"], "boxing-and-punching-bags", ["x"]), ["cardio"]);
});

test("rebuild keeps a category moved in the admin (Metro still has it in the old place)", () => {
  const existing = [
    { slug: "boxing-and-punching-bags", level: 1, path: ["boxing-and-punching-bags"], adminLocked: ["parentSlug", "displayOrder"], displayOrder: 9 },
  ];
  const { categories, problems } = withAdminCategories(tree(), existing);
  const c = bySlug(categories);
  assert.deepEqual(problems, []);
  assert.deepEqual(c.get("boxing-and-punching-bags").path, ["boxing-and-punching-bags"]);
  assert.equal(c.get("boxing-and-punching-bags").displayOrder, 9);
  assert.deepEqual(c.get("punching-bags").path, ["boxing-and-punching-bags", "punching-bags"]);

  const tooDeep = [{ slug: "accessories", parentSlug: "treadmills", level: 3, path: ["cardio", "treadmills", "accessories"], adminLocked: ["parentSlug"] }];
  const result = withAdminCategories(tree(), tooDeep);
  assert.equal(result.problems.length, 1, "explained, left in Metro's place");
  assert.deepEqual(bySlug(result.categories).get("accessories").path, ["accessories"]);
});

test("options: dumbbell weights with their own prices; unknown choices refused", () => {
  const { options, variants } = cleanManualOptions({
    options: [{ name: " Weight ", values: ["2.5 kg", "5 kg", "7.5 kg", "5 kg", ""] }],
    variants: [
      { options: { Weight: "2.5 kg" }, sellingPrice: 499, mrp: 699 },
      { options: { Weight: "5 kg" }, sellingPrice: "899" },
      { options: { Weight: "7.5 kg" }, sellingPrice: 1299, inStock: false },
    ],
  });
  assert.deepEqual(options, [{ name: "Weight", values: ["2.5 kg", "5 kg", "7.5 kg"] }]);
  assert.deepEqual(variants.map((v) => [v.label, v.sellingPrice, v.mrp, v.inStock]), [
    ["2.5 kg", 499, 699, true],
    ["5 kg", 899, 899, true],
    ["7.5 kg", 1299, 1299, false],
  ]);
  assert.ok(variants.every((v) => v.variantId.startsWith("m")));

  assert.throws(() => cleanManualOptions({ options: [{ name: "Weight", values: ["5 kg"] }], variants: [{ options: { Weight: "6 kg" }, sellingPrice: 1 }] }), /Pick a Weight/);
  assert.throws(() => cleanManualOptions({ options: [{ name: "Weight", values: ["5 kg"] }], variants: [{ options: { Weight: "5 kg" }, sellingPrice: 0 }] }), /Enter a price/);
  assert.throws(() => cleanManualOptions({ options: [{ name: "Weight", values: ["5 kg"] }], variants: [] }), /at least one version/);
  assert.deepEqual(cleanManualOptions({ options: [], variants: [] }), { options: [], variants: [] });
});

test("options: two options (treadmill motor × colour), not every combination needed, ids kept", () => {
  const first = cleanManualOptions({
    options: [{ name: "Motor", values: ["2 HP", "3 HP"] }, { name: "Colour", values: ["Black", "Grey"] }],
    variants: [
      { options: { Motor: "2 HP", Colour: "Black" }, sellingPrice: 30000 },
      { options: { Motor: "3 HP", Colour: "Black" }, sellingPrice: 42000 },
    ],
  });
  assert.equal(first.variants[1].label, "3 HP / Black");
  const again = cleanManualOptions(
    { options: first.options, variants: first.variants.map((v) => ({ ...v, sellingPrice: v.sellingPrice + 1000 })) },
    first.variants
  );
  assert.deepEqual(again.variants.map((v) => v.variantId), first.variants.map((v) => v.variantId), "carts keep working");
  assert.throws(
    () => cleanManualOptions({ options: first.options, variants: [first.variants[0], first.variants[0]] }, first.variants),
    /twice/
  );
});

// ---- the admin action itself, over in-memory data
const Product = require("../src/models/Product");
const Category = require("../src/models/Category");
const Brand = require("../src/models/Brand");
const adminCategories = require("../src/services/admin/adminCategoryService");
const { findIn, matches } = require("./helpers/fakeQuery");

function fakeDb(t, categories, products) {
  const matchesProduct = (p, { $or, ...rest }) => matches(p, rest) && (!$or || $or.some((q) => matches(p, q)));
  t.mock.method(Category, "find", findIn(categories));
  t.mock.method(Category, "findOne", async (q) => categories.find((c) => c.slug === q.slug) || null);
  t.mock.method(Category, "bulkWrite", async (ops) =>
    ops.forEach(({ updateOne }) => {
      const c = categories.find((x) => x.slug === updateOne.filter.slug);
      Object.assign(c, updateOne.update.$set);
      for (const k of Object.keys(updateOne.update.$unset || {})) delete c[k];
    })
  );
  t.mock.method(Product, "find", (q) => ({ lean: async () => products.filter((p) => matchesProduct(p, q)).map((p) => ({ ...p })) }));
  t.mock.method(Product, "bulkWrite", async (ops) =>
    ops.forEach(({ updateOne }) => Object.assign(products.find((p) => p._id === updateOne.filter._id), updateOne.update.$set))
  );
  t.mock.method(Product, "aggregate", async () => []);
  t.mock.method(Brand, "find", findIn([]));
}

test("admin: make Boxing & Punching Bags its own category; products and sub-categories follow", async (t) => {
  const categories = tree().map((c, i) => ({ _id: `c${i}`, isActive: true, adminLocked: [], displayOrder: i, ...c }));
  const live = { isActive: true, visibility: "published", hiddenBy: "" };
  const products = [
    { _id: "p1", name: "Heavy bag", brandSlug: "x", categoryPath: ["accessories", "boxing-and-punching-bags", "punching-bags"], department: "accessories", ...live },
    { _id: "p2", name: "Gloves", brandSlug: "x", categoryPath: ["accessories", "boxing-and-punching-bags"], department: "accessories", ...live },
    { _id: "p3", name: "Mat", brandSlug: "x", categoryPath: ["accessories"], department: "accessories", ...live },
  ];
  fakeDb(t, categories, products);

  const result = await adminCategories.move("boxing-and-punching-bags", { parentSlug: null });
  assert.equal(result.level, 1);
  assert.equal(result.productsMoved, 2);
  assert.equal(result.subCategoriesMoved, 1);
  const boxing = categories.find((c) => c.slug === "boxing-and-punching-bags");
  assert.equal(boxing.parentSlug, undefined);
  assert.ok(boxing.adminLocked.includes("parentSlug"), "kept by the next rebuild");
  assert.deepEqual(categories.find((c) => c.slug === "punching-bags").path, ["boxing-and-punching-bags", "punching-bags"]);
  assert.deepEqual(
    [products[0].categoryPath, products[0].department, products[0].parentCategory, products[0].childCategory],
    [["boxing-and-punching-bags", "punching-bags"], "boxing-and-punching-bags", "punching-bags", ""]
  );
  assert.deepEqual(products[1].categoryPath, ["boxing-and-punching-bags"]);
  assert.deepEqual(products[2].categoryPath, ["accessories"], "the old parent's own products stay");

  await assert.rejects(adminCategories.move("boxing-and-punching-bags", { parentSlug: "treadmills" }), /level 4/);
  await assert.rejects(adminCategories.move("treadmills", { parentSlug: "missing" }), /no longer exists/);
});

test("admin: moving under a hidden category hides its products", async (t) => {
  const categories = tree().map((c, i) => ({ _id: `c${i}`, isActive: c.slug !== "cardio", adminLocked: [], ...c }));
  const products = [{ _id: "p1", name: "Bag", brandSlug: "x", categoryPath: ["accessories", "boxing-and-punching-bags", "punching-bags"], isActive: true, visibility: "published", hiddenBy: "" }];
  fakeDb(t, categories, products);
  const result = await adminCategories.move("punching-bags", { parentSlug: "cardio" });
  assert.equal(result.productsHidden, 1);
  assert.equal(products[0].hiddenBy, "admin-category");
});
