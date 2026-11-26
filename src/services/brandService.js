const Brand = require('../models/Brand');
const Product = require('../models/Product');
const Category = require('../models/Category');
const getCatalogImages = require('../utils/catalogImages');
const catalogCounts = require('../utils/catalogCounts');
const { remember } = require('../utils/memoCache');

const LIST_MS = 2 * 60 * 1000;

class BrandService {
  // Get all brands with product counts (one count query for all brands,
  // whole list cached 2 minutes, see src/utils/memoCache.js)
  async getAllBrands() {
    return remember('brands:all', LIST_MS, async () => {
      const [brands, images, counts] = await Promise.all([
        // Inactive brands (hidden in src/config/brandRules.js, or no products) stay off the site.
        Brand.find({ isActive: { $ne: false } }).sort({ name: 1 }).lean(),
        getCatalogImages(),
        catalogCounts(),
      ]);

      return brands.map((brand) => ({
        ...brand,
        productCount: counts.byBrand.get(brand.slug) || 0,
        // logo: Cloudinary logo (npm run brands:logos), '' when there's none.
        // image: the logo, else a product photo (kept for older website versions)
        logo: brand.logo || '',
        image: brand.logo || images.byBrand.get(brand.slug) || '',
      }));
    });
  }

  // Get brand by slug
  async getBrandBySlug(slug) {
    const brand = await Brand.findOne({ slug, isActive: { $ne: false } }).lean();

    if (!brand) return null;

    // The three counts at the same time, not one after another.
    const live = { brandSlug: slug, visibility: 'published', isActive: true };
    const [totalProducts, featuredProducts, bestSellers] = await Promise.all([
      Product.countDocuments(live),
      Product.countDocuments({ ...live, isFeatured: true }),
      Product.countDocuments({ ...live, isBestSeller: true }),
    ]);
    const stats = { totalProducts, featuredProducts, bestSellers };

    // Which departments / categories this brand has products in, with counts,
    // in the website menu order — for the brand page's category filter.
    const [products, categoryDocs] = await Promise.all([
      Product.find(
        { brandSlug: slug, visibility: 'published', isActive: true },
        { department: 1, parentCategory: 1 }
      ).lean(),
      Category.find({ level: { $in: [1, 2] } }, { slug: 1, name: 1, level: 1, displayOrder: 1 }).lean(),
    ]);

    const info = new Map(categoryDocs.map((c) => [c.slug, c]));
    const departments = new Map();

    for (const product of products) {
      if (!info.has(product.department)) continue;
      if (!departments.has(product.department)) {
        departments.set(product.department, { productCount: 0, categories: new Map() });
      }
      const dept = departments.get(product.department);
      dept.productCount++;
      if (info.has(product.parentCategory)) {
        dept.categories.set(product.parentCategory, (dept.categories.get(product.parentCategory) || 0) + 1);
      }
    }

    const byMenuOrder = (a, b) => (info.get(a.slug).displayOrder || 0) - (info.get(b.slug).displayOrder || 0);

    const categories = [...departments]
      .map(([deptSlug, dept]) => ({
        slug: deptSlug,
        name: info.get(deptSlug).name,
        productCount: dept.productCount,
        children: [...dept.categories]
          .map(([catSlug, productCount]) => ({ slug: catSlug, name: info.get(catSlug).name, productCount }))
          .sort(byMenuOrder),
      }))
      .sort(byMenuOrder);

    const images = await getCatalogImages();

    return {
      ...brand,
      image: brand.logo || images.byBrand.get(brand.slug) || '',
      stats,
      categories,
    };
  }

  // Products by brand
  async getBrandProducts(slug, query) {
    const page = Number(query.page) || 1;
    const limit = Number(query.limit) || 12;
    const skip = (page - 1) * limit;

    const filter = {
      brandSlug: slug,
      visibility: 'published',
      isActive: true,
    };

    if (query.department) filter.department = query.department;

    if (query.minPrice || query.maxPrice) {
      filter.sellingPrice = {};

      if (query.minPrice)
        filter.sellingPrice.$gte = Number(query.minPrice);

      if (query.maxPrice)
        filter.sellingPrice.$lte = Number(query.maxPrice);
    }

    const sortMap = {
      newest: { createdAt: -1 },
      price_low_high: { sellingPrice: 1 },
      price_high_low: { sellingPrice: -1 },
      discount: { discountPercent: -1 },
      name: { name: 1 },
      featured: { isFeatured: -1, displayOrder: 1 },
      popular: { isBestSeller: -1, createdAt: -1 },
    };

    const sort = sortMap[query.sort] || { createdAt: -1 };

    const products = await Product.find(filter)
      .sort(sort)
      .skip(skip)
      .limit(limit)
      .lean();

    const totalProducts = await Product.countDocuments(filter);

    return {
      products,
      pagination: {
        page,
        limit,
        totalProducts,
        totalPages: Math.ceil(totalProducts / limit),
        hasNextPage: page * limit < totalProducts,
        hasPrevPage: page > 1,
      },
    };
  }
}

module.exports = new BrandService();