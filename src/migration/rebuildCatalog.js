/**
 * Rebuild the website catalogue (KreedumCommerce) from the scraped
 * supplier data (kreedum_supplier_sync), in one go:
 *
 *   products       Metro Sports (collection `products`)
 *   catalog_feed   Aerofit and Cockatoo products to sell, built by the scraper
 *                  (`npm run publish:build`), in the same shape as Metro's
 *
 *   1. categories  — Metro's menu tree, plus our own tweaks (src/config/categoryRules.js)
 *   2. products    — department / parentCategory / childCategory from that same tree
 *   3. brands      — from the products, with real product counts
 *
 * Replaces running migrate:categories, migrate:products, migrate:normalize-brands,
 * migrate:brands and migrate:enrich-products one after another.
 *
 *   npm run rebuild:catalog              dry run: prints what would change, writes nothing
 *   npm run rebuild:catalog -- --apply   writes the changes
 *
 * Safe for a live site:
 *   - products are matched by sourceUrl and updated in place, so their _id
 *     (used by carts, wishlists and orders) never changes
 *   - marketing and analytics fields are never overwritten: isFeatured,
 *     isBestSeller, isNewArrival, isTrending, badge, displayOrder, viewCount,
 *     enquiryCount, popularityScore, stockStatus, availabilityMessage
 *   - brand logo / description / featured are kept
 *   - products that disappeared from their supplier's feed are hidden, never
 *     deleted; a supplier with no products in this run (e.g. catalog_feed not
 *     built yet) is left alone, its products are not hidden
 *   - categories that are not in Metro's menu (or added by categoryRules.js)
 *     ARE deleted (they are generated data); the dry run lists them first
 *
 * Needs the scraper's category tree: run `npm run categories` in the scraper first.
 */
require("../config/bootstrap");

const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");

const connectDatabase = require("../config/database");
const connectSupplierDatabase = require("../config/supplierDatabase");

const Product = require("../models/Product");
const Category = require("../models/Category");
const Brand = require("../models/Brand");

const generateSlug = require("../utils/generateSlug");
const generateKeywords = require("../utils/generateKeywords");
const extractSpecifications = require("../utils/extractSpecifications");
const { variantsFromSupplier } = require("../utils/productVariants");
const { productImageUrls, isOwnImage, withOwnImages } = require("../utils/productImages");
const ImageAsset = require("../models/ImageAsset");
const { reconcileVisibility } = require("../utils/productVisibility");
const { isHiddenBrand, applyRenameToSupplierProduct } = require("../utils/brandRules");
const { withCategoryRules, movedCategoryPath } = require("../utils/categoryRules");
const { withAdminCategories } = require("../utils/adminCategories");

const SUPPLIER = "metrosports"; // Metro's products; catalog_feed products carry their own `supplier`
const FEED_COLLECTION = "catalog_feed";
const supplierOf = (p) => p.supplier || SUPPLIER;
const DEFAULT_AVAILABILITY = "Contact Kreedum Sports for product availability.";

// ===================================================================
// PURE PLANNING (no database) — exported for testing
// ===================================================================

/** Meta description: up to ~160 characters, cut at a sentence or word, never mid-word. */
function seoDescription(text = "") {
  const clean = String(text).replace(/\s+/g, " ").trim();
  if (clean.length <= 160) return clean;
  const sentenceEnd = clean.slice(0, 160).search(/[.!?][^.!?]*$/);
  if (sentenceEnd > 80) return clean.slice(0, sentenceEnd + 1);
  const cut = clean.slice(0, 157);
  return cut.slice(0, cut.lastIndexOf(" ")) + "…";
}

const leafSlug = (slug = "") => String(slug || "").replace(/\/+$/, "").split("/").pop();

function buildCategoryDocs(supplierCategories) {
  return supplierCategories
    .filter((node) => node.isActive !== false && node.level)
    .sort((a, b) => a.level - b.level || a.displayOrder - b.displayOrder)
    .map((node) => ({
      name: node.name,
      slug: node.slug,
      level: node.level,
      parentSlug: node.parentSlug || undefined,
      rootSlug: node.rootSlug || node.path?.[0] || node.slug,
      path: node.path,
      displayOrder: node.displayOrder || 0,
      supplierCategories: [node.sourceSlug || node.slug],
      addedBy: "",
      isActive: true,
    }));
}

function uniqueSlug(base, url, used) {
  let slug = base || "product";
  if (used.has(slug)) {
    const urlSlug = generateSlug(new URL(url).pathname.split("/").filter(Boolean).pop() || "");
    slug = `${slug}-${urlSlug}`;
  }
  let n = 2;
  while (used.has(slug)) slug = `${base}-${n++}`;
  used.add(slug);
  return slug;
}

/**
 * @param {object} sp       supplier product (kreedum_supplier_sync.products)
 * @param {Map} tree        slug -> category node
 * @param {object} existing current KreedumCommerce product with the same sourceUrl, if any
 * @param {Set} usedSlugs   website slugs already taken
 */
function buildProduct(original, tree, existing, usedSlugs, issues) {
  const leaf = leafSlug(original.categorySlug);
  const node = tree.get(leaf);
  let categoryPath = node?.path?.length ? node.path : original.categoryPath || [];

  // src/config/categoryRules.js: e.g. boxing gloves into their own sub-category.
  const moved = node ? movedCategoryPath({ name: original.name, categoryPath }, tree) : null;
  if (moved) categoryPath = moved;

  // src/config/brandRules.js: products we sell under our own name.
  const sp = applyRenameToSupplierProduct(original, categoryPath);

  if (!node) issues.push({ code: "category_not_in_menu", url: sp.url, category: sp.categorySlug });

  const name = (sp.name || "").trim();
  const sku = sp.sku || "";
  const brand = (sp.brand || "").trim();

  const baseSlug = sku ? `${generateSlug(name)}-${generateSlug(sku)}` : generateSlug(name);
  const slug = uniqueSlug(baseSlug, sp.url, usedSlugs);

  const mrp = Number(sp.mrp) || 0;
  const sellingPrice = Number(sp.sellingPrice) || mrp;
  const discountPercent = mrp > sellingPrice && sellingPrice > 0 ? Math.round(((mrp - sellingPrice) / mrp) * 100) : 0;

  const features = sp.features || [];
  const { specifications, highlights } = extractSpecifications(features);

  // Weight / size options, each with its own price (the scraper's sellingPrice
  // is already the cheapest one).
  const { options, variants, maxPrice } = variantsFromSupplier(sp, sellingPrice);

  const categoryWords = categoryPath.map((slug) => tree.get(slug)?.name).filter(Boolean);
  const searchKeywords = [
    ...new Set([
      ...generateKeywords({ name, brand, sku, categorySlug: categoryPath.at(-1) || leaf }),
      ...categoryWords.map((w) => w.toLowerCase()),
    ]),
  ];

  const active = sp.status === "active";
  let visibility = brand && node ? "published" : "hidden";
  if (existing?.visibility === "draft") visibility = "draft"; // set by hand, keep it
  if (!active) visibility = "hidden";
  // src/config/brandRules.js: brands kept in the database but not on the website.
  const hiddenByBrand = Boolean(brand) && isHiddenBrand(generateSlug(brand));
  if (hiddenByBrand) visibility = "hidden";

  if (!brand) issues.push({ code: "no_brand_hidden", url: sp.url });

  // Metro shows no price (e.g. flooring, priced per area): sell on enquiry.
  const priceOnRequest = !sellingPrice;
  if (priceOnRequest) issues.push({ code: "price_on_request", url: sp.url });

  const descriptionText = sp.descriptionText || "";

  return {
    $set: {
      supplier: supplierOf(sp),
      supplierProductId: String(sp._id || ""),
      sourceUrl: sp.url,
      lastSyncedAt: sp.lastScrapedAt || new Date(),

      name,
      slug,
      sku,
      brand: brand || "Unknown",
      brandSlug: brand ? generateSlug(brand) : "unknown",

      department: categoryPath[0] || "",
      parentCategory: categoryPath[1] || "",
      childCategory: categoryPath[2] || "",
      categoryPath,

      mrp,
      sellingPrice,
      discountPercent,
      maxPrice,

      options,
      variants,

      thumbnail: sp.thumbnail || sp.images?.[0] || "",
      images: sp.images || [],

      descriptionHtml: sp.descriptionHtml || "",
      descriptionText,

      features,
      highlights,
      specifications,

      warranty: specifications.Warranty || "",
      maxUserWeight: specifications["Max User Weight"] || "",
      dimensions: specifications.Dimensions || "",
      weight: specifications.Weight || "",

      searchKeywords,
      seo: {
        title: `${name} | Kreedum Sports Lucknow`,
        description: seoDescription(sp.shortDescription || descriptionText) || `${name} available at Kreedum Sports Lucknow.`,
        keywords: searchKeywords,
      },

      visibility,
      hiddenBy: hiddenByBrand ? "brand-rule" : "",
      isActive: active,
      ...(priceOnRequest ? { stockStatus: "enquiry_only" } : {}),
    },
    $setOnInsert: {
      ...(priceOnRequest ? {} : { stockStatus: "in_stock" }),
      availabilityMessage: DEFAULT_AVAILABILITY,
      countryOfOrigin: "India",
      isFeatured: false,
      isBestSeller: false,
      isNewArrival: false,
      isTrending: false,
      badge: "",
      displayOrder: 0,
      viewCount: 0,
      enquiryCount: 0,
      popularityScore: 0,
      syncVersion: 1,
    },
  };
}

/**
 * What the admin dashboard changed wins over Metro's data:
 *   - a brand switched off there keeps all its products hidden
 *   - fields edited by hand (product.adminLocked: price, name, photos,
 *     on/off …) keep their current value
 */
function keepAdminChoices(update, existing, adminHiddenBrands = new Set(), hiddenCategories = new Set()) {
  const $set = update.$set;
  const locked = new Set(existing?.adminLocked || []);
  for (const field of locked) {
    if (existing[field] !== undefined) $set[field] = existing[field];
  }
  // A brand switched off or a category hidden in the admin keeps the product
  // hidden; one hidden only for them comes back once they're on again.
  reconcileVisibility($set, { hiddenBrands: adminHiddenBrands, hiddenCategories });
  return update;
}

function withAdminBrandAndCategory(sp, existing, tree) {
  const locked = new Set(existing?.adminLocked || []);
  const out = { ...sp };
  const leaf = existing?.categoryPath?.at(-1);
  if (locked.has("categoryPath") && leaf && tree.has(leaf)) out.categorySlug = leaf;
  if (locked.has("brand") && existing.brand) out.brand = existing.brand;
  return out;
}


/**
 * Work out every change without touching the database.
 */
function planRebuild({
  supplierCategories,
  supplierProducts,
  existingProducts = [],
  existingCategories = [],
  existingBrands = [],
  imageMap = new Map(), // supplier photo -> our Cloudinary copy (npm run images:upload)
}) {
  const issues = [];
  // Brands switched off in the admin dashboard stay off.
  const adminHiddenBrands = new Set(existingBrands.filter((b) => b.adminHidden).map((b) => b.slug));

  // ---------- categories (Metro's menu + src/config/categoryRules.js)
  const metroCategories = buildCategoryDocs(supplierCategories);
  if (!metroCategories.length) {
    throw new Error("No category tree in kreedum_supplier_sync. Run `npm run categories` in the scraper first.");
  }
  const withRules = withCategoryRules(metroCategories);
  withRules.problems.forEach((message) => issues.push({ code: "category_rule_problem", message }));
  // Categories made / edited in the admin dashboard are kept (src/utils/adminCategories.js).
  const { categories, problems: adminProblems } = withAdminCategories(withRules.categories, existingCategories);
  adminProblems.forEach((message) => issues.push({ code: "admin_category_problem", message }));
  const tree = new Map(categories.map((c) => [c.slug, c]));
  // Categories hidden in the admin: their products stay off the website.
  const hiddenCategories = new Set(categories.filter((c) => c.isActive === false).map((c) => c.slug));
  const staleCategories = existingCategories.filter((c) => !tree.has(c.slug)).map((c) => c.slug);

  // ---------- products
  const existingByUrl = new Map(existingProducts.map((p) => [p.sourceUrl, p]));
  // A product Metro renamed is still the same website product (same _id).
  const findExisting = (sp) =>
    existingByUrl.get(sp.url) || (sp.previousUrls || []).map((u) => existingByUrl.get(u)).find(Boolean);
  const supplierUrls = new Set(supplierProducts.flatMap((p) => [p.url, ...(p.previousUrls || [])]));

  // Slugs held by products that stay as they are (not from this supplier feed).
  const usedSlugs = new Set(existingProducts.filter((p) => !supplierUrls.has(p.sourceUrl)).map((p) => p.slug));

  // Products already on the website go first, so they keep their web address
  // (slug) when a new product has the same name; then Metro before the
  // catalog_feed suppliers; then by link, so every run gives the same result.
  const rank = (x) => (x.existing ? 0 : 2) + (supplierOf(x.sp) === SUPPLIER ? 0 : 1);
  const products = supplierProducts
    .map((sp) => ({ sp, existing: findExisting(sp) }))
    .sort((a, b) => rank(a) - rank(b) || a.sp.url.localeCompare(b.sp.url))
    .map(({ sp, existing }) => {
      // Photos already copied to our Cloudinary are used instead of the supplier's.
      const withImages = withOwnImages(sp, imageMap);
      // Brand / category chosen in the admin: build the product with them, so
      // its visibility, menu path and search words follow the admin's choice.
      const update = buildProduct(withAdminBrandAndCategory(withImages, existing, tree), tree, existing, usedSlugs, issues);
      return { sp, existing, update: keepAdminChoices(update, existing, adminHiddenBrands, hiddenCategories) };
    });

  // Hide products gone from their supplier's feed, but only for suppliers that
  // are in this run: an empty feed never hides a whole supplier.
  const suppliersInRun = new Set(supplierProducts.map(supplierOf));
  const removed = existingProducts.filter(
    (p) =>
      p.sourceUrl &&
      suppliersInRun.has(supplierOf(p)) &&
      !supplierUrls.has(p.sourceUrl) &&
      (p.isActive || p.visibility === "published")
  );

  // ---------- counts (what the website will show)
  // Products this run doesn't touch (added by hand in the admin, or from a
  // supplier with no feed this time) stay as they are, so they count too.
  const removedIds = new Set(removed.map((p) => String(p._id)));
  const untouched = existingProducts.filter(
    (p) => !(p.sourceUrl && supplierUrls.has(p.sourceUrl)) && !removedIds.has(String(p._id))
  );
  const built = products.map((p) => p.update.$set);
  const visible = [...built, ...untouched].filter((p) => p.isActive && p.visibility === "published");

  const categoryCounts = new Map(categories.map((c) => [c.slug, 0]));
  for (const p of visible) {
    for (const slug of p.categoryPath || []) categoryCounts.set(slug, (categoryCounts.get(slug) || 0) + 1);
  }

  const brandCounts = new Map();
  for (const p of visible) {
    if (p.brand === "Unknown") continue;
    const entry = brandCounts.get(p.brandSlug) || { name: p.brand, count: 0 };
    entry.count++;
    brandCounts.set(p.brandSlug, entry);
  }
  const staleBrands = existingBrands.filter((b) => !brandCounts.has(b.slug)).map((b) => b.slug);

  return {
    categories: categories.map((c) => ({ ...c, productCount: categoryCounts.get(c.slug) || 0 })),
    staleCategories,
    products,
    removed,
    brands: [...brandCounts].map(([slug, { name, count }]) => ({ slug, name, productCount: count })),
    staleBrands,
    issues,
    summary: {
      categories: categories.length,
      emptyCategories: categories.filter((c) => !categoryCounts.get(c.slug)).map((c) => c.slug),
      staleCategories,
      products: products.length,
      productsWithOptions: products.filter((p) => p.update.$set.variants.length).length,
      // > 0: run `npm run images:upload -- --apply` after the rebuild
      photosNotInOwnStorage: new Set(
        products.flatMap((p) => productImageUrls(p.update.$set)).filter((url) => !isOwnImage(url))
      ).size,
      newProducts: products.filter((p) => !p.existing).length,
      visibleProducts: visible.length,
      hiddenProducts: built.filter((p) => !(p.isActive && p.visibility === "published")).length,
      untouchedProducts: untouched.length, // e.g. added by hand in the admin
      productsRemovedFromMetro: removed.length, // gone from their supplier's feed (name kept for the dashboard)
      productsBySupplier: [...suppliersInRun].reduce(
        (acc, s) => ({ ...acc, [s]: products.filter((p) => supplierOf(p.sp) === s).length }),
        {}
      ),
      slugChanges: products.filter((p) => p.existing && p.existing.slug !== p.update.$set.slug).length,
      brands: brandCounts.size,
      staleBrands,
      issues: issues.reduce((acc, i) => ({ ...acc, [i.code]: (acc[i.code] || 0) + 1 }), {}),
    },
  };
}

// ===================================================================
// DATABASE
// ===================================================================

async function applyPlan(plan) {
  // ---------- categories
  await Category.bulkWrite(
    plan.categories.map((c) => ({
      updateOne: { filter: { slug: c.slug }, update: { $set: c }, upsert: true },
    })),
    { ordered: false }
  );
  if (plan.staleCategories.length) {
    await Category.deleteMany({ slug: { $in: plan.staleCategories } });
  }
  console.log(`✅ Categories: ${plan.categories.length} saved, ${plan.staleCategories.length} removed`);

  // ---------- products
  // Free the slugs that are about to move, so the unique slug index never
  // sees two products holding the same slug mid-update.
  const moving = plan.products.filter((p) => p.existing && p.existing.slug !== p.update.$set.slug);
  for (let i = 0; i < moving.length; i += 500) {
    await Product.bulkWrite(
      moving.slice(i, i + 500).map((p) => ({
        updateOne: { filter: { _id: p.existing._id }, update: { $set: { slug: `rebuild-tmp-${p.existing._id}` } } },
      })),
      { ordered: false }
    );
  }

  let upserted = 0;
  let modified = 0;
  const errors = [];
  for (let i = 0; i < plan.products.length; i += 500) {
    try {
      const result = await Product.bulkWrite(
        plan.products.slice(i, i + 500).map((p) => ({
          updateOne: {
            filter: p.existing ? { _id: p.existing._id } : { sourceUrl: p.sp.url },
            update: p.update,
            upsert: true,
          },
        })),
        { ordered: false }
      );
      upserted += result.upsertedCount;
      modified += result.modifiedCount;
    } catch (error) {
      upserted += error.result?.upsertedCount || 0;
      modified += error.result?.modifiedCount || 0;
      for (const e of error.writeErrors || [error]) errors.push(e.errmsg || e.message);
    }
  }

  if (plan.removed.length) {
    await Product.updateMany(
      { _id: { $in: plan.removed.map((p) => p._id) } },
      { $set: { isActive: false, visibility: "hidden" } }
    );
  }
  console.log(`✅ Products: ${upserted} new, ${modified} updated, ${plan.removed.length} hidden (gone from their supplier)`);
  if (errors.length) {
    console.log(`❌ ${errors.length} product writes failed, first ones:`);
    errors.slice(0, 5).forEach((e) => console.log("   ", e));
  }

  // ---------- brands
  await Brand.bulkWrite(
    plan.brands.map((b) => ({
      updateOne: {
        filter: { slug: b.slug },
        update: {
          $set: { name: b.name, slug: b.slug, productCount: b.productCount, isActive: true },
          $setOnInsert: {
            logo: "",
            description: "",
            featured: false,
            seo: {
              title: `${b.name} Sports & Gym Equipment | Kreedum Sports Lucknow`,
              description: `Explore ${b.name} gym and sports equipment available at Kreedum Sports Lucknow.`,
              keywords: [b.name, `${b.name} Sports`, `${b.name} Gym Equipment`, "Lucknow", "Kreedum Sports"],
            },
          },
        },
        upsert: true,
      },
    })),
    { ordered: false }
  );
  if (plan.staleBrands.length) {
    await Brand.updateMany({ slug: { $in: plan.staleBrands } }, { $set: { productCount: 0, isActive: false } });
  }
  console.log(`✅ Brands: ${plan.brands.length} active, ${plan.staleBrands.length} deactivated`);
}

/** Check the result the way the website will read it. */
async function verify() {
  const [categories, products] = await Promise.all([
    Category.find({}).lean(),
    Product.find({ isActive: true, visibility: "published" }, { department: 1, parentCategory: 1, childCategory: 1, brandSlug: 1 }).lean(),
  ]);
  const slugs = new Set(categories.map((c) => c.slug));

  const orphanProducts = products.filter(
    (p) => !slugs.has(p.department) || (p.parentCategory && !slugs.has(p.parentCategory)) || (p.childCategory && !slugs.has(p.childCategory))
  ).length;
  const emptyCategories = categories.filter((c) => !c.productCount).map((c) => c.slug);
  const orphanCategories = categories.filter((c) => c.parentSlug && !slugs.has(c.parentSlug)).map((c) => c.slug);

  console.log("============ CHECK ============");
  console.log(`Categories in menu          : ${categories.length}`);
  console.log(`Visible products            : ${products.length}`);
  console.log(`Products outside the menu   : ${orphanProducts}${orphanProducts ? "  ❌" : "  ✅"}`);
  console.log(`Categories with no parent   : ${orphanCategories.length}${orphanCategories.length ? "  ❌ " + orphanCategories.join(", ") : "  ✅"}`);
  console.log(`Categories with no products : ${emptyCategories.length}${emptyCategories.length ? "  ⚠️ " + emptyCategories.join(", ") : "  ✅"}`);
  console.log("===============================");
}

async function main() {
  const apply = process.argv.includes("--apply");

  await connectDatabase();
  const supplier = await connectSupplierDatabase();

  const supplierCategories = await supplier.collection("categories").find({ supplier: SUPPLIER, isActive: true }).toArray();
  const metroProducts = await supplier.collection("products").find({ supplier: SUPPLIER }).toArray();
  // Aerofit / Cockatoo products to sell (scraper: npm run publish:build). Missing collection = none.
  const feedProducts = await supplier.collection(FEED_COLLECTION).find({ status: "active" }).toArray();
  const supplierProducts = [...metroProducts, ...feedProducts];
  console.log(
    `📦 ${metroProducts.length} Metro products + ${feedProducts.length} from ${FEED_COLLECTION} (${[
      ...new Set(feedProducts.map(supplierOf)),
    ].join(", ") || "none"})`
  );

  const [existingProducts, existingCategories, existingBrands, imageAssets] = await Promise.all([
    // adminLocked + the fields it can lock: hand edits from the admin dashboard are kept.
    Product.find({}, {
      sourceUrl: 1, supplier: 1, slug: 1, visibility: 1, isActive: 1, adminLocked: 1, name: 1, mrp: 1, sellingPrice: 1,
      discountPercent: 1, maxPrice: 1, variants: 1, hiddenBy: 1, images: 1, thumbnail: 1,
      brand: 1, brandSlug: 1, department: 1, parentCategory: 1, childCategory: 1, categoryPath: 1,
      // description & specifications edited in the admin
      descriptionText: 1, descriptionHtml: 1, features: 1, highlights: 1, specifications: 1,
      warranty: 1, maxUserWeight: 1, dimensions: 1, weight: 1, countryOfOrigin: 1,
    }).lean(),
    // Full documents: admin-made categories and admin edits are kept.
    Category.find({}).lean(),
    Brand.find({}, { slug: 1, adminHidden: 1 }).lean(),
    ImageAsset.find({}, { sourceUrl: 1, url: 1 }).lean(),
  ]);
  const imageMap = new Map(imageAssets.map((asset) => [asset.sourceUrl, asset.url]));

  const plan = planRebuild({
    supplierCategories,
    supplierProducts,
    existingProducts,
    existingCategories,
    existingBrands,
    imageMap,
  });

  console.log("========== REBUILD PLAN ==========");
  console.log(JSON.stringify(plan.summary, null, 2));
  fs.writeFileSync("rebuild-report.json", JSON.stringify({ summary: plan.summary, issues: plan.issues }, null, 2));
  console.log(`📝 Details in ${path.resolve("rebuild-report.json")}`);

  if (!apply) {
    console.log("Dry run — nothing was written. Back up KreedumCommerce, then re-run with --apply.");
  } else {
    await applyPlan(plan);
    await verify();
    if (plan.summary.photosNotInOwnStorage) {
      console.log(
        `📷 ${plan.summary.photosNotInOwnStorage} photos still load from the supplier. Copy them with: npm run images:upload -- --apply`
      );
    }
  }

  await mongoose.disconnect();
  await supplier.close();
}

if (require.main === module) {
  main().catch(async (error) => {
    console.error("❌", error.message);
    await mongoose.disconnect().catch(() => {});
    process.exit(1);
  });
}

module.exports = { planRebuild, buildCategoryDocs, keepAdminChoices };