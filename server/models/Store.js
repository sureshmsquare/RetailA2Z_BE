import mongoose from 'mongoose';

const addressSchema = new mongoose.Schema(
  {
    line1: {
      type: String,
      trim: true,
      default: '',
    },
    line2: {
      type: String,
      trim: true,
      default: '',
    },
    city: {
      type: String,
      trim: true,
      default: '',
    },
    state: {
      type: String,
      trim: true,
      default: '',
    },
    pincode: {
      type: String,
      trim: true,
      default: '',
    },
  },
  { _id: false }
);

const storeSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: [true, 'Store name is required'],
      trim: true,
    },
    legalName: {
      type: String,
      trim: true,
      default: '',
    },
    storeCode: {
      type: String,
      trim: true,
      default: null,
    },
    address: {
      type: addressSchema,
      default: () => ({}),
    },
    phone: {
      type: String,
      trim: true,
      default: '',
    },
    email: {
      type: String,
      trim: true,
      lowercase: true,
      default: '',
    },
    currency: {
      type: String,
      trim: true,
      default: 'INR',
    },
    gstin: {
      type: String,
      trim: true,
      default: null,
    },
    timezone: {
      type: String,
      default: 'Asia/Kolkata',
      trim: true,
    },
    lowStockAlert: {
      type: Number,
      default: 5,
      min: [0, 'Low stock alert threshold cannot be negative'],
    },
    allowNegativeStock: {
      type: Boolean,
      default: false,
    },
    taxSettings: {
      defaultTaxRate: {
        type: Number,
        default: 18,
        min: [0, 'Default tax rate cannot be negative'],
      },
      isTaxInclusive: {
        type: Boolean,
        default: true,
      },
    },
    paymentModes: {
      cash: {
        type: Boolean,
        default: true,
      },
      upi: {
        type: Boolean,
        default: true,
      },
      card: {
        type: Boolean,
        default: true,
      },
      credit: {
        type: Boolean,
        default: true,
      },
    },
    notifications: {
      creditAlerts: {
        type: Boolean,
        default: true,
      },
      overdueAlerts: {
        type: Boolean,
        default: true,
      },
    },
    receiptSettings: {
      billLayout: {
        type: String,
        enum: ['A4', '80mm'],
        default: '80mm',
      },
      signatoryName: {
        type: String,
        trim: true,
        default: '',
      },
      terms: {
        type: String,
        trim: true,
        default: '',
      },
    },
    authorisedSignature: {
      type: String,
      default: null,
    },
    gstCompliance: {
      precedingFyTurnoverTier: {
        type: String,
        enum: ['up_to_5cr', 'above_5cr'],
        default: null,
      },
      precedingFy: {
        type: String,
        trim: true,
        default: '',
      },
      confirmedAt: {
        type: Date,
        default: null,
      },
    },
    isActive: {
      type: Boolean,
      default: true,
    },
  },
  {
    timestamps: true,
    collection: 'stores',
  }
);

storeSchema.index({ storeCode: 1 }, { unique: true, sparse: true });

const Store = mongoose.model('Store', storeSchema);
export default Store;
