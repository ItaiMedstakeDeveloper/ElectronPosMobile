import React, {
    createContext,
    useContext,
    useEffect,
    useMemo,
    useRef,
    useState,
} from "react";
import * as seed from "@/data/mockData";
import * as db from "@/db/db";
import { initNotifications, notifyLowStock } from "@/lib/notifications";
import { onRemoteChanges, kickSync } from "@/lib/sync";
import { setCurrencyConfig, type CurrencyCode } from "@/theme";
import type {
    Category,
    Product,
    Customer,
    Supplier,
    Employee,
    PurchaseOrder,
    GRV,
    Quote,
    Company,
    Printer,
    LineItem,
} from "@/data/mockData";

// In-memory store for most entities. Categories and Products are persisted in a
// real SQLite database (see src/db/db.ts) with a foreign key from products to
// categories; if SQLite is unavailable (e.g. some web targets) we fall back to
// the seed data so the app keeps working.

let counter = 5000;
const uid = (prefix: string) => `${prefix}${++counter}`;

export type Collection<T extends { id: string }> = {
    items: T[];
    add: (item: Omit<T, "id">) => void;
    update: (id: string, patch: Partial<T>) => void;
    remove: (id: string) => void;
};

// Decode a JSON-encoded app setting, returning `fallback` when it is missing or
// malformed (so a corrupt value can never crash startup).
function parseJsonSetting<T>(raw: string | undefined, fallback: T): T {
    if (!raw) return fallback;
    try {
        return JSON.parse(raw) as T;
    } catch {
        return fallback;
    }
}

function useCollection<T extends { id: string }>(
    prefix: string,
    initial: T[],
): Collection<T> {
    const [items, setItems] = useState<T[]>(initial);
    return {
        items,
        add: (item) =>
            setItems((prev) => [{ ...item, id: uid(prefix) } as T, ...prev]),
        update: (id, patch) =>
            setItems((prev) =>
                prev.map((i) => (i.id === id ? { ...i, ...patch } : i)),
            ),
        remove: (id) => setItems((prev) => prev.filter((i) => i.id !== id)),
    };
}

type DataState = {
    categories: Collection<Category>;
    products: Collection<Product>;
    customers: Collection<Customer>;
    suppliers: Collection<Supplier>;
    employees: Collection<Employee>;
    purchaseOrders: Collection<PurchaseOrder>;
    grvs: Collection<GRV>;
    quotes: Collection<Quote>;
    // Stock received per product id, aggregated from the `stocks` ledger (GRVs).
    stockLevels: Record<string, db.StockLevel>;
    // Available quantity for a product: opening stock + received via GRVs
    // - sold via sales.
    availableStock: (product: Product) => number;
    // Total cost value of everything received into stock (SUM of stocks.total_cost).
    totalStockValue: number;
    // Persist a completed sale (from checkout) and refresh stock. Returns the
    // new sale id.
    recordSale: (sale: db.SaleInput) => Promise<number>;
    // Sales history for the Sales screen. `listSales` optionally filters by an
    // inclusive yyyy-mm-dd range; `reverseSale` voids a transaction (restoring
    // stock) and returns the refreshed list.
    listSales: (from?: string, to?: string) => Promise<db.SaleRecord[]>;
    reverseSale: (saleId: number) => Promise<void>;
    // Receive a purchase order: create a linked GRV (raising stock) and mark the
    // PO as received.
    receivePurchaseOrder: (input: {
        po: PurchaseOrder;
        items: LineItem[];
        date: string;
        supplierInvoiceNumber?: string;
    }) => Promise<void>;
    // Manual stock moves from the product list: add received stock / write off.
    addStock: (product: Product, quantity: number, note?: string) => Promise<void>;
    writeOffStock: (product: Product, quantity: number, note?: string) => Promise<void>;
    // Display currency. Prices are stored in USD; the app can show USD or ZiG at
    // a set exchange rate (ZiG per 1 USD).
    currencyCode: CurrencyCode;
    exchangeRate: number;
    // Switch display currency. `rate` is only meaningful for ZiG; omit it (e.g.
    // when switching to USD) to keep the saved exchange rate untouched.
    setCurrency: (code: CurrencyCode, rate?: number) => void;
    company: Company;
    setCompany: (c: Company) => void;
    tax: number;
    setTax: (v: number) => void;
    printer: Printer;
    setPrinter: (p: Printer) => void;
};

const DataContext = createContext<DataState | null>(null);
export function DataProvider({ children }: { children: React.ReactNode }) {
    // SQLite-backed collections.
    const [cats, setCats] = useState<Category[]>([]);
    const [prods, setProds] = useState<Product[]>([]);
    const [custs, setCusts] = useState<Customer[]>([]);
    const [sups, setSups] = useState<Supplier[]>([]);
    const [grvz, setGrvz] = useState<GRV[]>([]);
    const [pos, setPos] = useState<PurchaseOrder[]>([]);
    const [stockLevels, setStockLevels] = useState<
        Record<string, db.StockLevel>
    >({});
    const [soldQty, setSoldQty] = useState<Record<string, number>>({});
    const [currencyCode, setCurrencyCode] = useState<CurrencyCode>("USD");
    const [exchangeRate, setExchangeRate] = useState(1);
    const backend = useRef<"sqlite" | "memory">("memory");
    // Low-stock notifications: set up permissions once, then track which products
    // we've already alerted for so we notify only when a product first drops to
    // (or below) its threshold — not on every reload.
    const [notifReady, setNotifReady] = useState(false);
    const notifiedLow = useRef<Set<string>>(new Set());

    const reloadCats = async () => setCats(await db.getCategories());
    const reloadProds = async () => setProds(await db.getProducts());
    const reloadCusts = async () => setCusts(await db.getCustomers());
    const reloadSups = async () => setSups(await db.getSuppliers());
    const reloadPos = async () => setPos(await db.getPurchaseOrders());
    // Stock is derived from the `stocks` ledger, so it must be recomputed whenever
    // GRVs change.
    const reloadStock = async () => {
        const [levels, sold] = await Promise.all([
            db.getStockLevels(),
            db.getSoldQuantities(),
        ]);
        setStockLevels(levels);
        setSoldQty(sold);
    };
    const reloadGrvs = async () => {
        setGrvz(await db.getGRVs());
        await reloadStock();
    };

    // A cloud sync wrote other devices' changes into SQLite: re-read everything
    // that's held in memory so the screens show them.
    useEffect(
        () =>
            onRemoteChanges(() => {
                if (backend.current !== "sqlite") return;
                Promise.all([
                    reloadCats(),
                    reloadProds(),
                    reloadCusts(),
                    reloadSups(),
                    reloadPos(),
                    reloadGrvs(),
                ]).catch(console.error);
            }),
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [],
    );
    // Persist a checkout and refresh stock (sold quantity changes available qty).
    const recordSale = async (sale: db.SaleInput) => {
        const id = await db.recordSale(sale);
        kickSync(); // upload the sale within seconds when online
        // The sale is saved: a failed stock refresh mustn't look like a failed
        // sale (the cashier would ring it up again).
        await reloadStock().catch(console.error);
        return id;
    };
    const listSales = async (from?: string, to?: string) => {
        if (backend.current !== "sqlite") return [];
        return db.getSales(from, to);
    };
    const reverseSale = async (saleId: number) => {
        if (backend.current !== "sqlite") return;
        await db.reverseSale(saleId);
        // Voided: a failed refresh must not look like a failed void.
        await reloadStock().catch(console.error); // voided items return to available stock
    };
    // Receive a purchase order: create a GRV linked to the PO (which raises
    // stock via the stocks ledger) and flip the PO's status to 'received'.
    const receivePurchaseOrder = async ({
        po,
        items,
        date,
        supplierInvoiceNumber,
    }: {
        po: PurchaseOrder;
        items: LineItem[];
        date: string;
        supplierInvoiceNumber?: string;
    }) => {
        const total = items.reduce((n, i) => n + i.qty * i.unitCost, 0);
        if (backend.current === "sqlite") {
            // One transaction: the GRV and the order's "received" status are
            // saved together, and an order already received is refused.
            await db.addGRV(
                { supplierId: po.supplierId, date, paymentMethod: po.paymentMethod, items, total },
                { purchaseOrderId: po.id, supplierInvoiceNumber, receivePurchaseOrder: true },
            );
            // Saved by now: a failed refresh isn't a failed receive.
            await reloadGrvs().catch(console.error); // reloads GRVs + stock
            await reloadPos().catch(console.error);
        } else {
            setGrvz((prev) => [
                {
                    id: uid("g"),
                    number: `GRN-${String(prev.length + 1).padStart(4, "0")}`,
                    supplierId: po.supplierId,
                    date,
                    paymentMethod: po.paymentMethod,
                    items,
                    total,
                },
                ...prev,
            ]);
            setPos((prev) =>
                prev.map((p) => (p.id === po.id ? { ...p, status: "received" } : p)),
            );
        }
    };

    const addStock = async (product: Product, quantity: number, note?: string) => {
        if (backend.current === "sqlite") {
            await db.addStock(product.id, quantity, note);
            await reloadProds();
            await reloadStock();
        } else {
            setProds((prev) =>
                prev.map((p) => (p.id === product.id ? { ...p, stock: p.stock + quantity } : p)),
            );
        }
    };

    const writeOffStock = async (product: Product, quantity: number, note?: string) => {
        if (backend.current === "sqlite") {
            await db.writeOffStock(product.id, quantity, note);
            await reloadProds();
            await reloadStock();
        } else {
            setProds((prev) =>
                prev.map((p) =>
                    p.id === product.id ? { ...p, stock: p.stock - quantity } : p,
                ),
            );
        }
    };

    // Switch the display currency. Applies immediately to the shared formatter
    // in theme.ts (so every `currency()` call reprices) and persists the choice
    // to SQLite settings so it survives restarts.
    const setCurrency = (code: CurrencyCode, rate?: number) => {
        // Preserve the saved rate when none is supplied (switching to USD must
        // not wipe the ZiG rate — USD is the base and ignores the rate anyway).
        const safeRate = rate != null && rate > 0 ? rate : exchangeRate > 0 ? exchangeRate : 1;
        setCurrencyConfig(code, safeRate);
        setCurrencyCode(code);
        setExchangeRate(safeRate);
        if (backend.current === "sqlite") {
            Promise.all([
                db.setAppSetting("currency_code", code),
                db.setAppSetting("exchange_rate", String(safeRate)),
            ]).catch(console.error);
        }
    };

    useEffect(() => {
        let mounted = true;
        (async () => {
            try {
                await db.initDb();
                backend.current = "sqlite";
                const [c, p, cu, su, g, po, levels, sold, settings] = await Promise.all([
                    db.getCategories(),
                    db.getProducts(),
                    db.getCustomers(),
                    db.getSuppliers(),
                    db.getGRVs(),
                    db.getPurchaseOrders(),
                    db.getStockLevels(),
                    db.getSoldQuantities(),
                    db.getAppSettings(),
                ]);
                // Apply the persisted display currency before first paint so all
                // prices render in the right currency immediately.
                const code: CurrencyCode = settings.currency_code === "ZiG" ? "ZiG" : "USD";
                const rate = Number(settings.exchange_rate) > 0 ? Number(settings.exchange_rate) : 1;
                setCurrencyConfig(code, rate);
                // Restore persisted company/tax/printer, falling back to the seed
                // defaults when nothing has been saved yet or a value is corrupt.
                const savedCompany = parseJsonSetting<Company>(settings.company_profile, seed.company);
                const savedTax = Number.isFinite(Number(settings.tax_value))
                    ? Number(settings.tax_value)
                    : seed.tax.value;
                const savedPrinter = parseJsonSetting<Printer>(settings.printer_profile, seed.printer);
                if (mounted) {
                    setCats(c);
                    setProds(p);
                    setCusts(cu);
                    setSups(su);
                    setGrvz(g);
                    setPos(po);
                    setStockLevels(levels);
                    setSoldQty(sold);
                    setCurrencyCode(code);
                    setExchangeRate(rate);
                    setCompany(savedCompany);
                    setTax(savedTax);
                    setPrinter(savedPrinter);
                }
            } catch (e) {
                console.warn(
                    "SQLite unavailable — falling back to in-memory data",
                    e,
                );
                backend.current = "memory";
                if (mounted) {
                    setCats(seed.categories);
                    setProds(seed.products);
                    setCusts(seed.customers);
                    setSups(seed.suppliers);
                    setGrvz(seed.grvs);
                    setPos(seed.purchaseOrders);
                }
            }
        })();
        return () => {
            mounted = false;
        };
    }, []);

    const categories: Collection<Category> = {
        items: cats,
        add: (item) => {
            if (backend.current === "sqlite")
                db.addCategory(item.name).then(reloadCats).catch(console.error);
            else setCats((prev) => [{ ...item, id: uid("c") }, ...prev]);
        },
        update: (id, patch) => {
            if (backend.current === "sqlite") {
                if (patch.name != null)
                    db.updateCategory(id, patch.name)
                        .then(reloadCats)
                        .catch(console.error);
            } else
                setCats((prev) =>
                    prev.map((i) => (i.id === id ? { ...i, ...patch } : i)),
                );
        },
        remove: (id) => {
            if (backend.current === "sqlite")
                db.deleteCategory(id).then(reloadCats).catch(console.error);
            else setCats((prev) => prev.filter((i) => i.id !== id));
        },
    };

    const products: Collection<Product> = {
        items: prods,
        add: (item) => {
            if (backend.current === "sqlite")
                db.addProduct(item).then(reloadProds).catch(console.error);
            else setProds((prev) => [{ ...item, id: uid("p") }, ...prev]);
        },
        update: (id, patch) => {
            if (backend.current === "sqlite") {
                const current = prods.find((p) => p.id === id);
                if (current) {
                    const { id: _drop, ...rest } = { ...current, ...patch };
                    db.updateProduct(id, rest)
                        .then(reloadProds)
                        .catch(console.error);
                }
            } else
                setProds((prev) =>
                    prev.map((i) => (i.id === id ? { ...i, ...patch } : i)),
                );
        },
        remove: (id) => {
            if (backend.current === "sqlite")
                db.deleteProduct(id).then(reloadProds).catch(console.error);
            else setProds((prev) => prev.filter((i) => i.id !== id));
        },
    };

    const customers: Collection<Customer> = {
        items: custs,
        add: (item) => {
            if (backend.current === "sqlite")
                db.addCustomer(item).then(reloadCusts).catch(console.error);
            else setCusts((prev) => [{ ...item, id: uid("cu") }, ...prev]);
        },
        update: (id, patch) => {
            if (backend.current === "sqlite") {
                const current = custs.find((c) => c.id === id);
                if (current) {
                    const { id: _drop, ...rest } = { ...current, ...patch };
                    db.updateCustomer(id, rest)
                        .then(reloadCusts)
                        .catch(console.error);
                }
            } else
                setCusts((prev) =>
                    prev.map((i) => (i.id === id ? { ...i, ...patch } : i)),
                );
        },
        remove: (id) => {
            if (backend.current === "sqlite")
                db.deleteCustomer(id).then(reloadCusts).catch(console.error);
            else setCusts((prev) => prev.filter((i) => i.id !== id));
        },
    };

    const suppliers: Collection<Supplier> = {
        items: sups,
        add: (item) => {
            if (backend.current === "sqlite")
                db.addSupplier(item).then(reloadSups).catch(console.error);
            else setSups((prev) => [{ ...item, id: uid("s") }, ...prev]);
        },
        update: (id, patch) => {
            if (backend.current === "sqlite") {
                const current = sups.find((s) => s.id === id);
                if (current) {
                    const { id: _drop, ...rest } = { ...current, ...patch };
                    db.updateSupplier(id, rest)
                        .then(reloadSups)
                        .catch(console.error);
                }
            } else
                setSups((prev) =>
                    prev.map((i) => (i.id === id ? { ...i, ...patch } : i)),
                );
        },
        remove: (id) => {
            if (backend.current === "sqlite")
                db.deleteSupplier(id).then(reloadSups).catch(console.error);
            else setSups((prev) => prev.filter((i) => i.id !== id));
        },
    };

    const grvs: Collection<GRV> = {
        items: grvz,
        add: (item) => {
            if (backend.current === "sqlite")
                db.addGRV(item).then(reloadGrvs).catch(console.error);
            else setGrvz((prev) => [{ ...item, id: uid("g") }, ...prev]);
        },
        update: (id, patch) => {
            // GRVs are immutable documents in the UI; only the in-memory fallback
            // supports patching.
            if (backend.current !== "sqlite") {
                setGrvz((prev) =>
                    prev.map((i) => (i.id === id ? { ...i, ...patch } : i)),
                );
            }
        },
        remove: (id) => {
            if (backend.current === "sqlite")
                db.deleteGRV(id).then(reloadGrvs).catch(console.error);
            else setGrvz((prev) => prev.filter((i) => i.id !== id));
        },
    };

    const purchaseOrders: Collection<PurchaseOrder> = {
        items: pos,
        add: (item) => {
            if (backend.current === "sqlite")
                db.addPurchaseOrder(item).then(reloadPos).catch(console.error);
            else setPos((prev) => [{ ...item, id: uid("po") }, ...prev]);
        },
        update: (id, patch) => {
            // Purchase orders are immutable documents in the UI; only the
            // in-memory fallback supports patching.
            if (backend.current !== "sqlite") {
                setPos((prev) =>
                    prev.map((i) => (i.id === id ? { ...i, ...patch } : i)),
                );
            }
        },
        remove: (id) => {
            if (backend.current === "sqlite")
                db.deletePurchaseOrder(id).then(reloadPos).catch(console.error);
            else setPos((prev) => prev.filter((i) => i.id !== id));
        },
    };

    const employees = useCollection<Employee>("e", seed.employees);
    const quotes = useCollection<Quote>("q", seed.quotes);

    const [company, setCompany] = useState<Company>(seed.company);
    const [tax, setTax] = useState<number>(seed.tax.value);
    const [printer, setPrinter] = useState<Printer>(seed.printer);

    // Company/tax/printer are device-level settings stored as key/value in the
    // shared meta store (see db.setAppSetting), so they survive app restarts and
    // in-place updates. Each setter writes through to the DB after updating state.
    const persistCompany = (next: Company) => {
        setCompany(next);
        if (backend.current === "sqlite")
            db.setAppSetting("company_profile", JSON.stringify(next)).catch(console.error);
    };
    const persistTax = (next: number) => {
        setTax(next);
        if (backend.current === "sqlite")
            db.setAppSetting("tax_value", String(next)).catch(console.error);
    };
    const persistPrinter = (next: Printer) => {
        setPrinter(next);
        if (backend.current === "sqlite")
            db.setAppSetting("printer_profile", JSON.stringify(next)).catch(console.error);
    };

    // Opening stock + received via GRVs - sold via sales.
    const availableStock = (product: Product) =>
        product.stock + (stockLevels[product.id]?.received ?? 0) - (soldQty[product.id] ?? 0);

    // Stock on hand at cost price, as on the Inventory Valuation report: a
    // product at zero or below counts for nothing.
    const totalStockValue = prods.reduce(
        (sum, p) => sum + Math.max(0, availableStock(p)) * (Number(p.cost) || 0),
        0,
    );

    // Request notification permission + set up the channel once, on mount.
    useEffect(() => {
        initNotifications().finally(() => setNotifReady(true));
    }, []);

    // Watch stock levels and fire a local notification whenever a product with a
    // threshold set (reorderLevel > 0) drops to or below it. We alert once per
    // "descent": a product is re-armed only after it recovers above its
    // threshold, so restocking then selling down again alerts afresh.
    useEffect(() => {
        if (!notifReady) return;
        for (const p of prods) {
            if (!p.reorderLevel || p.reorderLevel <= 0) continue;
            const available =
                p.stock + (stockLevels[p.id]?.received ?? 0) - (soldQty[p.id] ?? 0);
            const isLow = available <= p.reorderLevel;
            if (isLow && !notifiedLow.current.has(p.id)) {
                notifiedLow.current.add(p.id);
                notifyLowStock(p.name, available, p.reorderLevel);
            } else if (!isLow && notifiedLow.current.has(p.id)) {
                notifiedLow.current.delete(p.id);
            }
        }
    }, [notifReady, prods, stockLevels, soldQty]);

    const value = useMemo<DataState>(
        () => ({
            categories,
            products,
            customers,
            suppliers,
            employees,
            purchaseOrders,
            grvs,
            quotes,
            stockLevels,
            availableStock,
            totalStockValue,
            recordSale,
            listSales,
            reverseSale,
            receivePurchaseOrder,
            addStock,
            writeOffStock,
            currencyCode,
            exchangeRate,
            setCurrency,
            company,
            setCompany: persistCompany,
            tax,
            setTax: persistTax,
            printer,
            setPrinter: persistPrinter,
        }),
        [
            cats,
            prods,
            custs,
            sups,
            grvz,
            stockLevels,
            soldQty,
            pos,
            employees,
            quotes,
            currencyCode,
            exchangeRate,
            company,
            tax,
            printer,
        ],
    );

    return (
        <DataContext.Provider value={value}>{children}</DataContext.Provider>
    );
}

export function useData() {
    const ctx = useContext(DataContext);
    if (!ctx) throw new Error("useData must be used within a DataProvider");
    return ctx;
}
