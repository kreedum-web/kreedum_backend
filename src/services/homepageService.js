const Product = require("../models/Product");
const Category = require("../models/Category");
const Brand = require("../models/Brand");
const siteContentService = require("./siteContentService");
const { homeSections } = require("./homeSectionsService");
const catalogCounts = require("../utils/catalogCounts");
const { remember } = require("../utils/memoCache");

const HOMEPAGE_MS = 60 * 1000;

class HomepageService {

  // ----------------------------
  // Hero / offer banners: managed in the database (hero_banners),
  // images in Cloudinary kreedum/homepage/hero
  // ----------------------------
  async getHeroBanners() {
    return siteContentService.getHeroBanners();
  }

  // ----------------------------
  // Homepage Categories
  // ----------------------------
  // Departments with the most products (counts from one cached query,
  // src/utils/catalogCounts.js, instead of a join that read every product).
  async getCategories(limit = 8) {
    const [departments, counts] = await Promise.all([
      // Departments hidden in the admin are not shown.
      Category.find({ level: 1, isActive: { $ne: false } }, { name: 1, slug: 1, image: 1, icon: 1 }).lean(),
      catalogCounts(),
    ]);
    return departments
      .map((c) => ({ ...c, productCount: counts.byCategory.get(c.slug) || 0 }))
      .sort((a, b) => b.productCount - a.productCount || String(a.name).localeCompare(String(b.name)))
      .slice(0, limit);
  }

  // ----------------------------
  // Product rows: set up in the admin (Homepage page), see homeSectionsService
  // ----------------------------
  async getSections() {
    return homeSections();
  }

  /** One built-in row's products ([] when that row is hidden or empty). */
  async rowProducts(key, limit) {
    const row = (await homeSections()).find((s) => s.key === key);
    return (row?.products || []).slice(0, limit);
  }

  async getFeaturedProducts(limit = 8) {
    return this.rowProducts("featured", limit);
  }

  async getDeals(limit = 8) {
    return this.rowProducts("deals", limit);
  }

  // ----------------------------
  // Popular Brands
  // ----------------------------
  async getPopularBrands(limit = 8) {
    const [brands, counts] = await Promise.all([
      Brand.find({ isActive: { $ne: false } }, { name: 1, slug: 1, logo: 1 }).lean(),
      catalogCounts(),
    ]);
    // by slug: a brand renamed in the admin still finds its products
    return brands
      .map((b) => ({ ...b, productCount: counts.byBrand.get(b.slug) || 0 }))
      .sort((a, b) => b.productCount - a.productCount || String(a.name).localeCompare(String(b.name)))
      .slice(0, limit);
  }

  // ----------------------------
  // Homepage Stats
  // ----------------------------
  async getHomepageStats() {
    const [products, categories, brands] = await Promise.all([
      Product.countDocuments({
        visibility: "published",
        isActive: true,
      }),
      Category.countDocuments(),
      Brand.countDocuments({ isActive: { $ne: false } }),
    ]);

    return {
      totalProducts: products,
      totalCategories: categories,
      totalBrands: brands,
    };
  }

  // ----------------------------
  // Homepage Payload
  // ----------------------------
  // Same for every visitor: cached 1 minute (and cleared on admin changes).
  async getHomepageData() {
    return remember("homepage", HOMEPAGE_MS, () => this.buildHomepageData());
  }

  async buildHomepageData() {
    const [heroBanners, categories, sections, popularBrands, stats] = await Promise.all([
      this.getHeroBanners(),
      this.getCategories(),
      this.getSections(),
      this.getPopularBrands(),
      this.getHomepageStats(),
    ]);
    const row = (key) => sections.find((s) => s.key === key)?.products || [];

    return {
      heroBanners,
      categories,
      // The product rows, in the order set in the admin.
      sections,
      // The same built-in rows by name (for older versions of the website).
      featuredProducts: row("featured"),
      bestSellers: row("bestsellers"),
      newArrivals: row("new-arrivals"),
      trendingProducts: row("trending"),
      deals: row("deals"),
      popularBrands,
      stats,
    };
  }
}

module.exports = new HomepageService();