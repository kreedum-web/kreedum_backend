const Product = require("../models/Product");
const { remember } = require("./memoCache");

/**
 * How many products on the website each brand and each category has, from
 * ONE database query (cached 2 minutes).
 *
 * Replaces one count per brand (the brands page asked the database ~40
 * times) and two $lookup joins on the homepage that read every product.
 * A product counts for its department, parent and child category, the same
 * as before.
 */
const COUNTS_MS = 2 * 60 * 1000;

async function computeCounts() {
  const live = { visibility: "published", isActive: true };
  const [brands, categories] = await Promise.all([
    Product.aggregate([{ $match: live }, { $group: { _id: "$brandSlug", n: { $sum: 1 } } }]),
    Product.aggregate([
      { $match: live },
      { $project: { slugs: { $setUnion: [["$department", "$parentCategory", "$childCategory"]] } } },
      { $unwind: "$slugs" },
      { $group: { _id: "$slugs", n: { $sum: 1 } } },
    ]),
  ]);
  const toMap = (rows) => new Map(rows.filter((r) => r._id).map((r) => [r._id, r.n]));
  return { byBrand: toMap(brands), byCategory: toMap(categories) };
}

function catalogCounts() {
  return remember("catalog:counts", COUNTS_MS, computeCounts);
}

module.exports = catalogCounts;
