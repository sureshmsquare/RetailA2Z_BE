import dotenv from 'dotenv';
import { pathToFileURL } from 'url';
import mongoose from 'mongoose';
import connectDB from '../server/config/db.js';
import Invoice from '../server/models/Invoice.js';
import BillDraft from '../server/models/BillDraft.js';
import Item from '../server/models/Item.js';
import { createReportsService } from '../server/services/reportsService.js';

dotenv.config();

/**
 * One-time idempotent DB remediation script:
 * 1. Restores missing approved discount snapshot on INV-000004 from draft D-000007.
 * 2. Backfills legacy costPricePaise: 0 snapshots on INV-000008 from current Item purchasePricePaise.
 * 3. Audits all invoices for remaining total/discount mismatches or zero line costs.
 */
export async function remediateInvoices({ quiet = false } = {}) {
  const reportsService = createReportsService();
  const mainStoreId = new mongoose.Types.ObjectId('6af6e305bc7b781be2584116');

  const beforeSummary = await reportsService.getSummary({
    storeId: mainStoreId,
    range: '30d',
  });

  // 1. Remediate INV-000004 missing discountPaise snapshot
  let inv4Updated = false;
  const inv4 = await Invoice.findById('6b06ab10c141048888442ed9');
  if (inv4) {
    const draft4 = inv4.draftId ? await BillDraft.findById(inv4.draftId).lean() : null;
    const expectedDiscount =
      draft4?.discountStatus === 'approved' && Number(draft4.discountPaise) > 0
        ? Math.round(Number(draft4.discountPaise))
        : 79300;

    const subtotal = Math.round(Number(inv4.totals?.subtotalPaise ?? 0));
    const roundOff = Math.round(Number(inv4.totals?.roundOffPaise ?? 0));
    const currentDiscount = Math.round(Number(inv4.totals?.discountPaise ?? 0));
    const total = Math.round(Number(inv4.totals?.totalPaise ?? 0));

    if (currentDiscount === 0 && subtotal - expectedDiscount + roundOff === total) {
      inv4.totals.discountPaise = expectedDiscount;
      if (
        Array.isArray(inv4.lines) &&
        inv4.lines.length === 1 &&
        Number(inv4.lines[0].taxRatePercent || 0) === 0
      ) {
        inv4.lines[0].taxablePaise = total;
      }
      await inv4.save();
      inv4Updated = true;
    }
  }

  // 2. Remediate INV-000008 costPricePaise: 0 lines from Item purchasePricePaise
  let inv8LinesUpdated = 0;
  const inv8 = await Invoice.findById('6b0d13006077698933d110d3');
  if (inv8 && Array.isArray(inv8.lines)) {
    const itemIds = inv8.lines
      .map((l) => l.itemId)
      .filter((id) => id && mongoose.Types.ObjectId.isValid(String(id)));
    const items = await Item.find({ _id: { $in: itemIds } })
      .select('purchasePrice purchasePricePaise name')
      .lean();
    const itemById = new Map(items.map((it) => [String(it._id), it]));

    for (const line of inv8.lines) {
      if (line.costPricePaise === 0 || line.costPricePaise == null) {
        const item = itemById.get(String(line.itemId));
        const resolvedCost =
          item?.purchasePricePaise != null && Number(item.purchasePricePaise) > 0
            ? Math.round(Number(item.purchasePricePaise))
            : item?.purchasePrice != null && Number(item.purchasePrice) > 0
              ? Math.round(Number(item.purchasePrice) * 100)
              : null;
        if (resolvedCost !== null && resolvedCost > 0) {
          line.costPricePaise = resolvedCost;
          inv8LinesUpdated += 1;
        }
      }
    }
    if (inv8LinesUpdated > 0) {
      await inv8.save();
    }
  }

  // 3. Scan all invoices for any remaining anomalies
  const allInvoices = await Invoice.find({}).lean();
  const remainingTotalMismatches = [];
  const remainingZeroCostLines = [];
  for (const inv of allInvoices) {
    const sub = Math.round(Number(inv.totals?.subtotalPaise ?? 0));
    const disc = Math.round(Number(inv.totals?.discountPaise ?? 0));
    const ro = Math.round(Number(inv.totals?.roundOffPaise ?? 0));
    const tot = Math.round(Number(inv.totals?.totalPaise ?? 0));
    if (sub - disc + ro !== tot) {
      remainingTotalMismatches.push({
        invoiceNumber: inv.invoiceNumber,
        subtotalPaise: sub,
        discountPaise: disc,
        roundOffPaise: ro,
        totalPaise: tot,
      });
    }
    for (const line of inv.lines || []) {
      if (line.costPricePaise === 0) {
        remainingZeroCostLines.push({
          invoiceNumber: inv.invoiceNumber,
          itemName: line.itemName,
          costPricePaise: line.costPricePaise,
        });
      }
    }
  }

  const afterSummary = await reportsService.getSummary({
    storeId: mainStoreId,
    range: '30d',
  });

  const result = {
    inv4Updated,
    inv8LinesUpdated,
    totalInvoicesScanned: allInvoices.length,
    remainingTotalMismatches,
    remainingZeroCostLines,
    before: {
      kpis: beforeSummary.kpis,
      topProducts: beforeSummary.topProducts,
    },
    after: {
      kpis: afterSummary.kpis,
      comparisonData: {
        revenue: afterSummary.comparisonData.revenue,
        grossProfit: afterSummary.comparisonData.grossProfit,
        bills: afterSummary.comparisonData.bills,
      },
      topProducts: afterSummary.topProducts,
    },
  };

  if (!quiet) {
    console.log(JSON.stringify(result, null, 2));
  }
  return result;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  await connectDB();
  try {
    await remediateInvoices();
  } finally {
    await mongoose.disconnect();
  }
}

