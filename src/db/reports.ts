// Read-only queries behind the Sales Reports and Stock Reports screens.
//
// Periods arrive as a Range (src/lib/dates.ts): sale and adjustment times are
// stored as UTC timestamps, so they are compared with [startIso, endIso); GRV
// dates are plain local days, compared with from..to. Voided sales never count
// as sales (they show up in the voids report instead).
import { activeDb } from '@/db/db';
import type { Range } from '@/lib/dates';

const num = (v: unknown) => Number(v) || 0;

// ------------------------------------------------------------- sales

export type Breakdown = { name: string; count: number; total: number };

export type DaySummary = {
  sales: number; // number of sales
  gross: number;
  tax: number;
  net: number;
  average: number;
  voids: number;
  voidTotal: number;
  byPayment: Breakdown[];
  byCashier: Breakdown[];
};

// Totals for a period so far: the X report (any time, nothing is closed).
export async function getSalesSummary(r: Range): Promise<DaySummary> {
  const db = await activeDb();
  const args = [r.startIso, r.endIso];
  const [tot, voids, pay, cash] = await Promise.all([
    db.getFirstAsync<any>(
      `SELECT COUNT(*) AS n, COALESCE(SUM(total),0) AS gross, COALESCE(SUM(tax),0) AS tax,
              COALESCE(SUM(subtotal),0) AS net
         FROM sales WHERE reversed = 0 AND created_at >= ? AND created_at < ?`,
      ...args,
    ),
    db.getFirstAsync<any>(
      `SELECT COUNT(*) AS n, COALESCE(SUM(total),0) AS total
         FROM sales WHERE reversed = 1 AND reversed_at >= ? AND reversed_at < ?`,
      ...args,
    ),
    db.getAllAsync<any>(
      `SELECT payment_method AS name, COUNT(*) AS n, COALESCE(SUM(total),0) AS total
         FROM sales WHERE reversed = 0 AND created_at >= ? AND created_at < ?
        GROUP BY payment_method ORDER BY total DESC`,
      ...args,
    ),
    db.getAllAsync<any>(
      `SELECT COALESCE(user_name, 'Unknown') AS name, COUNT(*) AS n, COALESCE(SUM(total),0) AS total
         FROM sales WHERE reversed = 0 AND created_at >= ? AND created_at < ?
        GROUP BY user_name ORDER BY total DESC`,
      ...args,
    ),
  ]);
  const sales = num(tot?.n);
  const gross = num(tot?.gross);
  const toBreakdown = (rows: any[]) => rows.map((x) => ({ name: x.name, count: num(x.n), total: num(x.total) }));
  return {
    sales,
    gross,
    tax: num(tot?.tax),
    net: num(tot?.net),
    average: sales ? gross / sales : 0,
    voids: num(voids?.n),
    voidTotal: num(voids?.total),
    byPayment: toBreakdown(pay),
    byCashier: toBreakdown(cash),
  };
}

export type CategorySales = { name: string; qty: number; revenue: number; share: number };

export async function getSalesByCategory(r: Range): Promise<CategorySales[]> {
  const db = await activeDb();
  const rows = await db.getAllAsync<any>(
    `SELECT COALESCE(c.name, 'Uncategorised') AS name,
            SUM(si.quantity) AS qty, SUM(si.line_total) AS revenue
       FROM sale_items si
       JOIN sales s ON s.id = si.sale_id
       LEFT JOIN categories c ON c.id = si.category_id
      WHERE s.reversed = 0 AND s.created_at >= ? AND s.created_at < ?
      GROUP BY COALESCE(c.name, 'Uncategorised')
      ORDER BY revenue DESC`,
    r.startIso,
    r.endIso,
  );
  const total = rows.reduce((n, x) => n + num(x.revenue), 0);
  return rows.map((x) => ({
    name: x.name,
    qty: num(x.qty),
    revenue: num(x.revenue),
    share: total ? num(x.revenue) / total : 0,
  }));
}

export type TimeBucket = { label: string; count: number; total: number };
export type SalesTimes = { byHour: TimeBucket[]; byWeekday: TimeBucket[] };

const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

// Sales by hour of day and by weekday, in the phone's local time.
export async function getSalesTimes(r: Range): Promise<SalesTimes> {
  const db = await activeDb();
  const rows = await db.getAllAsync<{ total: number; created_at: string }>(
    `SELECT total, created_at FROM sales
      WHERE reversed = 0 AND created_at >= ? AND created_at < ?`,
    r.startIso,
    r.endIso,
  );
  const hours = Array.from({ length: 24 }, (_, h) => ({
    label: `${String(h).padStart(2, '0')}:00`,
    count: 0,
    total: 0,
  }));
  const days = WEEKDAYS.map((label) => ({ label, count: 0, total: 0 }));
  for (const row of rows) {
    const d = new Date(row.created_at);
    if (Number.isNaN(d.getTime())) continue;
    const h = hours[d.getHours()];
    h.count++;
    h.total += num(row.total);
    const w = days[(d.getDay() + 6) % 7]; // Monday first
    w.count++;
    w.total += num(row.total);
  }
  return { byHour: hours, byWeekday: days };
}

export type VoidRecord = {
  id: number;
  total: number;
  payment: string;
  soldBy: string;
  soldAt: string;
  voidedAt: string;
};

// Sales voided during the period (by when they were voided).
export async function getVoids(r: Range): Promise<VoidRecord[]> {
  const db = await activeDb();
  const rows = await db.getAllAsync<any>(
    `SELECT id, total, payment_method, user_name, created_at, reversed_at
       FROM sales
      WHERE reversed = 1 AND reversed_at >= ? AND reversed_at < ?
      ORDER BY reversed_at DESC`,
    r.startIso,
    r.endIso,
  );
  return rows.map((x) => ({
    id: num(x.id),
    total: num(x.total),
    payment: x.payment_method ?? '',
    soldBy: x.user_name ?? 'Unknown',
    soldAt: x.created_at ?? '',
    voidedAt: x.reversed_at ?? '',
  }));
}

export type CustomerSales = { name: string; sales: number; total: number; lastPurchase: string };
export type CustomerReport = { customers: CustomerSales[]; walkIn: { sales: number; total: number } };

export async function getTopCustomers(r: Range): Promise<CustomerReport> {
  const db = await activeDb();
  const [rows, walkIn] = await Promise.all([
    // A deleted customer's sales keep its old id: still listed, so named +
    // walk-in always add up to all sales.
    db.getAllAsync<any>(
      `SELECT COALESCE(c.customer_name, 'Deleted customer') AS name, COUNT(s.id) AS n,
              SUM(s.total) AS total, MAX(s.created_at) AS last
         FROM sales s
         LEFT JOIN customers c ON c.id = s.customer_id
        WHERE s.reversed = 0 AND s.customer_id IS NOT NULL
          AND s.created_at >= ? AND s.created_at < ?
        GROUP BY s.customer_id
        ORDER BY total DESC`,
      r.startIso,
      r.endIso,
    ),
    db.getFirstAsync<any>(
      `SELECT COUNT(*) AS n, COALESCE(SUM(total),0) AS total
         FROM sales
        WHERE reversed = 0 AND customer_id IS NULL AND created_at >= ? AND created_at < ?`,
      r.startIso,
      r.endIso,
    ),
  ]);
  return {
    customers: rows.map((x) => ({
      name: x.name,
      sales: num(x.n),
      total: num(x.total),
      lastPurchase: x.last ?? '',
    })),
    walkIn: { sales: num(walkIn?.n), total: num(walkIn?.total) },
  };
}

// ------------------------------------------------------------- stock

export type ProductMovement = {
  name: string;
  sku: string;
  received: number; // GRVs
  added: number; // manual additions
  writtenOff: number;
  sold: number;
  net: number;
};

export type MovementLine = {
  date: string;
  product: string;
  kind: 'Received' | 'Added' | 'Written off' | 'Sold';
  quantity: number; // signed
  reference: string;
};

export type MovementReport = { products: ProductMovement[]; lines: MovementLine[] };

const MAX_LINES = 1000;

// Everything that moved stock in the period: goods received (GRVs), manual
// additions and write-offs, and sales. Per product, and as a dated list.
export async function getStockMovements(r: Range): Promise<MovementReport> {
  const db = await activeDb();
  const [grv, adj, sold] = await Promise.all([
    db.getAllAsync<any>(
      `SELECT st.product_id, st.product_name AS name, st.quantity, g.grn_date AS date,
              g.id AS grv_id, COALESCE(sp.supplier_name, '') AS supplier
         FROM stocks st
         JOIN g_r_v_s g ON g.id = st.grv_id
         LEFT JOIN suppliers sp ON sp.id = g.supplier_id
        WHERE st.product_id IS NOT NULL AND substr(g.grn_date, 1, 10) BETWEEN ? AND ?`,
      r.from,
      r.to,
    ),
    db.getAllAsync<any>(
      `SELECT a.product_id, COALESCE(p.name, 'Deleted product') AS name, a.type, a.quantity,
              a.note, a.created_at AS date
         FROM stock_adjustments a
         LEFT JOIN products p ON p.id = a.product_id
        WHERE a.created_at >= ? AND a.created_at < ?`,
      r.startIso,
      r.endIso,
    ),
    db.getAllAsync<any>(
      `SELECT si.product_id, si.product_name AS name, si.quantity, s.id AS sale_id,
              s.created_at AS date
         FROM sale_items si
         JOIN sales s ON s.id = si.sale_id
        WHERE si.product_id IS NOT NULL AND s.reversed = 0
          AND s.created_at >= ? AND s.created_at < ?`,
      r.startIso,
      r.endIso,
    ),
  ]);
  const skus = new Map(
    (await db.getAllAsync<any>('SELECT id, sku, name FROM products')).map((p) => [String(p.id), p]),
  );

  const per = new Map<string, ProductMovement>();
  const entry = (id: unknown, fallback: string) => {
    const key = String(id);
    let e = per.get(key);
    if (!e) {
      const p = skus.get(key);
      e = { name: p?.name ?? fallback, sku: p?.sku ?? '', received: 0, added: 0, writtenOff: 0, sold: 0, net: 0 };
      per.set(key, e);
    }
    return e;
  };
  const lines: MovementLine[] = [];

  for (const x of grv) {
    const q = num(x.quantity);
    entry(x.product_id, x.name).received += q;
    lines.push({
      date: x.date ?? '',
      product: x.name,
      kind: 'Received',
      quantity: q,
      reference: [`GRV #${x.grv_id}`, x.supplier].filter(Boolean).join(' · '),
    });
  }
  for (const x of adj) {
    const q = num(x.quantity);
    const isAdd = x.type === 'add';
    const e = entry(x.product_id, x.name);
    if (isAdd) e.added += q;
    else e.writtenOff += q;
    lines.push({
      date: x.date ?? '',
      product: x.name,
      kind: isAdd ? 'Added' : 'Written off',
      quantity: isAdd ? q : -q,
      reference: x.note ?? '',
    });
  }
  for (const x of sold) {
    const q = num(x.quantity);
    entry(x.product_id, x.name).sold += q;
    lines.push({ date: x.date ?? '', product: x.name, kind: 'Sold', quantity: -q, reference: `Sale #${x.sale_id}` });
  }

  const products = [...per.values()]
    .map((e) => ({ ...e, net: e.received + e.added - e.writtenOff - e.sold }))
    .sort((a, b) => a.name.localeCompare(b.name));
  lines.sort((a, b) => b.date.localeCompare(a.date));
  return { products, lines: lines.slice(0, MAX_LINES) };
}

export type WriteOff = {
  date: string;
  product: string;
  quantity: number;
  unitCost: number;
  value: number; // at the product's current cost
  reason: string;
};

export async function getWriteOffs(r: Range): Promise<WriteOff[]> {
  const db = await activeDb();
  const rows = await db.getAllAsync<any>(
    `SELECT a.created_at AS date, COALESCE(p.name, 'Deleted product') AS name,
            a.quantity, COALESCE(p.cost, 0) AS cost, a.note
       FROM stock_adjustments a
       LEFT JOIN products p ON p.id = a.product_id
      WHERE a.type <> 'add' AND a.created_at >= ? AND a.created_at < ?
      ORDER BY a.created_at DESC`,
    r.startIso,
    r.endIso,
  );
  return rows.map((x) => ({
    date: x.date ?? '',
    product: x.name,
    quantity: num(x.quantity),
    unitCost: num(x.cost),
    value: num(x.quantity) * num(x.cost),
    reason: x.note ?? '',
  }));
}

export type DeadStock = {
  name: string;
  sku: string;
  qty: number;
  value: number; // at cost
  lastSold: string; // '' = never sold
  days: number | null; // days since the last sale
};

// Products with stock on hand that haven't sold in `days` days (or ever).
// Not tied to a period: it looks back from today.
export async function getDeadStock(days: number): Promise<DeadStock[]> {
  const db = await activeDb();
  const rows = await db.getAllAsync<any>(
    `SELECT p.name, p.sku, p.cost,
            p.stock + COALESCE(r.received, 0) - COALESCE(sd.sold, 0) AS qty,
            sd.last_sold
       FROM products p
       LEFT JOIN (SELECT product_id, SUM(quantity) AS received
                    FROM stocks WHERE product_id IS NOT NULL GROUP BY product_id) r
              ON r.product_id = p.id
       LEFT JOIN (SELECT si.product_id, SUM(si.quantity) AS sold, MAX(s.created_at) AS last_sold
                    FROM sale_items si JOIN sales s ON s.id = si.sale_id
                   WHERE s.reversed = 0 AND si.product_id IS NOT NULL
                   GROUP BY si.product_id) sd
              ON sd.product_id = p.id`,
  );
  const now = Date.now();
  const cutoff = now - days * 86400000;
  return rows
    .map((x) => {
      const last = x.last_sold ? new Date(x.last_sold).getTime() : NaN;
      return {
        name: x.name,
        sku: x.sku ?? '',
        qty: num(x.qty),
        value: num(x.qty) * num(x.cost),
        lastSold: x.last_sold ?? '',
        days: Number.isNaN(last) ? null : Math.floor((now - last) / 86400000),
        lastMs: last,
      };
    })
    .filter((x) => x.qty > 0 && (Number.isNaN(x.lastMs) || x.lastMs < cutoff))
    .sort((a, b) => b.value - a.value)
    .map(({ lastMs: _unused, ...rest }) => rest);
}

export type SupplierPurchases = { name: string; grvs: number; total: number; cash: number; credit: number };

// Goods received per supplier in the period, valued from the GRV lines.
export async function getPurchasesBySupplier(r: Range): Promise<SupplierPurchases[]> {
  const db = await activeDb();
  const rows = await db.getAllAsync<any>(
    `SELECT COALESCE(sp.supplier_name, 'No supplier') AS name,
            COUNT(*) AS grvs,
            COALESCE(SUM(v.value), 0) AS total,
            COALESCE(SUM(CASE WHEN g.payment_method = 'Cash' THEN v.value END), 0) AS cash,
            COALESCE(SUM(CASE WHEN g.payment_method = 'Credit' THEN v.value END), 0) AS credit
       FROM g_r_v_s g
       LEFT JOIN suppliers sp ON sp.id = g.supplier_id
       LEFT JOIN (SELECT grv_id, SUM(total_cost) AS value FROM stocks GROUP BY grv_id) v
              ON v.grv_id = g.id
      WHERE substr(g.grn_date, 1, 10) BETWEEN ? AND ?
      GROUP BY COALESCE(sp.supplier_name, 'No supplier')
      ORDER BY total DESC`,
    r.from,
    r.to,
  );
  return rows.map((x) => ({
    name: x.name,
    grvs: num(x.grvs),
    total: num(x.total),
    cash: num(x.cash),
    credit: num(x.credit),
  }));
}

// ------------------------------------------------------------- valuation

export type ValuedProduct = {
  name: string;
  sku: string;
  category: string;
  qty: number; // on hand: opening + received (GRV) − sold, as Available Inventory shows
  cost: number;
  price: number;
  costValue: number; // qty × cost (0 when qty isn't positive)
  retailValue: number; // qty × price (0 when qty isn't positive)
};

export type CategoryValue = { name: string; products: number; costValue: number; retailValue: number };

export type Valuation = {
  products: ValuedProduct[]; // in stock, highest cost value first
  categories: CategoryValue[]; // highest cost value first
  totalCost: number;
  totalRetail: number;
  units: number;
  negative: ValuedProduct[]; // sold more than recorded: left out of the totals
  noCost: ValuedProduct[]; // in stock with no cost price: valued at 0
};

// What the stock on hand is worth today, at each product's current cost and
// selling price. Products at zero or below count for nothing.
export async function getInventoryValuation(): Promise<Valuation> {
  const db = await activeDb();
  const rows = await db.getAllAsync<any>(
    `SELECT p.name, p.sku, p.cost, p.price, p.stock,
            COALESCE(c.name, 'Uncategorised') AS category,
            COALESCE(r.received, 0) AS received,
            COALESCE(s.sold, 0) AS sold
       FROM products p
       LEFT JOIN categories c ON c.id = p.categoryId
       LEFT JOIN (SELECT product_id, SUM(quantity) AS received
                    FROM stocks WHERE product_id IS NOT NULL GROUP BY product_id) r
              ON r.product_id = p.id
       LEFT JOIN (SELECT si.product_id, SUM(si.quantity) AS sold
                    FROM sale_items si JOIN sales sa ON sa.id = si.sale_id
                   WHERE si.product_id IS NOT NULL AND sa.reversed = 0
                   GROUP BY si.product_id) s
              ON s.product_id = p.id`,
  );
  const all: ValuedProduct[] = rows.map((x) => {
    const qty = num(x.stock) + num(x.received) - num(x.sold);
    const counted = Math.max(0, qty);
    return {
      name: x.name,
      sku: x.sku ?? '',
      category: x.category,
      qty,
      cost: num(x.cost),
      price: num(x.price),
      costValue: counted * num(x.cost),
      retailValue: counted * num(x.price),
    };
  });
  const products = all.filter((p) => p.qty > 0).sort((a, b) => b.costValue - a.costValue || a.name.localeCompare(b.name));
  const byCat = new Map<string, CategoryValue>();
  for (const p of products) {
    const c = byCat.get(p.category) ?? { name: p.category, products: 0, costValue: 0, retailValue: 0 };
    c.products++;
    c.costValue += p.costValue;
    c.retailValue += p.retailValue;
    byCat.set(p.category, c);
  }
  return {
    products,
    categories: [...byCat.values()].sort((a, b) => b.costValue - a.costValue),
    totalCost: products.reduce((n, p) => n + p.costValue, 0),
    totalRetail: products.reduce((n, p) => n + p.retailValue, 0),
    units: products.reduce((n, p) => n + p.qty, 0),
    negative: all.filter((p) => p.qty < 0).sort((a, b) => a.qty - b.qty),
    noCost: products.filter((p) => p.cost <= 0),
  };
}
