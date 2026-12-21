import mongoose from 'mongoose';

function normalizeSpecText(value) {
  return String(value ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

/**
 * Builds a canonical case-insensitive key representing an item's full product specifications:
 * name + categoryId + brandId + classSeries + size + length + variant.
 */
export function buildItemSpecKey({
  name,
  categoryId = null,
  brandId = null,
  classSeries = '',
  size = '',
  length = '',
  variant = '',
} = {}) {
  const catStr = categoryId ? String(categoryId._id || categoryId) : '';
  const brandStr = brandId ? String(brandId._id || brandId) : '';
  return [
    normalizeSpecText(name),
    catStr,
    brandStr,
    normalizeSpecText(classSeries),
    normalizeSpecText(size),
    normalizeSpecText(length),
    normalizeSpecText(variant),
  ].join('|');
}

const mrpSourceSchema = new mongoose.Schema(
  {
    sourceName: { type: String, trim: true, default: '' },
    sourceVersion: { type: String, trim: true, default: '' },
    sourceDate: { type: Date, default: null },
  },
  { _id: false }
);

const taxSchema = new mongoose.Schema(
  {
    hsnCode: { type: String, trim: true, default: '' },
    taxRatePercent: { type: Number, default: 0, min: 0, max: 100 },
    supplyType: {
      type: String,
      enum: ['taxable', 'nil_rated', 'exempt', 'non_gst'],
      default: undefined,
    },
  },
  { _id: false }
);

const itemSchema = new mongoose.Schema(
  {
    storeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Store',
      required: [true, 'Store reference is required'],
      index: true,
    },
    productCode: {
      type: String,
      required: [true, 'Product code is required'],
      trim: true,
    },
    barcode: {
      type: String,
      trim: true,
      maxlength: [64, 'Barcode cannot exceed 64 characters'],
      default: undefined,
    },
    codeSource: {
      type: String,
      enum: ['auto', 'manual', 'import'],
      default: 'manual',
    },
    name: {
      type: String,
      required: [true, 'Item name is required'],
      trim: true,
    },
    brandId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Brand',
      default: null,
      index: true,
    },
    categoryId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Category',
      default: null,
      index: true,
    },
    classSeries: {
      type: String,
      trim: true,
      default: '',
    },
    size: {
      type: String,
      trim: true,
      default: '',
    },
    length: {
      type: String,
      trim: true,
      default: '',
    },
    variant: {
      type: String,
      trim: true,
      default: '',
    },
    sellingUnit: {
      type: String,
      trim: true,
      default: 'PCS',
    },
    unitsPerPack: {
      type: Number,
      default: 1,
      min: [1, 'Units per pack must be at least 1'],
    },
    reorderPoint: {
      type: Number,
      default: 0,
      min: [0, 'Reorder point cannot be negative'],
    },
    mrpPaise: {
      type: Number,
      default: null,
    },
    mrpSource: {
      type: mrpSourceSchema,
      default: () => ({}),
    },
    sellingPricePaise: {
      type: Number,
      default: null,
    },
    purchasePrice: {
      type: Number,
      default: null,
      min: [0, 'Purchase price cannot be negative'],
    },
    purchasePricePaise: {
      type: Number,
      default: null,
      min: [0, 'Purchase price in paise cannot be negative'],
    },
    tax: {
      type: taxSchema,
      default: () => ({}),
    },
    status: {
      type: String,
      enum: ['draft', 'active', 'inactive'],
      default: 'draft',
      index: true,
    },
    createdBy: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    updatedBy: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
  },
  {
    timestamps: true,
    collection: 'items',
  }
);

// Compound Unique Index: productCode must be unique within a store
itemSchema.index({ storeId: 1, productCode: 1 }, { unique: true });

// Per-store sparse unique index for non-empty barcode values
itemSchema.index(
  { storeId: 1, barcode: 1 },
  {
    unique: true,
    partialFilterExpression: { barcode: { $type: 'string', $gt: '' } },
  }
);

// Performance indexes for search and filtering
itemSchema.index({ storeId: 1, name: 1 });
itemSchema.index({ storeId: 1, brandId: 1 });
itemSchema.index({ storeId: 1, categoryId: 1 });
itemSchema.index({ storeId: 1, status: 1 });

const Item = mongoose.model('Item', itemSchema);
export default Item;

