const mongoose = require("mongoose");

/**
 * Settings the owner changes in the admin, one document per key
 * (e.g. "contact": phone, WhatsApp, email, address, stores, social links).
 */
const siteSettingSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true, trim: true },
    value: { type: mongoose.Schema.Types.Mixed, default: {} },
    updatedBy: { type: String, default: "" },
  },
  { timestamps: true, minimize: false }
);

module.exports = mongoose.model("SiteSetting", siteSettingSchema);
