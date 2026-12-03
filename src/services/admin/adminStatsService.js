const mongoose = require("mongoose");

const Order = require("../../models/Order");
const User = require("../../models/User");
const Enquiry = require("../../models/Enquiry");
const Product = require("../../models/Product");
const PageView = require("../../models/PageView");
const Cart = require("../../models/Cart");
const Category = require("../../models/Category");
const Brand = require("../../models/Brand");
const SearchLog = require("../../models/SearchLog");
const { regionName } = require("../../utils/visitorLocation");
const HttpError = require("../../utils/httpError");
const { indiaDay, indiaDayStart } = require("../trackingService");

/** Orders that count as sales: placed (paid if online), not cancelled or returned. */
const SALES = {
  orderStatus: { $nin: ["AWAITING_PAYMENT", "CANCELLED", "RETURNED"] },
};
const PLACED = { orderStatus: { $ne: "AWAITING_PAYMENT" }, "payment.expired": { $ne: true } };

const escapeRegex = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const IST = "+05:30";

/** The last `days` India dates, oldest first: ["2026-10-20", …, "2026-11-18"]. */
function lastDays(days, now = new Date()) {
  return Array.from({ length: days }, (_, i) => indiaDay(new Date(now.getTime() - (days - 1 - i) * 86400000)));
}

const fillDays = (days, rows, pick) => {
  const byDay = new Map(rows.map((r) => [r._id, r]));
  return days.map((day) => ({ day, ...pick(byDay.get(day)) }));
};

class AdminStatsService {
  /** Home page of the dashboard. */
  async overview(now = new Date()) {
    const today = indiaDay(now);
    const todayStart = indiaDayStart(today);
    const days = lastDays(30, now);
    const from = indiaDayStart(days[0]);
    const liveSince = new Date(now.getTime() - 5 * 60 * 1000);

    const [
      todaySales, monthSales, salesByDay, statusCounts, newOrders, recentOrders,
      newEnquiries, customersTotal, customersToday, visitorsToday, viewsToday, liveVisitors, outOfStock,
    ] = await Promise.all([
      Order.aggregate([{ $match: { ...SALES, createdAt: { $gte: todayStart } } }, { $group: { _id: null, orders: { $sum: 1 }, revenue: { $sum: "$pricing.total" } } }]),
      Order.aggregate([{ $match: { ...SALES, createdAt: { $gte: from } } }, { $group: { _id: null, orders: { $sum: 1 }, revenue: { $sum: "$pricing.total" } } }]),
      Order.aggregate([
        { $match: { ...SALES, createdAt: { $gte: from } } },
        { $group: { _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt", timezone: IST } }, orders: { $sum: 1 }, revenue: { $sum: "$pricing.total" } } },
      ]),
      Order.aggregate([{ $match: PLACED }, { $group: { _id: "$orderStatus", count: { $sum: 1 } } }]),
      Order.countDocuments({ ...PLACED, adminSeenAt: null }),
      Order.find(PLACED).sort({ createdAt: -1 }).limit(8).lean(),
      Enquiry.countDocuments({ status: "NEW" }),
      User.countDocuments({ role: { $ne: "admin" } }),
      User.countDocuments({ role: { $ne: "admin" }, createdAt: { $gte: todayStart } }),
      PageView.distinct("visitorId", { day: today }).then((ids) => ids.length),
      PageView.countDocuments({ day: today }),
      PageView.distinct("visitorId", { at: { $gte: liveSince } }).then((ids) => ids.length),
      Product.countDocuments({ isActive: true, visibility: "published", stockStatus: "out_of_stock" }),
    ]);
    // Customers with items waiting in their cart for over a day.
    const openCarts = (await Cart.aggregate([
      { $group: { _id: "$user", updatedAt: { $max: "$updatedAt" } } },
      { $match: { updatedAt: { $lt: new Date(now.getTime() - 24 * 60 * 60 * 1000) } } },
      { $count: "n" },
    ]))[0]?.n || 0;

    const statuses = Object.fromEntries(statusCounts.map((s) => [s._id, s.count]));
    return {
      today: {
        orders: todaySales[0]?.orders || 0,
        revenue: todaySales[0]?.revenue || 0,
        visitors: visitorsToday,
        pageViews: viewsToday,
        newCustomers: customersToday,
      },
      last30Days: {
        orders: monthSales[0]?.orders || 0,
        revenue: monthSales[0]?.revenue || 0,
        byDay: fillDays(days, salesByDay, (r) => ({ orders: r?.orders || 0, revenue: r?.revenue || 0 })),
      },
      toDo: {
        newOrders,
        toConfirm: statuses.PENDING || 0,
        toShip: (statuses.CONFIRMED || 0) + (statuses.PACKED || 0),
        inTransit: (statuses.SHIPPED || 0) + (statuses.OUT_FOR_DELIVERY || 0),
        newEnquiries,
        outOfStock,
        openCarts,
      },
      statuses,
      liveVisitors,
      customersTotal,
      recentOrders: recentOrders.map((o) => ({
        id: String(o._id),
        orderNumber: o.orderNumber,
        createdAt: o.createdAt,
        customer: o.shippingAddress?.fullName || "",
        city: o.shippingAddress?.city || "",
        total: o.pricing?.total || 0,
        paymentMethod: o.paymentMethod,
        paymentStatus: o.paymentStatus,
        orderStatus: o.orderStatus,
        isNew: !o.adminSeenAt,
      })),
    };
  }

  /** Traffic page: visitors and page views for the last `days` days. */
  /**
   * The period asked for:
   *   { days: 1 }          today (with visitors per hour)
   *   { days: 7 | 30 | 90 } the last N days, today included
   *   { month: "2026-11" } one calendar month (this month: up to today)
   */
  async traffic({ days = 30, month = "" } = {}, now = new Date()) {
    const today = indiaDay(now);
    let list;
    let label;
    const monthMatch = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(String(month || ""));
    if (monthMatch) {
      const first = `${month}-01`;
      if (first > today) throw new HttpError(400, "That month hasn't started yet.");
      const daysInMonth = new Date(Date.UTC(Number(monthMatch[1]), Number(monthMatch[2]), 0)).getUTCDate();
      list = Array.from({ length: daysInMonth }, (_, i) => `${month}-${String(i + 1).padStart(2, "0")}`).filter((d) => d <= today);
      label = new Date(`${first}T00:00:00Z`).toLocaleString("en-IN", { month: "long", year: "numeric", timeZone: "UTC" });
    } else {
      const span = Math.min(Math.max(Number(days) || 30, 1), 365);
      list = lastDays(span, now);
      label = span === 1 ? "Today" : `Last ${span} days`;
    }
    const span = list.length;
    const match = { day: { $gte: list[0], $lte: list[list.length - 1] } };
    const liveSince = new Date(now.getTime() - 5 * 60 * 1000);
    // Today: visitors hour by hour (India time).
    const hourly = !monthMatch && span === 1;

    const [byDay, topPages, referrers, devices, totals, live, byHour] = await Promise.all([
      PageView.aggregate([
        { $match: match },
        { $group: { _id: "$day", views: { $sum: 1 }, visitors: { $addToSet: "$visitorId" } } },
        { $project: { views: 1, visitors: { $size: "$visitors" } } },
      ]),
      PageView.aggregate([
        { $match: match },
        { $group: { _id: "$path", views: { $sum: 1 }, visitors: { $addToSet: "$visitorId" } } },
        { $project: { views: 1, visitors: { $size: "$visitors" } } },
        { $sort: { views: -1 } },
        { $limit: 15 },
      ]),
      PageView.aggregate([
        { $match: match },
        { $group: { _id: { $cond: [{ $eq: ["$referrer", ""] }, "Direct / typed", "$referrer"] }, visitors: { $addToSet: "$visitorId" } } },
        { $project: { visitors: { $size: "$visitors" } } },
        { $sort: { visitors: -1 } },
        { $limit: 10 },
      ]),
      PageView.aggregate([
        { $match: match },
        { $group: { _id: "$device", visitors: { $addToSet: "$visitorId" } } },
        { $project: { visitors: { $size: "$visitors" } } },
      ]),
      PageView.aggregate([
        { $match: match },
        { $group: { _id: null, views: { $sum: 1 }, visitors: { $addToSet: "$visitorId" } } },
        { $project: { views: 1, visitors: { $size: "$visitors" } } },
      ]),
      PageView.aggregate([
        { $match: { at: { $gte: liveSince } } },
        { $sort: { at: -1 } },
        { $group: { _id: "$visitorId", path: { $first: "$path" } } },
        { $group: { _id: "$path", visitors: { $sum: 1 } } },
        { $sort: { visitors: -1 } },
      ]),
      hourly
        ? PageView.aggregate([
            { $match: match },
            { $group: { _id: { $hour: { date: "$at", timezone: IST } }, views: { $sum: 1 }, visitors: { $addToSet: "$visitorId" } } },
            { $project: { views: 1, visitors: { $size: "$visitors" } } },
          ])
        : Promise.resolve(null),
    ]);

    // End of the last day (searches are counted by time, not by day).
    const until = new Date(indiaDayStart(list[list.length - 1]).getTime() + 24 * 3600000);
    const insights = await this.insights(match, indiaDayStart(list[0]), until);
    const hours = byHour ? new Map(byHour.map((h) => [h._id, h])) : null;
    return {
      days: span,
      period: { label, from: list[0], to: list[list.length - 1], month: monthMatch ? month : "" },
      // Today only: 0–23 up to the current hour.
      byHour: hours
        ? Array.from({ length: Number(new Date(now.getTime() + 330 * 60000).toISOString().slice(11, 13)) + 1 }, (_, h) => ({
            hour: h,
            visitors: hours.get(h)?.visitors || 0,
            pageViews: hours.get(h)?.views || 0,
          }))
        : null,
      ...insights,
      totals: { visitors: totals[0]?.visitors || 0, pageViews: totals[0]?.views || 0 },
      byDay: fillDays(list, byDay, (r) => ({ visitors: r?.visitors || 0, pageViews: r?.views || 0 })),
      topPages: topPages.map((p) => ({ path: p._id, views: p.views, visitors: p.visitors })),
      referrers: referrers.map((r) => ({ source: r._id, visitors: r.visitors })),
      devices: devices.map((d) => ({ device: d._id, visitors: d.visitors })),
      liveNow: {
        visitors: live.reduce((sum, p) => sum + p.visitors, 0),
        pages: live.map((p) => ({ path: p._id, visitors: p.visitors })),
      },
    };
  }

  /**
   * The Traffic page's "who / what" part, for page views matching `match`:
   * where visitors are, most viewed products / categories / brands, most
   * searched words, and time spent. Location and time exist only for visits
   * after this was added (older ones are left out of those numbers).
   */
  async insights(match, since, until = null) {
    const avgTime = { $avg: { $cond: [{ $gt: ["$durationMs", 0] }, "$durationMs", null] } };
    const byPage = (pattern, limit = 10) =>
      PageView.aggregate([
        { $match: { ...match, path: pattern } },
        { $group: { _id: "$path", views: { $sum: 1 }, visitors: { $addToSet: "$visitorId" }, avgMs: avgTime } },
        { $project: { views: 1, avgMs: 1, visitors: { $size: "$visitors" } } },
        { $sort: { views: -1 } },
        { $limit: limit },
      ]);
    const located = { ...match, country: { $nin: ["", null] } };

    const [states, cities, countries, products, categories, brands, searches, visits, pageTime] = await Promise.all([
      PageView.aggregate([
        { $match: { ...located, country: "IN", region: { $nin: ["", null] } } },
        { $group: { _id: "$region", visitors: { $addToSet: "$visitorId" }, views: { $sum: 1 } } },
        { $project: { views: 1, visitors: { $size: "$visitors" } } },
        { $sort: { visitors: -1 } },
        { $limit: 15 },
      ]),
      PageView.aggregate([
        { $match: { ...located, city: { $nin: ["", null] } } },
        { $group: { _id: { city: "$city", region: "$region", country: "$country" }, visitors: { $addToSet: "$visitorId" } } },
        { $project: { visitors: { $size: "$visitors" } } },
        { $sort: { visitors: -1 } },
        { $limit: 15 },
      ]),
      PageView.aggregate([
        { $match: located },
        { $group: { _id: "$country", visitors: { $addToSet: "$visitorId" } } },
        { $project: { visitors: { $size: "$visitors" } } },
        { $sort: { visitors: -1 } },
        { $limit: 10 },
      ]),
      byPage(/^\/products\/[^/]+$/),
      byPage(/^\/categories\/[^/]+$/),
      byPage(/^\/brands\/[^/]+$/, 8),
      SearchLog.aggregate([
        { $match: { at: { $gte: since, ...(until ? { $lt: until } : {}) } } },
        { $group: { _id: "$term", searches: { $sum: 1 }, noResults: { $sum: { $cond: [{ $eq: ["$results", 0] }, 1, 0] } } } },
        { $sort: { searches: -1 } },
        { $limit: 10 },
      ]),
      // Visits (tab sessions) with time measured.
      PageView.aggregate([
        { $match: { ...match, sessionId: { $nin: ["", null] } } },
        { $group: { _id: "$sessionId", ms: { $sum: "$durationMs" }, pages: { $sum: 1 } } },
        { $match: { ms: { $gt: 0 } } },
        { $group: { _id: null, visits: { $sum: 1 }, avgMs: { $avg: "$ms" }, avgPages: { $avg: "$pages" }, totalMs: { $sum: "$ms" } } },
      ]),
      PageView.aggregate([{ $match: { ...match, durationMs: { $gt: 0 } } }, { $group: { _id: null, avgMs: { $avg: "$durationMs" }, pages: { $sum: 1 } } }]),
    ]);

    // Names and pictures for the slugs in the page addresses.
    const slugOf = (row) => decodeURIComponent(row._id.split("/").pop());
    const [productDocs, categoryDocs, brandDocs] = await Promise.all([
      Product.find({ slug: { $in: products.map(slugOf) } }, { name: 1, slug: 1, brand: 1, thumbnail: 1, images: 1, sellingPrice: 1 }).lean(),
      Category.find({ slug: { $in: categories.map(slugOf) } }, { name: 1, slug: 1, path: 1 }).lean(),
      Brand.find({ slug: { $in: brands.map(slugOf) } }, { name: 1, slug: 1 }).lean(),
    ]);
    const bySlug = (docs) => new Map(docs.map((d) => [d.slug, d]));
    const productMap = bySlug(productDocs);
    const categoryMap = bySlug(categoryDocs);
    const brandMap = bySlug(brandDocs);
    const seconds = (ms) => (ms ? Math.round(ms / 1000) : null);
    const row = (r, doc, extra = {}) => ({
      slug: slugOf(r),
      path: r._id,
      name: doc?.name || slugOf(r),
      views: r.views,
      visitors: r.visitors,
      avgSeconds: seconds(r.avgMs),
      ...extra,
    });

    return {
      locations: {
        states: states.map((r) => ({ code: r._id, name: regionName("IN", r._id), visitors: r.visitors, views: r.views })),
        cities: cities.map((r) => ({ city: r._id.city, region: regionName(r._id.country, r._id.region), country: r._id.country, visitors: r.visitors })),
        countries: countries.map((r) => ({ country: r._id, visitors: r.visitors })),
      },
      topProducts: products.map((r) => {
        const p = productMap.get(slugOf(r));
        return row(r, p, { brand: p?.brand || "", image: p?.thumbnail || p?.images?.[0] || "", price: p?.sellingPrice || 0, missing: !p });
      }),
      topCategories: categories.map((r) => row(r, categoryMap.get(slugOf(r)))),
      topBrands: brands.map((r) => row(r, brandMap.get(slugOf(r)))),
      topSearches: searches.map((r) => ({ term: r._id, searches: r.searches, noResults: r.noResults })),
      time: {
        visits: visits[0]?.visits || 0,
        avgVisitSeconds: seconds(visits[0]?.avgMs),
        avgPagesPerVisit: visits[0] ? Math.round(visits[0].avgPages * 10) / 10 : null,
        totalHours: visits[0] ? Math.round((visits[0].totalMs / 3600000) * 10) / 10 : 0,
        avgPageSeconds: seconds(pageTime[0]?.avgMs),
      },
    };
  }

  // ------------------------------------------------------------ customers

  async customers({ q = "", page = 1, limit = 25 } = {}) {
    const filter = { role: { $ne: "admin" } };
    const text = String(q || "").trim();
    if (text) {
      const pattern = new RegExp(escapeRegex(text), "i");
      filter.$or = [{ firstName: pattern }, { lastName: pattern }, { email: pattern }, { phone: pattern }];
    }
    const size = Math.min(Math.max(Number(limit) || 25, 1), 100);
    const current = Math.max(Number(page) || 1, 1);
    const [users, total] = await Promise.all([
      User.find(filter).sort({ createdAt: -1 }).skip((current - 1) * size).limit(size).lean(),
      User.countDocuments(filter),
    ]);
    const stats = await Order.aggregate([
      { $match: { user: { $in: users.map((u) => u._id) }, ...SALES } },
      { $group: { _id: "$user", orders: { $sum: 1 }, spent: { $sum: "$pricing.total" }, lastOrderAt: { $max: "$createdAt" } } },
    ]);
    const byUser = new Map(stats.map((s) => [String(s._id), s]));
    return {
      customers: users.map((u) => customerRow(u, byUser.get(String(u._id)))),
      page: current,
      pages: Math.max(Math.ceil(total / size), 1),
      total,
    };
  }

  async customer(id) {
    if (!mongoose.Types.ObjectId.isValid(id)) throw new HttpError(400, "Invalid customer id.");
    const user = await User.findById(id).lean();
    if (!user) throw new HttpError(404, "Customer not found.");
    const orders = await Order.find({ user: user._id, orderStatus: { $ne: "AWAITING_PAYMENT" } }).sort({ createdAt: -1 }).lean();
    const sales = orders.filter((o) => !["CANCELLED", "RETURNED"].includes(o.orderStatus));
    return {
      ...customerRow(user, {
        orders: sales.length,
        spent: sales.reduce((sum, o) => sum + (o.pricing?.total || 0), 0),
        lastOrderAt: orders[0]?.createdAt || null,
      }),
      birthday: user.birthday,
      lastLoginAt: user.lastLoginAt,
      orderHistory: orders.map((o) => ({
        id: String(o._id), orderNumber: o.orderNumber, createdAt: o.createdAt, total: o.pricing?.total || 0,
        orderStatus: o.orderStatus, paymentMethod: o.paymentMethod, paymentStatus: o.paymentStatus,
      })),
    };
  }

  /** Disable / re-enable an account (a disabled account can't sign in). */
  async setCustomerActive(id, isActive) {
    if (!mongoose.Types.ObjectId.isValid(id)) throw new HttpError(400, "Invalid customer id.");
    const user = await User.findOneAndUpdate({ _id: id, role: { $ne: "admin" } }, { $set: { isActive: Boolean(isActive) } }, { new: true }).lean();
    if (!user) throw new HttpError(404, "Customer not found.");
    return this.customer(id);
  }

  // ------------------------------------------------------------ enquiries

  /** kind: bulk | contact | product | whatsapp ("" = all). counts: per status within the kind; newByKind: NEW per kind. */
  async enquiries({ status = "", kind = "", page = 1, limit = 25 } = {}) {
    const filter = {};
    if (status) filter.status = status;
    if (kind) filter.kind = kind === "bulk" ? { $in: ["bulk", null] } : kind;
    const size = Math.min(Math.max(Number(limit) || 25, 1), 100);
    const current = Math.max(Number(page) || 1, 1);
    const [rows, total, counts] = await Promise.all([
      Enquiry.find(filter).sort({ createdAt: -1 }).skip((current - 1) * size).limit(size).lean(),
      Enquiry.countDocuments(filter),
      Enquiry.aggregate([{ $match: kind ? { kind: filter.kind } : {} }, { $group: { _id: "$status", count: { $sum: 1 } } }]),
    ]);
    const newByKind = await Enquiry.aggregate([{ $match: { status: "NEW" } }, { $group: { _id: { $ifNull: ["$kind", "bulk"] }, count: { $sum: 1 } } }]);
    return {
      enquiries: rows.map((e) => ({ ...e, id: String(e._id) })),
      page: current,
      pages: Math.max(Math.ceil(total / size), 1),
      total,
      counts: Object.fromEntries(counts.map((c) => [c._id, c.count])),
      newByKind: Object.fromEntries(newByKind.map((c) => [c._id, c.count])),
    };
  }

  async setEnquiryStatus(id, status) {
    if (!mongoose.Types.ObjectId.isValid(id)) throw new HttpError(400, "Invalid enquiry id.");
    if (!["NEW", "CONTACTED", "CLOSED"].includes(status)) throw new HttpError(400, "Unknown status.");
    const row = await Enquiry.findByIdAndUpdate(id, { $set: { status } }, { new: true }).lean();
    if (!row) throw new HttpError(404, "Enquiry not found.");
    return { ...row, id: String(row._id) };
  }
}

function customerRow(user, stats) {
  return {
    id: String(user._id),
    name: [user.firstName, user.lastName].filter(Boolean).join(" "),
    email: user.email || "",
    phone: user.phone || "",
    signIn: user.phoneVerified && !user.email ? "phone" : "email",
    isActive: user.isActive !== false,
    createdAt: user.createdAt,
    orders: stats?.orders || 0,
    spent: stats?.spent || 0,
    lastOrderAt: stats?.lastOrderAt || null,
  };
}

module.exports = new AdminStatsService();
module.exports.lastDays = lastDays;
