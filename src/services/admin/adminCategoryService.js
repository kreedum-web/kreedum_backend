const Category = require("../../models/Category");
const Product = require("../../models/Product");
const HttpError = require("../../utils/httpError");
const generateSlug = require("../../utils/generateSlug");
const { CATEGORY_LOCKABLE, moveBranch, movedProductPath } = require("../../utils/adminCategories");
const { refreshVisibility } = require("../../utils/productVisibility");

/**
 * Categories in the admin dashboard.
 *
 *   - create a category anywhere (top level, or under a category up to 3 levels)
 *   - rename, reorder, show / hide any category
 *   - move any category (with its sub-categories and products) under another
 *     one, or make it a top-level category
 *   - delete only categories made in the admin, when they hold no products
 *     and no sub-categories (Metro's categories can be hidden instead)
 *
 * The catalogue rebuild (npm run rebuild:catalog) keeps all of this: admin-made
 * categories stay, and edits to Metro's categories are locked (adminLocked).
 */

const cleanName = (v) => {
  const name = String(v || "").replace(/\s+/g, " ").trim();
  if (name.length < 2) throw new HttpError(400, "Category name is too short.");
  if (name.length > 60) throw new HttpError(400, "Category name is too long (max 60 characters).");
  return name;
};

function item(c, counts, allCounts, bySlug) {
  const n = counts.get(c.slug) || { total: 0, live: 0 };
  const path = c.path || [c.slug];
  return {
    id: String(c._id),
    name: c.name,
    slug: c.slug,
    level: c.level,
    parentSlug: c.parentSlug || null,
    path,
    displayOrder: c.displayOrder || 0,
    isActive: c.isActive !== false,
    // A category above it is hidden, so it's off the website too.
    hiddenByParent: path.slice(0, -1).some((slug) => bySlug.get(slug)?.isActive === false),
    addedBy: c.addedBy || "",
    fromAdmin: c.addedBy === "admin",
    adminLocked: c.adminLocked || [],
    // With a brand / department filter: that brand's / department's products only.
    liveProducts: n.live,
    totalProducts: n.total,
    // Every product in it, whatever the filter (a category can only be deleted when 0).
    allProducts: allCounts.get(c.slug)?.total || 0,
  };
}

/** Products per category (each counts in its category and every category above it). */
async function countProducts(match = {}) {
  const counts = await Product.aggregate([
    ...(Object.keys(match).length ? [{ $match: match }] : []),
    { $unwind: "$categoryPath" },
    {
      $group: {
        _id: "$categoryPath",
        total: { $sum: 1 },
        live: { $sum: { $cond: [{ $and: ["$isActive", { $eq: ["$visibility", "published"] }] }, 1, 0] } },
      },
    },
  ]);
  return new Map(counts.map((c) => [c._id, { total: c.total, live: c.live }]));
}

class AdminCategoryService {
  /**
   * Every category, parents before children, with product counts.
   * @param {{ brand?: string, department?: string }} filters count only that brand's / department's products
   */
  async list({ brand = "", department = "" } = {}) {
    const match = {};
    if (brand) match.brandSlug = String(brand);
    if (department) match.department = String(department);
    const filtered = Object.keys(match).length > 0;

    const [categories, allCounts, filteredCounts] = await Promise.all([
      Category.find({}).lean(),
      countProducts(),
      filtered ? countProducts(match) : null,
    ]);
    const counts = filteredCounts || allCounts;
    const bySlug = new Map(categories.map((c) => [c.slug, c]));

    // Sort by the menu: parent's order first, then the child's.
    const key = (c) =>
      (c.path || [c.slug]).map((slug) => {
        const node = bySlug.get(slug);
        return `${String(node?.displayOrder ?? 0).padStart(4, "0")}:${node?.name || slug}`;
      });
    const sorted = [...categories].sort((a, b) => {
      const ka = key(a);
      const kb = key(b);
      for (let i = 0; i < Math.max(ka.length, kb.length); i++) {
        if (ka[i] === undefined) return -1;
        if (kb[i] === undefined) return 1;
        const cmp = ka[i].localeCompare(kb[i]);
        if (cmp) return cmp;
      }
      return 0;
    });
    return sorted.map((c) => item(c, counts, allCounts, bySlug));
  }

  async #findOrFail(slug) {
    const category = await Category.findOne({ slug });
    if (!category) throw new HttpError(404, "Category not found.");
    return category;
  }

  /** body: { name, parentSlug (null/"" = top level), displayOrder? } */
  async create(body = {}) {
    const name = cleanName(body.name);
    const parentSlug = body.parentSlug ? String(body.parentSlug) : null;
    const parent = parentSlug ? await Category.findOne({ slug: parentSlug }).lean() : null;
    if (parentSlug && !parent) throw new HttpError(400, "Parent category not found.");
    const level = parent ? (parent.level || 1) + 1 : 1;
    if (level > 3) throw new HttpError(400, "Categories go 3 levels deep at most: pick a higher parent.");

    // Same name under the same parent = already there.
    const siblings = await Category.find(parent ? { parentSlug } : { level: 1 }).lean();
    if (siblings.some((c) => c.name.toLowerCase() === name.toLowerCase())) {
      throw new HttpError(409, `"${name}" already exists there.`);
    }

    const base = generateSlug(name) || "category";
    let slug = base;
    for (let n = 2; await Category.exists({ slug }); n++) slug = `${base}-${n}`;

    const displayOrder =
      body.displayOrder !== undefined && body.displayOrder !== ""
        ? Number(body.displayOrder) || 0
        : Math.max(-1, ...siblings.map((c) => c.displayOrder || 0)) + 1;

    const doc = await Category.create({
      name,
      slug,
      level,
      ...(parent ? { parentSlug: parent.slug } : {}),
      rootSlug: parent ? parent.rootSlug || parent.path?.[0] || parent.slug : slug,
      path: parent ? [...(parent.path || [parent.slug]), slug] : [slug],
      displayOrder,
      supplierCategories: [],
      isActive: true,
      addedBy: "admin",
      adminLocked: [],
      productCount: 0,
    });
    return (await this.list()).find((c) => c.slug === doc.slug);
  }

  /** body: { name?, displayOrder?, isActive? } */
  async update(slug, body = {}) {
    const category = await this.#findOrFail(slug);
    const changed = [];
    if (body.name !== undefined) {
      const name = cleanName(body.name);
      if (name !== category.name) {
        category.name = name;
        changed.push("name");
      }
    }
    if (body.displayOrder !== undefined) {
      const order = Number(body.displayOrder) || 0;
      if (order !== category.displayOrder) {
        category.displayOrder = order;
        changed.push("displayOrder");
      }
    }
    if (body.isActive !== undefined) {
      const active = Boolean(body.isActive);
      if (active !== (category.isActive !== false)) {
        category.isActive = active;
        changed.push("isActive");
      }
    }
    let products = { hidden: 0, shown: 0 };
    if (changed.length) {
      category.adminLocked = [...new Set([...(category.adminLocked || []), ...changed.filter((f) => CATEGORY_LOCKABLE.includes(f))])];
      await category.save();
      // Hidden category: its products (and its sub-categories' products) go off
      // the website too. Shown again: they come back, except those switched off
      // on their own page or whose brand is off.
      if (changed.includes("isActive")) products = await refreshVisibility({ categoryPath: slug });
    }
    return { ...(await this.list()).find((c) => c.slug === slug), productsHidden: products.hidden, productsShown: products.shown };
  }

  /**
   * Move a category, with everything under it, to a new place.
   * body: { parentSlug }  the new parent's slug, or null / "" for top level.
   *
   * Its sub-categories come along (e.g. Accessories › Boxing & Punching Bags
   * › Punching Bags becomes Boxing & Punching Bags › Punching Bags), and so
   * do its products. Web addresses (/categories/<slug>) stay the same.
   * Categories go 3 levels deep at most.
   */
  async move(slug, body = {}) {
    const category = await this.#findOrFail(slug);
    const parentSlug = body.parentSlug ? String(body.parentSlug) : null;
    if ((category.parentSlug || null) === parentSlug) return (await this.list()).find((c) => c.slug === slug);

    const all = await Category.find({}).lean();
    const plain = all.map((c) => ({ slug: c.slug, name: c.name, level: c.level, parentSlug: c.parentSlug, path: c.path?.length ? [...c.path] : [c.slug], rootSlug: c.rootSlug }));
    const reason = moveBranch(plain, slug, parentSlug);
    if (reason) throw new HttpError(400, `Can't move "${category.name}" there: ${reason}.`);

    const name = category.name.toLowerCase();
    const sameName = all.find(
      (c) => c.slug !== slug && (parentSlug ? c.parentSlug === parentSlug : c.level === 1) && c.name.toLowerCase() === name
    );
    if (sameName) throw new HttpError(409, `There's already a "${sameName.name}" there.`);

    const oldPath = category.path?.length ? category.path : [slug];
    const newBase = plain.find((c) => c.slug === slug).path;

    // 1. The category and its sub-categories.
    const before = new Map(all.map((c) => [c.slug, (c.path || []).join("/")]));
    const branch = plain.filter((c) => before.get(c.slug) !== c.path.join("/") || c.slug === slug);
    const siblings = all.filter((c) => (parentSlug ? c.parentSlug === parentSlug : c.level === 1));
    await Category.bulkWrite(
      branch.map((c) => {
        const $set = { path: c.path, level: c.level, rootSlug: c.rootSlug };
        const update = { $set };
        if (c.slug === slug) {
          // At the end of its new list, until reordered.
          $set.displayOrder = Math.max(-1, ...siblings.map((x) => x.displayOrder || 0)) + 1;
          if (parentSlug) $set.parentSlug = parentSlug;
          else update.$unset = { parentSlug: 1 };
          // Kept by the catalogue rebuild (Metro has it in its old place).
          $set.adminLocked = [...new Set([...(category.adminLocked || []), "parentSlug", "displayOrder"])];
        }
        return { updateOne: { filter: { slug: c.slug }, update } };
      })
    );

    // 2. Its products (and those of its sub-categories).
    const products = await Product.find({ categoryPath: slug }, { categoryPath: 1 }).lean();
    if (products.length) {
      await Product.bulkWrite(
        products.map((p) => {
          const path = movedProductPath(p.categoryPath, slug, newBase);
          return {
            updateOne: {
              filter: { _id: p._id },
              update: { $set: { categoryPath: path, department: path[0] || "", parentCategory: path[1] || "", childCategory: path[2] || "" } },
            },
          };
        })
      );
    }

    // 3. Under a hidden category now? Its products follow (and the other way round).
    const visibility = await refreshVisibility({ categoryPath: slug });
    return {
      ...(await this.list()).find((c) => c.slug === slug),
      from: oldPath,
      productsMoved: products.length,
      subCategoriesMoved: branch.length - 1,
      productsHidden: visibility.hidden,
      productsShown: visibility.shown,
    };
  }

  /** Only admin-made categories, empty and without sub-categories. */
  async remove(slug) {
    const category = await this.#findOrFail(slug);
    if (category.addedBy !== "admin") {
      throw new HttpError(400, "This category comes from the supplier's menu: hide it instead of deleting it.");
    }
    if (await Category.exists({ parentSlug: slug })) {
      throw new HttpError(409, "Delete or move its sub-categories first.");
    }
    const products = await Product.countDocuments({ categoryPath: slug });
    if (products) {
      throw new HttpError(409, `It still has ${products} product${products === 1 ? "" : "s"}: move them to another category first.`);
    }
    await Category.deleteOne({ _id: category._id });
    return { deleted: slug };
  }

  /** Forget the admin's edits on a supplier category (the next rebuild restores Metro's values). */
  async reset(slug) {
    const category = await this.#findOrFail(slug);
    category.adminLocked = [];
    await category.save();
    return (await this.list()).find((c) => c.slug === slug);
  }
}

module.exports = new AdminCategoryService();
