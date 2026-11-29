/**
 * Categories changed in the admin dashboard, kept by the catalogue rebuild
 * (npm run rebuild:catalog):
 *
 *   - categories created in the admin (addedBy "admin") are added to the tree,
 *     under their parent, so products can be placed in them. Metro doesn't
 *     have them, but they're never deleted by the rebuild.
 *   - edits to any category (name, menu order, shown / hidden, and where it
 *     sits: its parent) are listed in category.adminLocked and kept, like
 *     product edits. A moved category takes its sub-categories along, and
 *     the rebuild places products by the moved tree.
 */

// Category fields the admin can change (and lock). parentSlug ("moved") is
// handled on its own below: it changes the path of a whole branch.
const CATEGORY_LOCKABLE = ["name", "displayOrder", "isActive", "parentSlug"];
const MAX_LEVEL = 3;

/**
 * Put `slug` (and everything under it) under `parentSlug` (null = top level),
 * in a list of categories. Recomputes level, path and rootSlug of the branch.
 * Returns a reason when it can't be done (and changes nothing), else null.
 */
function moveBranch(categories, slug, parentSlug) {
  const bySlug = new Map(categories.map((c) => [c.slug, c]));
  const node = bySlug.get(slug);
  if (!node) return `"${slug}" not found`;
  const parent = parentSlug ? bySlug.get(parentSlug) : null;
  if (parentSlug && !parent) return `its new parent "${parentSlug}" no longer exists`;
  if (parent && (parent.slug === slug || (parent.path || []).includes(slug))) return "it can't go inside itself";

  const oldPath = node.path || [slug];
  const branch = categories.filter((c) => (c.path || [c.slug]).slice(0, oldPath.length).join("/") === oldPath.join("/"));
  const newBase = parent ? [...(parent.path || [parent.slug]), slug] : [slug];
  const deepest = Math.max(...branch.map((c) => (c.path || [c.slug]).length - oldPath.length));
  if (newBase.length + deepest > MAX_LEVEL) {
    return `it would make "${branch.find((c) => (c.path || []).length - oldPath.length === deepest)?.name || slug}" level ${newBase.length + deepest} (max ${MAX_LEVEL})`;
  }

  for (const c of branch) {
    c.path = [...newBase, ...(c.path || [c.slug]).slice(oldPath.length)];
    c.level = c.path.length;
    c.rootSlug = c.path[0];
  }
  if (parent) node.parentSlug = parent.slug;
  else delete node.parentSlug;
  return null;
}

/** Where a product in `oldPath` goes once the branch at `slug` moved to `newBase` (= the moved category's new path). */
function movedProductPath(oldPath = [], slug, newBase) {
  const at = oldPath.indexOf(slug);
  return at === -1 ? oldPath : [...newBase, ...oldPath.slice(at + 1)];
}

/**
 * @param {Array} categories          the tree (Metro's menu + categoryRules.js)
 * @param {Array} existingCategories  KreedumCommerce.categories now
 * @returns {{ categories: Array, problems: string[] }}
 */
function withAdminCategories(categories, existingCategories = []) {
  const result = categories.map((c) => ({ ...c }));
  const bySlug = new Map(result.map((c) => [c.slug, c]));
  const problems = [];

  // Admin-made categories, parents first (a new sub-category of a new category).
  const adminMade = existingCategories
    .filter((c) => c.addedBy === "admin" && !bySlug.has(c.slug))
    .sort((a, b) => (a.level || 1) - (b.level || 1));
  for (const c of adminMade) {
    const parent = c.parentSlug ? bySlug.get(c.parentSlug) : null;
    if (c.parentSlug && !parent) {
      problems.push(`Admin category "${c.slug}": its parent "${c.parentSlug}" no longer exists, so it's left out`);
      continue;
    }
    const doc = {
      name: c.name,
      slug: c.slug,
      level: parent ? parent.level + 1 : 1,
      parentSlug: parent ? parent.slug : undefined,
      rootSlug: parent ? parent.rootSlug || parent.path[0] : c.slug,
      path: parent ? [...parent.path, c.slug] : [c.slug],
      displayOrder: c.displayOrder || 0,
      supplierCategories: [],
      isActive: c.isActive !== false,
      addedBy: "admin",
      adminLocked: c.adminLocked || [],
    };
    if (doc.level > 3) {
      problems.push(`Admin category "${c.slug}" would be level ${doc.level} (max 3), so it's left out`);
      continue;
    }
    if (!doc.parentSlug) delete doc.parentSlug;
    result.push(doc);
    bySlug.set(doc.slug, doc);
  }

  // Locked edits on any category.
  const existingBySlug = new Map(existingCategories.map((c) => [c.slug, c]));
  for (const c of result) {
    const existing = existingBySlug.get(c.slug);
    for (const field of existing?.adminLocked || []) {
      if (field === "parentSlug") continue;
      if (CATEGORY_LOCKABLE.includes(field) && existing[field] !== undefined) c[field] = existing[field];
    }
    if (existing?.adminLocked?.length) c.adminLocked = existing.adminLocked;
  }

  // Categories moved in the admin (higher ones first, so a moved branch
  // inside a moved branch lands right).
  const moved = existingCategories
    .filter((c) => (c.adminLocked || []).includes("parentSlug") && bySlug.has(c.slug))
    .sort((a, b) => (a.path?.length || a.level || 1) - (b.path?.length || b.level || 1));
  for (const c of moved) {
    const current = bySlug.get(c.slug);
    if ((current.parentSlug || null) === (c.parentSlug || null)) continue;
    const reason = moveBranch(result, c.slug, c.parentSlug || null);
    if (reason) problems.push(`Category "${c.slug}" moved in the admin can't stay moved: ${reason}. It's back in Metro's place`);
  }
  return { categories: result, problems };
}

module.exports = { withAdminCategories, moveBranch, movedProductPath, CATEGORY_LOCKABLE, MAX_LEVEL };
