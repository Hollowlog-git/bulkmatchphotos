import { useState, useEffect, useRef, useCallback } from "react";
import {
  Page, Layout, Card, Text, Button, ButtonGroup, TextField,
  Badge, ProgressBar, Divider, InlineStack, BlockStack, Box, EmptyState, Spinner,
} from "@shopify/polaris";
import { normaliseSku, resolveDrawerNumber, type DrawerRangeConfig } from "../lib/sku";
import { findCustomerNote, type CustomerNoteRecord } from "../lib/customerNotes";
import { assignPackKeys } from "../lib/tradeMeMerge";
import { Thumb } from "../components/Thumb";
import { buildPackItems } from "../lib/packItems";
import { OrderPicker, type OrderPickerOption } from "../components/OrderPicker";
import { OLDER_PACKED_DAYS, PackedList, bagCounts, buildBags, recentBagKeys, type LegacyPackedParcel, type PackedPackageView, type UnmatchedDispatch } from "../components/PackedList";
import { CLEARANCE_LABEL, combineClearance, shopifyOrderClearance, tradeMeJobClearance } from "../lib/clearance";
import { buildWaitingBags, matchBags, pendingAdditionsByBag, type BagIdentity, type BagMatch, type WaitingBagFull } from "../lib/bagMatch";

// Who a package is for, for matching it to bags already packed.
function packageIdentity(orders: Order[]): BagIdentity {
  const u = (xs: (string | null | undefined)[]) => [...new Set(xs.filter((x): x is string => !!x && !!x.trim()))];
  return {
    groupKeys: u(orders.map(o => o.tradeMe?.groupKey)),
    usernames: u(orders.map(o => o.tradeMe?.buyerUsername)),
    emails: u(orders.map(o => o.customerEmail)),
    addresses: orders.flatMap(o => [
      ...(o.deliveryAddressText ? [{ text: o.deliveryAddressText }] : []),
      ...(o.shippingAddress ? [{ structured: { address1: o.shippingAddress.address1, zip: o.shippingAddress.zip } }] : []),
    ]),
  };
}
function bagAgo(iso: string) {
  const h = Math.floor((Date.now() - new Date(iso).getTime()) / 3600000);
  return h < 1 ? "under an hour ago" : h < 24 ? `${h}h ago` : `${Math.floor(h / 24)}d ago`;
}

// Whether a package may be SENT once packed. Every source must be cleared.
function sendClearance(orders: Order[]) {
  return combineClearance(orders.map(o => o.tradeMe ? tradeMeJobClearance(o.tradeMe) : shopifyOrderClearance(o.financialStatus)));
}
const CLEARANCE_STYLE: Record<string, { bg: string; text: string; icon: string }> = {
  cleared: { bg: "#008060", text: "#fff", icon: "✅" },
  payment_outstanding: { bg: "#b45309", text: "#fff", icon: "💳" },
  shipping_not_cleared: { bg: "#a16207", text: "#fff", icon: "📮" },
  blocked: { bg: "#d72c0d", text: "#fff", icon: "⛔" },
  unknown: { bg: "#6b7280", text: "#fff", icon: "❔" },
};

interface LineItem {
  id: string; title: string; quantity: number; sku: string;
  variantTitle?: string; imageUrl?: string | null; productUrl?: string | null;
  productId?: string | null; unitPrice: number; originalUnitPrice: number; currencyCode: string;
}
interface ShippingAddress {
  name: string; address1: string; address2: string;
  city: string; province: string; zip: string; country: string;
}
interface FulfillmentOrder { id: string; status: string; }
interface Order {
  id: string; name: string; createdAt: string; note: string | null; status: string;
  financialStatus: string; totalValue: number;
  customerId: string | null; customer: string; customerEmail: string | null;
  customerTotalOrders: number | null; channel: string;
  shippingTitle: string; shippingAmount: number; shippingOriginalAmount: number;
  shippingWasFree: boolean; hasShippingDiscount: boolean; currencyCode: string;
  discountCodes: string[]; shippingAddress: ShippingAddress | null;
  fulfillmentOrders: FulfillmentOrder[]; lineItems: LineItem[];
  // Only set on Trade Me jobs synced from the local app (/api/trademe-jobs).
  deliveryAddressText?: string | null;
  tradeMe?: {
    groupKey: string; fulfilmentChannel: string; buyerUsername: string | null; purchaseIds: string[];
    // Prepacking v1: may this parcel be SENT? (null = not reported)
    paymentStatus?: string | null; shippingStatus?: string | null;
    dispatchClearance?: string | null; dispatchBlockers?: string[] | null;
    alreadyPackedItems?: number;
  };
  // Which package this order is packed in. Shopify orders group by customer
  // name as before; a Trade Me job joins a Shopify group only on a verified
  // email + address match (lib/tradeMeMerge), otherwise it gets its own key.
  packKey?: string;
}
const packKeyOf = (o: Order) => o.packKey ?? o.customer;
// Shopify orders first, so their customer, email and address lead the package.
const shopifyFirst = (a: Order, b: Order) => Number(!!a.tradeMe) - Number(!!b.tradeMe);
const packLabel = (group: Order[]) => [...group].sort(shopifyFirst)[0]?.customer ?? "";
interface PackItem extends LineItem {
  scanned: number; sortKey: string; orderNames: string[];
}

const PALETTE = [
  { bg: "#d4f57a", text: "#2d4a00" }, { bg: "#ffb3b3", text: "#5c0000" },
  { bg: "#87d4f5", text: "#003a52" }, { bg: "#fff176", text: "#4a3800" },
  { bg: "#f9c8e3", text: "#5c0030" }, { bg: "#ffcc99", text: "#5c2800" },
];
const PURPLE = { bg: "#d4b3f5", text: "#3d1361" };
// Purple joins the rotation from SKU prefix AM onward (idx 12): AM is purple,
// then AN restarts the green/red/blue/yellow/pink/orange cycle, looping
// through purple again every 7 prefixes from there.
const PURPLE_START_IDX = 12;
const PALETTE_FROM_PURPLE = [PURPLE, ...PALETTE];
const STORAGE_KEY = "packcheck_session";
const OMNIVORE_SIGNATURE_SHIPPING_AMOUNT = 12.3;

function isSignatureShipping(o: Order) {
  if (/signature/i.test(o.shippingTitle)) return true;
  // Omnivore orders don't label the shipping line "Signature" — it just says
  // "Post" — so fall back to identifying it by its fixed $12.30 price.
  return Math.abs(o.shippingAmount - OMNIVORE_SIGNATURE_SHIPPING_AMOUNT) < 0.01;
}

function getPrefixColour(sku: string) {
  if (!sku || sku.length < 2) return PALETTE[0];
  const prefix = sku.substring(0, 2).toUpperCase();
  if (!/^[A-Z]{2}$/.test(prefix)) return { bg: "#e0e0e0", text: "#444" };
  const idx = (prefix.charCodeAt(0) - 65) * 26 + (prefix.charCodeAt(1) - 65);
  if (idx < PURPLE_START_IDX) return PALETTE[idx % PALETTE.length];
  return PALETTE_FROM_PURPLE[(idx - PURPLE_START_IDX) % PALETTE_FROM_PURPLE.length];
}
function fmt(amount: number, currency: string) { return `$${amount.toFixed(2)} ${currency}`; }
function timeAgo(dateStr: string): string {
  const diff = Date.now() - new Date(dateStr).getTime();
  const mins = Math.floor(diff / 60000);
  const hours = Math.floor(mins / 60);
  const days = Math.floor(hours / 24);
  if (days > 0) return `${days}d ago`;
  if (hours > 0) return `${hours}h ago`;
  if (mins > 0) return `${mins}m ago`;
  return "just now";
}
function channelBadge(channel: string) {
  if (channel === "Trade Me") return { label: "Trade Me", bg: "#00547a", text: "#fff" };
  if (channel === "Online Store") return { label: "Online Store", bg: "#008060", text: "#fff" };
  if (channel === "Shop App") return { label: "Shop App", bg: "#5c6ac4", text: "#fff" };
  return { label: channel, bg: "#888", text: "#fff" };
}

export default function PackCheck() {
  const [orders, setOrders] = useState<Order[]>([]);
  const [loadingOrders, setLoadingOrders] = useState(false);
  const [selectedOrderIds, setSelectedOrderIds] = useState<string[]>([]);
  const [selectValue, setSelectValue] = useState("");
  const [packItems, setPackItems] = useState<PackItem[]>([]);
  const [scanValue, setScanValue] = useState("");
  const [scanMsg, setScanMsg] = useState<{ text: string; tone: "success" | "critical" | "warning" | "" }>({ text: "", tone: "" });
  const [filter, setFilter] = useState<"all" | "remaining" | "done">("all");
  const [history, setHistory] = useState<string[]>([]);
  const [recording, setRecording] = useState(false);
  const [fulfillMsg, setFulfillMsg] = useState<{ text: string; ok: boolean } | null>(null);
  const movingRef = useRef(false);
  // "To pack" (the packing screen) or "Packed" (packed but not yet sent).
  // "To pack" (packing screen), "Packed" (packed, don't send yet) or
  // "Ready to ship" (packed, paid, cleared).
  const [view, setView] = useState<"topack" | "packed" | "ready" | "sent">("topack");
  const viewRef = useRef<"topack" | "packed" | "ready" | "sent">("topack");
  // Sent history (local dispatch contract v1 or Shopify fulfilment).
  const [sentPackages, setSentPackages] = useState<PackedPackageView[]>([]);
  const [sentLegacy, setSentLegacy] = useState<LegacyPackedParcel[]>([]);
  const [unmatchedDispatches, setUnmatchedDispatches] = useState<UnmatchedDispatch[]>([]);
  const [bagQuery, setBagQuery] = useState("");
  // Packed / Ready to ship hide bags last packed over 14 days ago unless this
  // is on (not remembered: each visit starts with the tidy view).
  const [showOlderPacked, setShowOlderPacked] = useState(false);
  const [packed, setPacked] = useState<PackedPackageView[]>([]);
  const [legacyPacked, setLegacyPacked] = useState<LegacyPackedParcel[]>([]);
  // The packer's answer to "add to this existing bag?" per package (suggest
  // matches only; same-parcel matches are added automatically).
  const [bagChoice, setBagChoice] = useState<Record<string, "add" | "separate">>({});
  const bagChoiceRef = useRef<Record<string, "add" | "separate">>({});
  const waitingBagsRef = useRef<WaitingBagFull[]>([]);
  const [packedDays, setPackedDays] = useState(14);
  const [packedLoading, setPackedLoading] = useState(false);
  const [packedError, setPackedError] = useState<string | null>(null);
  const [undoingId, setUndoingId] = useState<string | null>(null);
  const [muted, setMuted] = useState(() => {
    try { return localStorage.getItem("packcheck_muted") === "1"; } catch { return false; }
  });
  // "Clearance week" toggle: pulls in Trade Me jobs synced from the local app.
  // Off by default: Trade Me sales may already reach Shopify as orders via the
  // Trade Me sales channel, and showing both would double them up.
  const [includeTradeMe, setIncludeTradeMe] = useState(() => {
    try { return localStorage.getItem("packcheck_trademe") === "1"; } catch { return false; }
  });
  const includeTradeMeRef = useRef(includeTradeMe);
  // Number of CLEAR items the local Trade Me app is currently sending. The
  // Clearance week controls only appear while there are some.
  const [clearanceCount, setClearanceCount] = useState(0);
  // Every Trade Me parcel the local app sent (whatever the Clearance week
  // setting), so packed bags can tell when something of theirs is still in
  // To pack.
  const [tmOrdersAll, setTmOrdersAll] = useState<Order[]>([]);
  const [tradeMeError, setTradeMeError] = useState<string | null>(null);
  // Set when Shopify had more open orders than /api/orders loads (150).
  const [ordersCapped, setOrdersCapped] = useState<number | null>(null);
  // "Online shop only" filter (in both modes): when on, hides every package
  // containing a Trade Me order (Trade Me sales-channel / Omnivore orders or
  // synced Trade Me jobs), leaving website and Shop App orders. Stored as
  // showTradeMe = false. Off by default, which shows everything.
  const [showTradeMe, setShowTradeMe] = useState(() => {
    try { return localStorage.getItem("packcheck_show_trademe") !== "0"; } catch { return true; }
  });
  const showTradeMeRef = useRef(showTradeMe);
  const [drawers, setDrawers] = useState<DrawerRangeConfig[]>([]);
  const [customerNotes, setCustomerNotes] = useState<CustomerNoteRecord[]>([]);
  const [noteFormOpen, setNoteFormOpen] = useState(false);
  const [noteFormText, setNoteFormText] = useState("");
  const [savingNote, setSavingNote] = useState(false);
  const [archivingNote, setArchivingNote] = useState(false);
  const scanRef = useRef<HTMLInputElement>(null);
  const autoConfirmTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const packItemsRef = useRef<PackItem[]>([]);
  const ordersRef = useRef<Order[]>([]);
  const selectValueRef = useRef<string>("");
  const historyRef = useRef<string[]>([]);
  const lastSpokenRef = useRef<string>("");
  const lastSpokenDrawerRef = useRef<number | null>(null);
  const speechTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => { packItemsRef.current = packItems; }, [packItems]);
  useEffect(() => { ordersRef.current = orders; }, [orders]);
  useEffect(() => { selectValueRef.current = selectValue; }, [selectValue]);
  useEffect(() => { historyRef.current = history; }, [history]);
  useEffect(() => { setTimeout(() => scanRef.current?.focus(), 300); }, []);
  useEffect(() => {
    (async () => {
      try {
        const res = await fetch("/api/drawers");
        const data = await res.json();
        setDrawers(data.drawers ?? []);
      } catch (e) { console.error("Failed to fetch drawer config", e); }
    })();
  }, []);
  useEffect(() => {
    (async () => {
      try {
        const res = await fetch("/api/customer-notes");
        const data = await res.json();
        setCustomerNotes(data.notes ?? []);
      } catch (e) { console.error("Failed to fetch customer notes", e); }
    })();
  }, []);

  function saveSession(customer: string, items: PackItem[]) {
    try {
      const scannedMap: Record<string, number> = {};
      for (const item of items) if (item.scanned > 0) scannedMap[item.sku || item.id] = item.scanned;
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ customer, scannedMap, ts: Date.now() }));
    } catch {}
  }
  function loadSession(): { customer: string; scannedMap: Record<string, number> } | null {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      const s = JSON.parse(raw);
      if (Date.now() - s.ts > 86400000) { localStorage.removeItem(STORAGE_KEY); return null; }
      return s;
    } catch { return null; }
  }
  function clearSession() { try { localStorage.removeItem(STORAGE_KEY); } catch {} }

  // Groups orders into packages, honouring the Trade Me filter.
  function groupPackages(orderList: Order[]) {
    const groups = new Map<string, Order[]>();
    for (const order of orderList) {
      if (!groups.has(packKeyOf(order))) groups.set(packKeyOf(order), []);
      groups.get(packKeyOf(order))!.push(order);
    }
    if (!showTradeMeRef.current) {
      for (const [key, group] of groups) {
        if (group.some(o => o.tradeMe || o.channel === "Trade Me")) groups.delete(key);
      }
    }
    return groups;
  }
  const newestFirst = (a: [string, Order[]], b: [string, Order[]]) =>
    Math.max(...b[1].map(o => new Date(o.createdAt).getTime())) - Math.max(...a[1].map(o => new Date(o.createdAt).getTime()));

  const fetchOrders = useCallback(async (restoreSession = true) => {
    setLoadingOrders(true);
    try {
      const res = await fetch(`/api/orders?mode=${includeTradeMeRef.current ? "clearance" : "normal"}`);
      const data = await res.json();
      let fetched: Order[] = data.orders ?? [];
      setOrdersCapped(data.truncated ? (data.maxOrders ?? fetched.length) : null);
      setTradeMeError(null);
      // Always check what the local Trade Me app has sent (a quick database
      // read, no Shopify call), so the Clearance week button can appear only
      // when CLEAR items are waiting. They're added to the list only while
      // Clearance week is on.
      try {
        const tmRes = await fetch("/api/trademe-jobs");
        if (!tmRes.ok) throw new Error(`HTTP ${tmRes.status}`);
        const tmData = await tmRes.json();
        const tmOrders: Order[] = tmData.orders ?? [];
        setTmOrdersAll(tmOrders);
        setClearanceCount(tmOrders.reduce((n, o) =>
          n + o.lineItems.filter(li => /^CLEAR-/i.test(li.sku || "")).reduce((q, li) => q + li.quantity, 0), 0));
        if (includeTradeMeRef.current) fetched = assignPackKeys([...fetched, ...tmOrders]);
      } catch (e: any) {
        console.error("Failed to fetch Trade Me jobs", e);
        if (includeTradeMeRef.current) {
          setTradeMeError(`Couldn't load Trade Me jobs (${e.message}). Showing Shopify orders only.`);
        }
      }
      setOrders(fetched);
      ordersRef.current = fetched;
      if (fetched.length > 0) {
        const groups = groupPackages(fetched);
        const session = restoreSession ? loadSession() : null;
        let targetCustomer = "";
        if (session && groups.has(session.customer)) {
          targetCustomer = session.customer;
        } else {
          let latestDate = 0;
          for (const [customer, customerOrders] of groups.entries()) {
            const maxDate = Math.max(...customerOrders.map(o => new Date(o.createdAt).getTime()));
            if (maxDate > latestDate) { latestDate = maxDate; targetCustomer = customer; }
          }
        }
        if (targetCustomer) selectOrderByCustomer(targetCustomer, fetched, session?.scannedMap);
      }
    } catch (e) { console.error("Failed to fetch orders", e); }
    finally { setLoadingOrders(false); }
  }, []);

  useEffect(() => { fetchOrders(); }, [fetchOrders]);

  function toggleTradeMe() {
    const next = !includeTradeMeRef.current;
    includeTradeMeRef.current = next;
    setIncludeTradeMe(next);
    try { localStorage.setItem("packcheck_trademe", next ? "1" : "0"); } catch {}
    if (!next) switchView("topack"); // the status views are Clearance week only
    fetchOrders(false);
  }

  function toggleShowTradeMe() {
    const next = !showTradeMeRef.current;
    showTradeMeRef.current = next;
    setShowTradeMe(next);
    try { localStorage.setItem("packcheck_show_trademe", next ? "1" : "0"); } catch {}
    // Keep the current package if it's still shown; otherwise jump to the
    // newest visible one (or nothing, if none are left).
    const groups = groupPackages(ordersRef.current);
    if (groups.has(selectValueRef.current)) return;
    clearSession();
    const newest = [...groups.entries()].sort(newestFirst)[0];
    if (newest) selectOrderByCustomer(newest[0], ordersRef.current);
    else selectOrder("");
  }

  // Next Order / Space. If every item in the current package is scanned
  // (and nothing over-scanned), it's recorded as packed first and removed
  // from the list; if recording fails, we stay put so nothing is lost.
  async function moveToNextOrder() {
    if (movingRef.current) return;
    movingRef.current = true;
    try {
      const allOrders = ordersRef.current;
      const currentKey = selectValueRef.current;
      if (!allOrders.length) return;
      const groups = groupPackages(allOrders);
      const sorted = [...groups.entries()].sort(newestFirst);
      const keys = sorted.map(([k]) => k);
      const next = sorted[keys.indexOf(currentKey) + 1];

      const items = packItemsRef.current;
      // Packing is only recorded during Clearance week. Normally Next Order
      // just moves on; the order leaves the list once it's dispatched.
      const complete = includeTradeMeRef.current && !!currentKey && items.length > 0 && items.every(i => i.scanned === i.quantity);
      let remaining = allOrders;
      let packedLabel = "";
      if (complete) {
        const pkg = groups.get(currentKey) ?? [];
        if (!(await recordPacked(pkg))) return;
        const ids = new Set(pkg.map(o => o.id));
        remaining = allOrders.filter(o => !ids.has(o.id));
        ordersRef.current = remaining;
        setOrders(remaining);
        packedLabel = `✓ Packed ${packLabel(pkg)} · `;
      }

      clearSession();
      setFulfillMsg(null);
      if (next) {
        selectOrderByCustomer(next[0], remaining);
        setScanMsg({ text: `${packedLabel}→ Moved to ${packLabel(next[1])}`, tone: "success" });
      } else {
        if (complete) selectOrder("");
        setScanMsg({ text: `${packedLabel}No more orders!`, tone: complete ? "success" : "warning" });
      }
    } finally {
      movingRef.current = false;
    }
  }

  function selectOrderByCustomer(customer: string, orderList: Order[], scannedMap?: Record<string, number>) {
    setSelectValue(customer);
    selectValueRef.current = customer;
    setHistory([]); historyRef.current = [];
    lastSpokenDrawerRef.current = null;
    setNoteFormOpen(false);
    setNoteFormText("");
    setScanMsg({ text: "", tone: "" });
    setFulfillMsg(null);
    setFilter("all");
    const customerOrders = orderList.filter(o => packKeyOf(o) === customer).sort(shopifyFirst);
    setSelectedOrderIds(customerOrders.map(o => o.id));
    const sorted = buildPackItems(customerOrders, scannedMap);
    setPackItems(sorted);
    packItemsRef.current = sorted;
    setTimeout(() => { (document.activeElement as HTMLElement)?.blur(); scanRef.current?.focus(); }, 200);
  }

  function selectOrder(value: string) {
    if (!value) { setSelectValue(""); setSelectedOrderIds([]); setPackItems([]); packItemsRef.current = []; clearSession(); return; }
    clearSession();
    selectOrderByCustomer(value, ordersRef.current);
  }

  // ── FULFILLMENT ───────────────────────────────────────────────────────────
  async function fetchPacked() {
    setPackedLoading(true);
    try {
      const res = await fetch("/api/pack-complete");
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.error) throw new Error(data.error ?? `HTTP ${res.status}`);
      setPacked(data.packages ?? []);
      setLegacyPacked(data.legacy ?? []);
      setSentPackages(data.sentPackages ?? []);
      setSentLegacy(data.sentLegacy ?? []);
      setUnmatchedDispatches(data.unmatchedDispatches ?? []);
      waitingBagsRef.current = buildWaitingBags(data.packages ?? [], data.legacy ?? []);
      setPackedDays(data.days ?? 14);
      setPackedError(null);
    } catch (e: any) {
      setPackedError(`Couldn't load packed orders (${e.message}).`);
    } finally {
      setPackedLoading(false);
    }
  }
  useEffect(() => { fetchPacked(); }, []);

  function switchView(next: "topack" | "packed" | "ready" | "sent") {
    viewRef.current = next;
    setView(next);
    if (next !== "topack") fetchPacked();
  }

  async function undoPacked(pkg: PackedPackageView) {
    if (!confirm(`Undo packed for ${pkg.customer || pkg.label}? It goes back to "To pack".`)) return;
    setUndoingId(pkg.id);
    try {
      const res = await fetch("/api/pack-complete", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ packageId: pkg.id }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.error) throw new Error(data.error ?? `HTTP ${res.status}`);
      setPacked(ps => ps.filter(p => p.id !== pkg.id));
      fetchOrders(false);
    } catch (e: any) {
      setPackedError(`Couldn't undo (${e.message}).`);
    } finally {
      setUndoingId(null);
    }
  }

  async function undoLegacyPacked(parcel: LegacyPackedParcel) {
    if (!confirm(`Undo packed for ${parcel.buyer ?? `parcel ${parcel.groupKey}`} (${parcel.purchaseIds.length} Trade Me items)? They come back to "To pack" after the local app's next sync.`)) return;
    setUndoingId(`legacy:${parcel.groupKey}`);
    try {
      const res = await fetch("/api/pack-complete", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ legacyGroupKey: parcel.groupKey }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.error) throw new Error(data.error ?? `HTTP ${res.status}`);
      setLegacyPacked(ls => ls.filter(l => l.groupKey !== parcel.groupKey));
    } catch (e: any) {
      setPackedError(`Couldn't undo (${e.message}).`);
    } finally {
      setUndoingId(null);
    }
  }

  // Records a fully scanned package as packed. Nothing is fulfilled in
  // Shopify: Shopify orders are recorded (and hidden from Pack Check), Trade
  // Me purchases are recorded, and the local Trade Me app reads both back on
  // its next "Sync central Pack Check".
  async function recordPacked(pkgOrders: Order[]): Promise<boolean> {
    // Bag: same Trade Me parcel → its existing bag automatically; same buyer
    // elsewhere → only if the packer chose "Add to this bag".
    const match = matchBags(packageIdentity(pkgOrders), waitingBagsRef.current);
    const key = packKeyOf(pkgOrders[0]);
    const addToBagId = match && (match.kind === "definite" || (match.kind === "suggest" && bagChoiceRef.current[key] === "add"))
      && (match.bag as WaitingBagFull).fileable ? match.bag.bagId : null;
    // Exactly what was loaded and scanned, with quantities, so the server can
    // check nothing changed since (holds, refunds, new items, fulfilment...).
    const shopifyOrders = pkgOrders.filter(o => !o.tradeMe).map(o => ({
      id: o.id, name: o.name, lineItems: o.lineItems.map(li => ({ id: li.id, quantity: li.quantity })),
    }));
    const tradeMePurchases = pkgOrders.flatMap(o =>
      o.tradeMe ? o.lineItems.map(li => ({
        purchaseId: li.id.replace(/^trademe:/, ""), groupKey: o.tradeMe!.groupKey, quantity: li.quantity,
      })) : []);
    if (!shopifyOrders.length && !tradeMePurchases.length) return true;
    setRecording(true);
    setFulfillMsg(null);
    try {
      const res = await fetch("/api/pack-complete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          shopifyOrders,
          tradeMePurchases,
          label: packLabel(pkgOrders),
          ...(addToBagId ? { addToBagId } : {}),
          // A copy of what was packed, for the Packed view.
          snapshot: {
            customer: packLabel(pkgOrders),
            email: [...pkgOrders].sort(shopifyFirst)[0]?.customerEmail ?? null,
            orders: pkgOrders.map(o => ({ id: o.id, name: o.name, channel: o.channel })),
            items: packItemsRef.current.map(i => ({ sku: i.sku, title: i.title, quantity: i.quantity, imageUrl: i.imageUrl ?? null })),
            identity: packageIdentity(pkgOrders),
          },
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 409 && Array.isArray(data.conflicts)) {
        // Items already packed are reported apart from real changes, so an
        // older screen doesn't make a packed item look like a problem.
        const packed = data.conflicts.filter((c: any) => c.code === "already_packed").map((c: any) => c.ref);
        const other = data.conflicts.filter((c: any) => c.code !== "already_packed");
        const parts = [
          packed.length ? `already packed: ${packed.join(", ")}` : "",
          other.map((c: any) => `${c.ref}: ${c.reason}`).join("; "),
        ].filter(Boolean);
        if (!other.length) {
          // Only "already packed": this screen is just out of date. Refresh it
          // (keeping scans) so packed items drop out and anything still to
          // pack in this package stays on screen.
          const text = `ℹ️ Already packed (${packed.join(", ")}) — screen refreshed. Nothing else changed.`;
          await fetchOrders(true);
          setScanMsg({ text, tone: "warning" });
          return false;
        }
        const text = `⚠️ Not recorded — this package changed since it was loaded (${parts.join("; ")}). Press Refresh and re-check it.`;
        setFulfillMsg({ text, ok: false });
        setScanMsg({ text, tone: "critical" });
        return false;
      }
      if (!res.ok || data.error) throw new Error(data.error ?? `HTTP ${res.status}`);
      fetchPacked();
      return true;
    } catch (e: any) {
      const text = `❌ Couldn't record as packed (${e.message}). Still on this order — try again.`;
      setFulfillMsg({ text, ok: false });
      setScanMsg({ text, tone: "critical" });
      return false;
    } finally {
      setRecording(false);
    }
  }

  // ── KEY CAPTURE ───────────────────────────────────────────────────────────
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (viewRef.current !== "topack") return; // packing shortcuts only on To pack
      const tag = (e.target as HTMLElement).tagName;
      const isInput = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || tag === "BUTTON";
      const scanFocused = document.activeElement === scanRef.current;
      if (e.key === "j" || e.key === "J") {
        if (isInput && !scanFocused) return;
        e.preventDefault();
        const next = packItemsRef.current.find(i => i.scanned < i.quantity);
        if (next) markPackedDirect(next);
        return;
      }
      if (e.key === "k" || e.key === "K") {
        if (isInput && !scanFocused) return;
        e.preventDefault();
        undoLastDirect();
        return;
      }
      if (e.key === " ") {
        if (isInput) return;
        e.preventDefault();
        moveToNextOrder();
        return;
      }
      if (isInput) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key.length > 1 && e.key !== "Backspace") return;
      if (packItemsRef.current.length === 0) return;
      e.preventDefault();
      scanRef.current?.focus();
      if (e.key === "Backspace") {
        setScanValue(prev => prev.slice(0, -1));
        if (autoConfirmTimer.current) clearTimeout(autoConfirmTimer.current);
        return;
      }
      if (e.key.length === 1) {
        setScanValue(prev => {
          const next = prev + e.key;
          if (autoConfirmTimer.current) clearTimeout(autoConfirmTimer.current);
          autoConfirmTimer.current = setTimeout(() => confirmScanDirect(next), 300);
          return next;
        });
      }
    };
    document.addEventListener("keydown", handleKeyDown, true);
    return () => document.removeEventListener("keydown", handleKeyDown, true);
  }, []);

  const selectedOrders = orders.filter(o => selectedOrderIds.includes(o.id)).sort(shopifyFirst);
  const totalShipping = selectedOrders.reduce((s, o) => s + o.shippingAmount, 0);
  const totalOrderValue = selectedOrders.reduce((s, o) => s + o.totalValue, 0);
  // Shopify orders merged with a Trade Me job. The Trade Me package total can
  // already include Buy Now goods that are also Shopify orders, so the two
  // sources are shown side by side and never added together.
  const isMixedPackage = selectedOrders.some(o => o.tradeMe) && selectedOrders.some(o => !o.tradeMe);
  const sourceAmounts = isMixedPackage ? [
    { label: "Shopify orders", value: selectedOrders.filter(o => !o.tradeMe).reduce((s, o) => s + o.totalValue, 0), shipping: selectedOrders.filter(o => !o.tradeMe).reduce((s, o) => s + o.shippingAmount, 0) },
    { label: "Trade Me package", value: selectedOrders.filter(o => o.tradeMe).reduce((s, o) => s + o.totalValue, 0), shipping: selectedOrders.filter(o => o.tradeMe).reduce((s, o) => s + o.shippingAmount, 0) },
  ] : [];
  // Trade Me shipping status from the local app (prepacking v1) overrides the
  // dollar amount: $0 can be a manual approval, and a positive amount isn't
  // proof the whole parcel's shipping is covered.
  const SHIP_CLEARED = ["correct", "manually_approved", "refunded"];
  const tmShipStatuses = selectedOrders.map(o => o.tradeMe?.shippingStatus).filter((x): x is string => !!x);
  const tmShipBad = tmShipStatuses.find(st => !SHIP_CLEARED.includes(st)) ?? null;
  const tmShipManual = !tmShipBad && tmShipStatuses.includes("manually_approved");
  const shippingOk = tmShipBad ? false : totalShipping > 0 || tmShipManual;
  const noShippingPaid = selectedOrders.length > 0 && !shippingOk;
  const allDiscountCodes = selectedOrders.flatMap(o => o.discountCodes.map(code => ({ code, orderName: o.name })));
  const hasAnyIssue = noShippingPaid || allDiscountCodes.length > 0;
  const shippingAddress = selectedOrders.find(o => o.shippingAddress)?.shippingAddress ?? null;
  const orderNotes = selectedOrders
    .filter(o => o.note && o.note.trim())
    .map(o => ({ orderName: o.name, note: o.note as string }));
  const activeCustomerNote = selectedOrders[0]
    ? findCustomerNote(
        { customerId: selectedOrders[0].customerId, customerEmail: selectedOrders[0].customerEmail, customer: selectedOrders[0].customer },
        customerNotes,
      )
    : null;

  function openNoteForm() {
    setNoteFormText(activeCustomerNote?.note ?? "");
    setNoteFormOpen(true);
  }

  async function saveCustomerNote() {
    const order = selectedOrders[0];
    if (!order || !noteFormText.trim()) return;
    setSavingNote(true);
    try {
      const res = await fetch("/api/customer-notes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: activeCustomerNote?.id,
          customerId: order.customerId,
          customerEmail: order.customerEmail,
          customerName: order.customer,
          note: noteFormText.trim(),
        }),
      });
      if (!res.ok) throw new Error("Save failed");
      const refreshed = await (await fetch("/api/customer-notes")).json();
      setCustomerNotes(refreshed.notes ?? []);
      setNoteFormOpen(false);
    } catch (e) {
      console.error("Failed to save customer note", e);
      setScanMsg({ text: "Failed to save customer note.", tone: "critical" });
    } finally {
      setSavingNote(false);
    }
  }

  async function archiveCustomerNote() {
    if (!activeCustomerNote) return;
    setArchivingNote(true);
    try {
      const res = await fetch("/api/customer-notes", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: activeCustomerNote.id }),
      });
      if (!res.ok) throw new Error("Archive failed");
      setCustomerNotes(ns => ns.filter(n => n.id !== activeCustomerNote.id));
    } catch (e) {
      console.error("Failed to archive customer note", e);
      setScanMsg({ text: "Failed to archive customer note.", tone: "critical" });
    } finally {
      setArchivingNote(false);
    }
  }

  const currencyCode = selectedOrders[0]?.currencyCode ?? "NZD";
  const customerEmail = selectedOrders[0]?.customerEmail ?? null;
  const customerTotalOrders = selectedOrders[0]?.customerTotalOrders ?? null;
  const hasSignature = selectedOrders.some(o => !o.tradeMe && isSignatureShipping(o));
  // Shown whenever a package isn't cleared to send; a cleared package only
  // gets the (green) banner when Trade Me items are involved, so ordinary
  // paid website orders stay uncluttered.
  const clearanceAll = selectedOrders.length ? sendClearance(selectedOrders) : null;
  const currentClearance = clearanceAll && (clearanceAll.state !== "cleared" || selectedOrders.some(o => o.tradeMe)) ? clearanceAll : null;
  const prepackedAlready = selectedOrders.reduce((n, o) => n + (o.tradeMe?.alreadyPackedItems ?? 0), 0);
  // Bags last packed over 14 days ago are hidden from Packed / Ready to ship by
  // default and are never suggested for "Add to existing bag" (most likely
  // already sent); recent ones only.
  const recentKeys = recentBagKeys(packed, legacyPacked);
  const waitingBags = buildWaitingBags(
    packed.filter((p: any) => recentKeys.has(p.bagId ?? p.id)) as any,
    legacyPacked.filter(l => recentKeys.has(`legacy:${l.groupKey}`)) as any,
  );
  // Clearance week mode: the status views (Packed / Ready to ship / Sent)
  // and the existing-bag prompts only show while it's on. The button stays
  // available while CLEAR items are coming through OR packed bags are still
  // waiting to be sent, so the Ready to ship list can't disappear on you.
  const clearanceAvailable = clearanceCount > 0 || packed.length > 0 || legacyPacked.length > 0;
  // Clearance week mode is simply the toggle. The button shows whenever it's
  // on (so it can always be turned off) or there's clearance work about.
  const clearanceOn = includeTradeMe;
  useEffect(() => { if (!clearanceOn && viewRef.current !== "topack") switchView("topack"); }, [clearanceOn]);
  // Everything still in To pack (all Shopify orders + all Trade Me parcels,
  // ignoring the view filters), as packages, matched to packed bags. A bag
  // with something waiting isn't ready to ship.
  const waitingByBag = (() => {
    const all = assignPackKeys([...orders.filter(o => !o.tradeMe), ...tmOrdersAll]);
    const groups = new Map<string, Order[]>();
    for (const o of all) groups.set(packKeyOf(o), [...(groups.get(packKeyOf(o)) ?? []), o]);
    return pendingAdditionsByBag([...groups.values()].map(g => ({
      identity: packageIdentity(g),
      labels: g.flatMap(o => o.tradeMe ? o.lineItems.map(li => li.sku || li.title) : [o.name]),
    })), waitingBags);
  })();
  const bagMatch: BagMatch | null = selectedOrders.length ? matchBags(packageIdentity(selectedOrders), waitingBags) : null;
  function chooseBag(choice: "add" | "separate") {
    const next = { ...bagChoiceRef.current, [selectValue]: choice };
    bagChoiceRef.current = next;
    setBagChoice(next);
    setTimeout(() => scanRef.current?.focus(), 50);
  }
  const tradeMeAddress = !shippingAddress ? selectedOrders.find(o => o.deliveryAddressText)?.deliveryAddressText ?? null : null;

  const totalQty = packItems.reduce((s, i) => s + i.quantity, 0);
  const scannedQty = packItems.reduce((s, i) => s + Math.min(i.scanned, i.quantity), 0);
  const progressPct = totalQty ? Math.round((scannedQty / totalQty) * 100) : 0;
  const hasOverScan = packItems.some(i => i.scanned > i.quantity);
  const allPacked = packItems.length > 0 && packItems.every(i => i.scanned >= i.quantity) && !hasOverScan;
  const mostValuable = packItems.length > 0 ? [...packItems].sort((a, b) => (b.unitPrice * b.quantity) - (a.unitPrice * a.quantity))[0] : null;

  const sortedPackItems = [...packItems].sort((a, b) => {
    const aDone = a.scanned >= a.quantity, bDone = b.scanned >= b.quantity;
    if (aDone && !bDone) return 1;
    if (!aDone && bDone) return -1;
    return a.sortKey.localeCompare(b.sortKey);
  });
  const filteredItems = sortedPackItems.filter(item => {
    const done = item.scanned >= item.quantity;
    if (filter === "remaining") return !done;
    if (filter === "done") return done;
    return true;
  });
  const nextItem = packItems.find(i => i.scanned < i.quantity);
  const nextColour = nextItem ? getPrefixColour(nextItem.sku) : PALETTE[0];
  const packageCount = groupPackages(orders).size;

  // Persist mute preference, and stop speaking immediately when muted
  useEffect(() => {
    try { localStorage.setItem("packcheck_muted", muted ? "1" : "0"); } catch {}
    if (muted) {
      if (speechTimerRef.current) clearTimeout(speechTimerRef.current);
      if ("speechSynthesis" in window) window.speechSynthesis.cancel();
    }
  }, [muted]);

  // Speak the next SKU aloud whenever it changes
  useEffect(() => {
    if (muted) return;
    if (!nextItem?.sku) return;
    if (lastSpokenRef.current === nextItem.sku) return;
    lastSpokenRef.current = nextItem.sku;
    try {
      if (!("speechSynthesis" in window)) return;
      // "AB-376" -> "A B, 3 7 6" so digits are read individually
      const m = nextItem.sku.match(/^([A-Z]{2})-(\d+)$/);
      const spoken = m
        ? `${m[1].split("").join(" ")}, ${m[2].split("").join(" ")}`
        : nextItem.sku.split("").join(" ");

      // Announce a drawer change before the SKU when the next item lives in
      // a different drawer than the last one we called out.
      const drawerNumber = resolveDrawerNumber(nextItem.sku, drawers);
      const drawerChanged = drawerNumber !== null && drawerNumber !== lastSpokenDrawerRef.current;
      if (drawerNumber !== null) lastSpokenDrawerRef.current = drawerNumber;
      const utterance = drawerChanged ? `Change to drawer ${drawerNumber}. ${spoken}` : spoken;

      window.speechSynthesis.cancel();
      if (speechTimerRef.current) clearTimeout(speechTimerRef.current);
      // Chrome/Edge often clip the first syllable if speak() fires right after
      // cancel() — give the engine a beat to reset before queuing the utterance.
      speechTimerRef.current = setTimeout(() => {
        const utter = new SpeechSynthesisUtterance(utterance);
        utter.rate = 0.95;
        utter.volume = 1;
        window.speechSynthesis.speak(utter);
      }, 150);
    } catch {}
  }, [nextItem?.sku, muted, drawers]);

  function handleScanChange(value: string) {
    setScanValue(value);
    if (autoConfirmTimer.current) clearTimeout(autoConfirmTimer.current);
    if (value.trim()) autoConfirmTimer.current = setTimeout(() => confirmScanDirect(value), 300);
  }

  function confirmScanDirect(raw: string) {
    if (autoConfirmTimer.current) clearTimeout(autoConfirmTimer.current);
    raw = raw.trim();
    if (!raw) return;
    const sku = normaliseSku(raw);
    setScanValue("");
    const items = packItemsRef.current;
    if (!items.length) { setScanMsg({ text: "Load an order first.", tone: "warning" }); return; }
    const idx = items.findIndex(i =>
      (i.sku && (i.sku === sku || i.sku === raw.toUpperCase())) || i.title.toLowerCase() === raw.toLowerCase()
    );
    if (idx === -1) { setScanMsg({ text: `❌ "${sku}" not in this order!`, tone: "critical" }); return; }
    setPackItems(prev => {
      const updated = [...prev];
      updated[idx] = { ...updated[idx], scanned: updated[idx].scanned + 1 };
      const item = updated[idx];
      const label = item.sku || item.title;
      if (item.scanned > item.quantity) setScanMsg({ text: `⚠️ ${label} — OVER-SCANNED`, tone: "critical" });
      else if (item.scanned === item.quantity) setScanMsg({ text: `✓ ${label} complete`, tone: "success" });
      else setScanMsg({ text: `✓ ${label} (${item.scanned}/${item.quantity})`, tone: "success" });
      packItemsRef.current = updated;
      saveSession(selectValueRef.current, updated);
      return updated;
    });
    setHistory(h => { const next = [...h, items[idx].sku || items[idx].title]; historyRef.current = next; return next; });
    setTimeout(() => scanRef.current?.focus(), 50);
  }

  function confirmScan(rawOverride?: string) { confirmScanDirect(rawOverride ?? scanValue); }

  function markPackedDirect(item: PackItem) {
    const key = item.sku || item.title;
    setPackItems(prev => {
      const idx = prev.findIndex(i => (i.sku || i.title) === key);
      if (idx === -1) return prev;
      const updated = [...prev];
      updated[idx] = { ...updated[idx], scanned: updated[idx].scanned + 1 };
      const u = updated[idx];
      if (u.scanned > u.quantity) setScanMsg({ text: `⚠️ ${key} — OVER-SCANNED`, tone: "critical" });
      else if (u.scanned === u.quantity) setScanMsg({ text: `✓ ${key} complete`, tone: "success" });
      else setScanMsg({ text: `✓ ${key} (${u.scanned}/${u.quantity})`, tone: "success" });
      packItemsRef.current = updated;
      saveSession(selectValueRef.current, updated);
      return updated;
    });
    setHistory(h => { const next = [...h, key]; historyRef.current = next; return next; });
  }

  function markPacked(item: PackItem) { markPackedDirect(item); }

  function undoLastDirect() {
    const h = historyRef.current;
    if (!h.length) { setScanMsg({ text: "Nothing to undo.", tone: "warning" }); return; }
    const lastKey = h[h.length - 1];
    const newHistory = h.slice(0, -1);
    setHistory(newHistory); historyRef.current = newHistory;
    setPackItems(prev => {
      const idx = prev.findIndex(i => (i.sku || i.title) === lastKey);
      if (idx === -1) return prev;
      const updated = [...prev];
      updated[idx] = { ...updated[idx], scanned: Math.max(0, updated[idx].scanned - 1) };
      packItemsRef.current = updated;
      saveSession(selectValueRef.current, updated);
      return updated;
    });
    setScanMsg({ text: `↩ Undid: ${lastKey}`, tone: "warning" });
  }

  function undoLast() { undoLastDirect(); }

  function resetScans() {
    if (!confirm("Reset all scan counts for this order?")) return;
    const reset = packItems.map(i => ({ ...i, scanned: 0 }));
    setPackItems(reset); packItemsRef.current = reset;
    setHistory([]); historyRef.current = [];
    setScanMsg({ text: "Scans reset.", tone: "warning" });
    clearSession();
  }

  const groupedOptions = () => {
    const groups = groupPackages(orders);
    const options: OrderPickerOption[] = [];
    const sorted = [...groups.entries()].sort((a, b) => {
      const aDate = Math.max(...a[1].map(o => new Date(o.createdAt).getTime()));
      const bDate = Math.max(...b[1].map(o => new Date(o.createdAt).getTime()));
      return bDate - aDate;
    });
    for (const [packKey, customerOrders] of sorted) {
      const customer = packLabel(customerOrders);
      const linked = customerOrders.some(o => o.tradeMe) && customerOrders.some(o => !o.tradeMe);
      const sendState = sendClearance(customerOrders).state;
      const bm = matchBags(packageIdentity(customerOrders), waitingBags);
      const bagMark = !clearanceOn || !bm ? "" : bm.kind === "definite" ? " ➕ Add to existing bag" : bm.kind === "suggest" ? " ➕? existing bag" : " ❔ bag";
      const sendMark = !clearanceOn || sendState === "cleared" ? "" : sendState === "payment_outstanding" ? " 💳 prepack" : sendState === "blocked" ? " ⛔" : sendState === "shipping_not_cleared" ? " 📮" : " ❔";
      const totalLines = customerOrders.reduce((s, o) => s + o.lineItems.length, 0);
      const orderCount = customerOrders.length;
      const orderLabel = orderCount > 1 ? `${orderCount} orders` : customerOrders[0].name;
      const totalS = customerOrders.reduce((s, o) => s + o.shippingAmount, 0);
      const hasIssue = totalS === 0 || customerOrders.some(o => o.discountCodes.length > 0);
      const hasNoSku = customerOrders.some(o => o.lineItems.some(i => !i.sku));
      const ageDays = Math.floor((Date.now() - Math.min(...customerOrders.map(o => new Date(o.createdAt).getTime()))) / 86400000);
      const ageLabel = ageDays >= 2 ? ` 🕐${ageDays}d` : "";
      options.push({
        label: `${customer} — ${orderLabel}${linked ? " + Trade Me" : ""} · ${totalLines} item${totalLines !== 1 ? "s" : ""}${ageLabel}${hasIssue ? " ⚠️" : ""}${hasNoSku ? " 📋" : ""}${sendMark}${bagMark}`,
        value: packKey,
        // Everything the search box matches against.
        search: customerOrders
          .flatMap(o => [o.customer, o.name, o.customerEmail ?? "", o.tradeMe?.buyerUsername ?? ""])
          .join(" ")
          .toLowerCase()
          .replace(/#/g, " "),
      });
    }
    return options;
  };

  return (
    <Page>
      <Layout>

        {/* ── CUSTOMER NOTE ── */}
        {view === "topack" && activeCustomerNote && (
          <Layout.Section>
            <div style={{ background: "#ff6a00", borderRadius: 10, padding: "14px 20px", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
                <span style={{ fontSize: 26 }}>📌</span>
                <div>
                  <div style={{ color: "#fff", fontWeight: 700, fontSize: 13, textTransform: "uppercase", letterSpacing: 0.5 }}>
                    Note for {activeCustomerNote.customerName}
                  </div>
                  <div style={{ color: "#fff", fontWeight: 700, fontSize: 18 }}>{activeCustomerNote.note}</div>
                </div>
              </div>
              <Button onClick={archiveCustomerNote} loading={archivingNote}>Archive note</Button>
            </div>
          </Layout.Section>
        )}

        {/* ── HEADER: title + view switch | filters + sound + refresh ── */}
        <Layout.Section>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 12 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 16, flexWrap: "wrap" }}>
              <Text variant="headingLg" as="h1">Pack Check</Text>
              {clearanceOn && <ButtonGroup variant="segmented">
                <Button pressed={view === "topack"} onClick={() => switchView("topack")}>{`To pack (${packageCount})`}</Button>
                <Button pressed={view === "packed"} onClick={() => switchView("packed")}>{`Packed (${bagCounts(packed, legacyPacked, waitingByBag, showOlderPacked).packed})`}</Button>
                <Button pressed={view === "ready"} onClick={() => switchView("ready")}>{`Ready to ship (${bagCounts(packed, legacyPacked, waitingByBag, showOlderPacked).ready})`}</Button>
                <Button pressed={view === "sent"} onClick={() => switchView("sent")}>{`Sent (${buildBags(sentPackages, sentLegacy).length})`}</Button>
              </ButtonGroup>}
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              {(clearanceOn || clearanceAvailable) && (
                <Button onClick={toggleTradeMe} pressed={includeTradeMe}>
                  {`${includeTradeMe ? "✓ " : ""}Clearance week (${clearanceCount})`}
                </Button>
              )}
              <Button onClick={toggleShowTradeMe} pressed={!showTradeMe}>{showTradeMe ? "Online shop only" : "✓ Online shop only"}</Button>
              <button
                type="button"
                onClick={() => setMuted(m => !m)}
                title={muted ? "Sound off — click to unmute" : "Sound on — click to mute"}
                aria-label={muted ? "Unmute" : "Mute"}
                aria-pressed={muted}
                style={{ width: 32, height: 32, padding: 0, display: "inline-flex", alignItems: "center", justifyContent: "center", fontSize: 16, lineHeight: 1, background: "#fff", border: "1px solid #c9cccf", borderRadius: 8, cursor: "pointer", boxShadow: "0 1px 0 rgba(0,0,0,0.05)" }}
              >
                {muted ? "🔇" : "🔊"}
              </button>
              <Button onClick={() => (view !== "topack" ? fetchPacked() : fetchOrders(false))} loading={view !== "topack" ? packedLoading : loadingOrders}>Refresh</Button>
            </div>
          </div>
        </Layout.Section>

        {view !== "topack" && (
          <>
            <Layout.Section>
              <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <div style={{ flex: 1 }}>
                  <TextField
                    label="Search bags" labelHidden autoComplete="off" clearButton onClearButtonClick={() => setBagQuery("")}
                    value={bagQuery} onChange={setBagQuery}
                    placeholder="Search name, Trade Me username, bag code, order #, SKU or address…"
                  />
                </div>
                {view !== "sent" && bagCounts(packed, legacyPacked).older > 0 && (
                  <Button pressed={showOlderPacked} onClick={() => setShowOlderPacked(v => !v)}>
                    {`${showOlderPacked ? "✓ " : ""}Show older packed (${bagCounts(packed, legacyPacked).older})`}
                  </Button>
                )}
              </div>
              {view !== "sent" && !showOlderPacked && bagCounts(packed, legacyPacked).older > 0 && (
                <div style={{ fontSize: 12, color: "#666", marginTop: 4 }}>
                  Hiding bags last packed more than {OLDER_PACKED_DAYS} days ago.
                </div>
              )}
            </Layout.Section>
            <Layout.Section>
              <PackedList packages={view === "sent" ? sentPackages : packed} legacy={view === "sent" ? sentLegacy : legacyPacked}
                days={packedDays} loading={packedLoading} error={packedError}
                undoingId={undoingId} onUndo={undoPacked} onUndoLegacy={undoLegacyPacked} mode={view} query={bagQuery}
                waitingByBag={waitingByBag} unmatched={unmatchedDispatches} showOlder={showOlderPacked} />
            </Layout.Section>
          </>
        )}

        {view === "topack" && (<>
        {/* ── ORDER SEARCH + PROGRESS ── */}
        <Layout.Section>
          <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
            <div style={{ flex: "2 1 320px", minWidth: 0 }}>
              {loadingOrders ? <InlineStack align="start"><Spinner size="small" /></InlineStack> : (
                <OrderPicker options={groupedOptions()} value={selectValue} onSelect={selectOrder} />
              )}
            </div>
            {packItems.length > 0 && (
              <div style={{ flex: "1 1 220px", minWidth: 0 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                  <div style={{ flex: 1 }}>
                    <ProgressBar progress={progressPct} tone={hasOverScan ? "critical" : progressPct === 100 ? "success" : "highlight"} size="medium" />
                  </div>
                  <Text variant="bodyMd" as="span" fontWeight="bold">{scannedQty}/{totalQty}</Text>
                </div>
              </div>
            )}
          </div>
        </Layout.Section>

        {ordersCapped !== null && (
          <Layout.Section>
            <div style={{ background: "#fff3cd", border: "1px solid #f0c040", borderRadius: 8, padding: "10px 16px", color: "#856404", fontWeight: 700 }}>
              ⚠️ Only the oldest {ordersCapped} unfulfilled orders are loaded. Newer orders are not shown until some are fulfilled.
            </div>
          </Layout.Section>
        )}

        {tradeMeError && (
          <Layout.Section>
            <div style={{ background: "#fff3cd", border: "1px solid #f0c040", borderRadius: 8, padding: "10px 16px", color: "#856404", fontWeight: 700 }}>
              ⚠️ {tradeMeError}
            </div>
          </Layout.Section>
        )}

        {/* ── EXISTING BAG: this buyer already has a packed bag waiting ── */}
        {clearanceOn && bagMatch && (() => {
          const bag = bagMatch.kind === "ambiguous" ? null : bagMatch.bag;
          const contents = bag ? bag.items.map(i => i.sku || i.title).slice(0, 12).join(", ") + (bag.items.length > 12 ? ` +${bag.items.length - 12} more` : "") : "";
          const head = bag ? `${bag.code} · ${bag.label} · packed ${bagAgo(bag.packedAt)} · ${bag.items.reduce((n, i) => n + i.quantity, 0)} items` : "";
          const style = (bg: string) => ({ background: bg, color: "#fff", borderRadius: 10, padding: "14px 20px" });
          if (bagMatch.kind === "definite") return (
            <Layout.Section>
              <div style={style("#1d4ed8")}>
                <div style={{ fontWeight: 800, fontSize: 19 }}>➕ Add to existing bag — {bag!.code}</div>
                <div style={{ fontSize: 14, marginTop: 2 }}>Same Trade Me parcel. {head}</div>
                <div style={{ fontSize: 13, marginTop: 4, opacity: 0.9 }}>Already in the bag: {contents}</div>
                <div style={{ fontSize: 13, marginTop: 4, fontWeight: 700 }}>Put these new cards in that bag. {(bag as WaitingBagFull).fileable ? "They'll be recorded as part of it." : "(Packed with the earlier button — recorded as the same parcel.)"}</div>
              </div>
            </Layout.Section>
          );
          if (bagMatch.kind === "suggest") {
            const choice = bagChoice[selectValue];
            return (
              <Layout.Section>
                <div style={style(choice === "add" ? "#1d4ed8" : choice === "separate" ? "#4b5563" : "#7c3aed")}>
                  <div style={{ fontWeight: 800, fontSize: 19 }}>
                    {choice === "add" ? `➕ Adding to existing bag — ${bag!.code}` : choice === "separate" ? "Packing as a separate bag" : `📦 This buyer already has a packed bag — ${bag!.code}`}
                  </div>
                  <div style={{ fontSize: 14, marginTop: 2 }}>Different parcel/order, same buyer, matching delivery address. {head}</div>
                  <div style={{ fontSize: 13, marginTop: 4, opacity: 0.9 }}>Already in the bag: {contents}</div>
                  <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
                    <Button variant={choice === "add" ? "primary" : "secondary"} onClick={() => chooseBag("add")}>Add to {bag!.code}</Button>
                    <Button variant={choice === "separate" ? "primary" : "secondary"} onClick={() => chooseBag("separate")}>Keep separate</Button>
                  </div>
                  {!choice && <div style={{ fontSize: 12, marginTop: 6 }}>Not combined unless you choose "Add".</div>}
                </div>
              </Layout.Section>
            );
          }
          if (bagMatch.kind === "unconfirmed_address") return (
            <Layout.Section>
              <div style={style("#92400e")}>
                <div style={{ fontWeight: 800, fontSize: 17 }}>⚠️ Same buyer has a packed bag ({bag!.code}), but the delivery address doesn't match or can't be checked</div>
                <div style={{ fontSize: 13, marginTop: 2 }}>{head}. Packing as a separate bag — check the address before combining by hand.</div>
              </div>
            </Layout.Section>
          );
          if (bagMatch.kind === "blocked") return (
            <Layout.Section>
              <div style={style("#b91c1c")}>
                <div style={{ fontWeight: 800, fontSize: 17 }}>⛔ This buyer's existing bag {bag!.code} is on hold, blocked or possibly dispatched — don't add to it</div>
                <div style={{ fontSize: 13, marginTop: 2 }}>{head}. Packing as a separate bag.</div>
              </div>
            </Layout.Section>
          );
          return (
            <Layout.Section>
              <div style={style("#92400e")}>
                <div style={{ fontWeight: 800, fontSize: 17 }}>⚠️ This buyer has {bagMatch.bags.length} packed bags — can't tell which one to add to</div>
                <div style={{ fontSize: 13, marginTop: 2 }}>{bagMatch.bags.map(b => `${b.code} (packed ${bagAgo(b.packedAt)})`).join(" · ")}. Packing as a separate bag — check the Packed view.</div>
              </div>
            </Layout.Section>
          );
        })()}

        {/* ── SEND STATUS (prepacking): packing is always allowed; this says
             whether the parcel may be sent once packed. ── */}
        {clearanceOn && currentClearance && (
          <Layout.Section>
            <div style={{ background: CLEARANCE_STYLE[currentClearance.state].bg, color: CLEARANCE_STYLE[currentClearance.state].text, borderRadius: 10, padding: "12px 20px", display: "flex", alignItems: "center", gap: 12 }}>
              <span style={{ fontSize: 24 }}>{CLEARANCE_STYLE[currentClearance.state].icon}</span>
              <div>
                <div style={{ fontWeight: 700, fontSize: 17 }}>
                  {CLEARANCE_LABEL[currentClearance.state]}{currentClearance.state !== "cleared" ? " — pack it, but don't send yet" : ""}
                </div>
                {(currentClearance.reasons.length > 0 || prepackedAlready > 0) && (
                  <div style={{ fontSize: 13, opacity: 0.9 }}>
                    {[...currentClearance.reasons, prepackedAlready ? `${prepackedAlready} item${prepackedAlready !== 1 ? "s" : ""} in this parcel already packed — only new items shown` : ""].filter(Boolean).join(" · ")}
                  </div>
                )}
              </div>
            </div>
          </Layout.Section>
        )}

        {/* ── SIGNATURE REQUIRED ── */}
        {hasSignature && (
          <Layout.Section>
            <div style={{ background: "#6b21a8", borderRadius: 10, padding: "18px 24px", display: "flex", alignItems: "center", gap: 14 }}>
              <span style={{ fontSize: 30 }}>✍️</span>
              <div>
                <div style={{ color: "#fff", fontWeight: 700, fontSize: 20 }}>Signature shipping selected</div>
                <div style={{ color: "#e9d5ff", fontSize: 14 }}>
                  {selectedOrders.filter(isSignatureShipping).map(o => `${o.name} — ${o.shippingTitle}`).join(" · ")}
                </div>
              </div>
            </div>
          </Layout.Section>
        )}

        {/* ── WARNINGS ── */}
        {hasAnyIssue && (
          <Layout.Section>
            <div style={{ background: "#fff0f0", border: "3px solid #d72c0d", borderRadius: 10, padding: "20px 24px" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 12 }}>
                <span style={{ fontSize: 28 }}>🚨</span>
                <Text variant="headingLg" as="h2">Shipping / Discount Issue — Check Before Packing</Text>
              </div>
              {noShippingPaid && (
                <div style={{ background: "#d72c0d", color: "#fff", borderRadius: 8, padding: "12px 16px", marginBottom: 8, fontWeight: 700, fontSize: 15 }}>
                  {tmShipBad
                    ? `❌ SHIPPING NOT CLEARED — Trade Me shipping is ${tmShipBad.replace(/_/g, " ")}`
                    : "❌ NO SHIPPING PAID — Total shipping is $0.00"}
                </div>
              )}
              {allDiscountCodes.length > 0 && (
                <div style={{ background: "#fff3cd", border: "1px solid #f0c040", borderRadius: 8, padding: "12px 16px" }}>
                  <div style={{ fontWeight: 700, fontSize: 14, color: "#856404", marginBottom: 6 }}>🏷️ Discount Codes Used:</div>
                  {allDiscountCodes.map((d, i) => (
                    <div key={i} style={{ fontSize: 14, color: "#856404", marginBottom: 2 }}>
                      <strong>{d.orderName}:</strong> <code style={{ background: "#fff", padding: "1px 6px", borderRadius: 4, border: "1px solid #f0c040", fontFamily: "monospace", fontWeight: 700 }}>{d.code}</code>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </Layout.Section>
        )}

        {/* ── ALL PACKED / FULFILLMENT BANNER ── */}
        {allPacked && (
          <Layout.Section>
            <div style={{ background: "#008060", borderRadius: 10, padding: "20px 24px" }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 16, marginBottom: 16 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
                  <span style={{ fontSize: 32 }}>✅</span>
                  <div>
                    <div style={{ color: "#fff", fontWeight: 700, fontSize: 20 }}>All items packed!</div>
                    <div style={{ color: "#a8f0d8", fontSize: 14 }}>{packItems.length} SKUs · {totalQty} items confirmed</div>
                  </div>
                </div>
                <InlineStack gap="200">
                  <Button variant="primary" size="large" loading={recording} onClick={moveToNextOrder}>
                    {clearanceOn ? "📦 Packed — Next Order →" : "Next Order →"}
                  </Button>
                </InlineStack>
              </div>
              {fulfillMsg && (
                <div style={{ background: fulfillMsg.ok ? "rgba(255,255,255,0.15)" : "#d72c0d", borderRadius: 8, padding: "10px 16px", color: "#fff", fontWeight: 700, marginBottom: 12 }}>
                  {fulfillMsg.text}
                </div>
              )}
              {mostValuable && (
                <div style={{ background: "rgba(255,255,255,0.12)", borderRadius: 8, padding: "12px 16px", display: "flex", alignItems: "center", gap: 14 }}>
                  <Thumb src={mostValuable.imageUrl} sku={mostValuable.sku} title={mostValuable.title} size={56} radius={6} fontSize={16} colour={getPrefixColour(mostValuable.sku)} />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ color: "#ffd700", fontWeight: 700, fontSize: 12, textTransform: "uppercase", marginBottom: 2 }}>⭐ Most Valuable — Pack On Top</div>
                    <div style={{ color: "#fff", fontWeight: 700, fontSize: 15 }}>{mostValuable.title}</div>
                    {mostValuable.sku && <div style={{ color: "#a8f0d8", fontSize: 13, fontFamily: "monospace" }}>{mostValuable.sku}</div>}
                  </div>
                  <div style={{ color: "#ffd700", fontWeight: 700, fontSize: 22, flexShrink: 0 }}>
                    {fmt(mostValuable.unitPrice * mostValuable.quantity, mostValuable.currencyCode)}
                  </div>
                </div>
              )}
            </div>
          </Layout.Section>
        )}

        {hasOverScan && (
          <Layout.Section>
            <div style={{ background: "#d72c0d", color: "#fff", borderRadius: 8, padding: "12px 16px", fontWeight: 700 }}>
              ⚠️ Over-scan detected — one or more items scanned more than ordered.
            </div>
          </Layout.Section>
        )}

        {/* ── NEXT ITEM HERO ── */}
        {nextItem && (
          <Layout.Section>
            <Card>
              <div style={{ display: "flex", gap: 24, alignItems: "center", padding: "8px 0" }}>
                <Thumb src={nextItem.imageUrl} sku={nextItem.sku} title={nextItem.title} size={120} radius={8} fontSize={28} colour={nextColour} />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 11, color: "#888", marginBottom: 4, textTransform: "uppercase", letterSpacing: "0.08em" }}>Next to pack</div>
                  {nextItem.sku ? (
                    <div style={{ display: "inline-block", background: nextColour.bg, color: nextColour.text, fontFamily: "monospace", fontWeight: 700, fontSize: 28, padding: "4px 14px", borderRadius: 6, marginBottom: 8 }}>
                      {nextItem.sku}
                    </div>
                  ) : (
                    <div style={{ marginBottom: 8 }}><Badge tone="warning">No SKU — manual item</Badge></div>
                  )}
                  <div style={{ fontSize: 15, color: "#333", marginBottom: 4 }}>
                    {nextItem.title}{nextItem.variantTitle && nextItem.variantTitle !== "Default Title" ? ` · ${nextItem.variantTitle}` : ""}
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8, flexWrap: "wrap" }}>
                    {/jap/i.test(nextItem.title) && <span style={{ background: "#dc2626", color: "#fff", fontSize: 11, fontWeight: 700, padding: "2px 8px", borderRadius: 4, textTransform: "uppercase" }}>🇯🇵 Japanese</span>}
                    {nextItem.unitPrice > 0 && <span style={{ background: "#f0f0f0", color: "#333", fontSize: 13, fontWeight: 700, padding: "2px 10px", borderRadius: 4 }}>{fmt(nextItem.unitPrice, nextItem.currencyCode)}</span>}
                    {scanMsg.text && (
                      <div style={{ padding: "6px 12px", borderRadius: 6, fontWeight: 700, fontSize: 14, background: scanMsg.tone === "success" ? "#d4f57a" : scanMsg.tone === "critical" ? "#ffb3b3" : "#fff176", color: scanMsg.tone === "success" ? "#2d4a00" : scanMsg.tone === "critical" ? "#5c0000" : "#4a3800" }}>
                        {scanMsg.text}
                      </div>
                    )}
                  </div>
                  <div style={{ fontSize: 13, color: "#888" }}>
                    {nextItem.scanned}/{nextItem.quantity} packed{nextItem.orderNames.length > 1 && ` · ${nextItem.orderNames.join(", ")}`}
                  </div>
                </div>
                <div style={{ flexShrink: 0, display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 8 }}>
                  <Button variant="primary" size="large" onClick={() => markPacked(nextItem)}>✓ Mark as packed</Button>
                  <span style={{ fontSize: 11, color: "#888" }}>or press <kbd style={{ background: "#f0f0f0", padding: "1px 6px", borderRadius: 3, fontFamily: "monospace" }}>J</kbd></span>
                </div>
              </div>
            </Card>
          </Layout.Section>
        )}

        {/* ── TWO COLUMN LAYOUT ── */}
        <Layout.Section>
          <div style={{ display: "grid", gridTemplateColumns: "minmax(0,1fr) minmax(0,1fr)", gap: 16, alignItems: "start" }}>

            {/* LEFT COLUMN */}
            <div style={{ display: "flex", flexDirection: "column", gap: 16, minWidth: 0 }}>
              <Card>
                <BlockStack gap="300">
                  <Text variant="headingMd" as="h2">Order Details</Text>
                  {selectedOrders.length > 0 ? (
                    <BlockStack gap="200">
                      <InlineStack gap="200" wrap blockAlign="center">
                        <Badge tone="info">{selectedOrders[0].customer}</Badge>
                        <Badge>{totalQty} item{totalQty !== 1 ? "s" : ""}</Badge>
                        {selectedOrders.length > 1 && <Badge tone="attention">{selectedOrders.length} orders merged</Badge>}
                        {customerTotalOrders !== null && (
                          <span style={{ fontSize: 12, color: customerTotalOrders >= 5 ? "#008060" : "#888", fontWeight: customerTotalOrders >= 5 ? 700 : 400 }}>
                            {customerTotalOrders >= 5 ? "⭐ " : ""}{customerTotalOrders} order{customerTotalOrders !== 1 ? "s" : ""} total
                          </span>
                        )}
                      </InlineStack>

                      {/* Channel + timestamps */}
                      <InlineStack gap="200" wrap>
                        {selectedOrders.map(o => {
                          const cb = channelBadge(o.channel);
                          const ageDays = Math.floor((Date.now() - new Date(o.createdAt).getTime()) / 86400000);
                          return (
                            <InlineStack key={o.id} gap="100" blockAlign="center">
                              <span style={{ background: cb.bg, color: cb.text, fontSize: 10, fontWeight: 700, padding: "2px 7px", borderRadius: 4 }}>{cb.label}</span>
                              <span style={{ fontSize: 11, color: ageDays >= 2 ? "#d72c0d" : "#888" }}>{o.name} {timeAgo(o.createdAt)}</span>
                            </InlineStack>
                          );
                        })}
                      </InlineStack>

                      {selectedOrders[0] && (
                        <InlineStack gap="300" blockAlign="center" wrap>
                          {customerEmail && (
                            <a href={`https://mail.google.com/mail/?view=cm&to=${encodeURIComponent(customerEmail)}&su=${encodeURIComponent("Your order from Hollowlog Cards")}`} target="_blank" rel="noopener noreferrer"
                              style={{ fontSize: 13, color: "#2563eb", textDecoration: "none", display: "inline-flex", alignItems: "center", gap: 5 }}>
                              ✉️ {customerEmail}
                            </a>
                          )}
                          <Button size="slim" onClick={openNoteForm}>{activeCustomerNote ? "✏️ Edit note" : "+ Add note"}</Button>
                        </InlineStack>
                      )}

                      {noteFormOpen && (
                        <div style={{ background: "#fff7ed", border: "1px solid #ffb066", borderRadius: 6, padding: 10 }}>
                          <BlockStack gap="200">
                            <TextField label="" labelHidden multiline={2} autoComplete="off" value={noteFormText} onChange={setNoteFormText} placeholder="Note for this customer…" />
                            <InlineStack gap="200">
                              <Button variant="primary" size="slim" onClick={saveCustomerNote} loading={savingNote}>Save note</Button>
                              <Button size="slim" onClick={() => setNoteFormOpen(false)}>Cancel</Button>
                            </InlineStack>
                          </BlockStack>
                        </div>
                      )}

                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "10px 14px", borderRadius: 8, background: "#f0f4ff", border: "2px solid #2563eb" }}>
                        <div style={{ fontWeight: 700, fontSize: 14, color: "#2563eb" }}>💰 Order value</div>
                        {isMixedPackage ? (
                          <div style={{ textAlign: "right" }}>
                            {sourceAmounts.map(a => (
                              <div key={a.label} style={{ fontSize: 14, color: "#2563eb" }}>
                                {a.label}: <strong style={{ fontSize: 17 }}>{fmt(a.value, currencyCode)}</strong>
                              </div>
                            ))}
                            <div style={{ fontSize: 11, color: "#666" }}>Not added together — the Trade Me total may include Buy Now items</div>
                          </div>
                        ) : (
                          <div style={{ fontWeight: 700, fontSize: 20, color: "#2563eb" }}>
                            {fmt(totalOrderValue, currencyCode)}
                          </div>
                        )}
                      </div>

                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "10px 14px", borderRadius: 8, background: !shippingOk ? "#fff0f0" : "#f0fff4", border: `2px solid ${!shippingOk ? "#d72c0d" : "#008060"}` }}>
                        <div>
                          <div style={{ fontWeight: 700, fontSize: 14, color: !shippingOk ? "#d72c0d" : "#008060" }}>
                            {tmShipBad ? `❌ Shipping not cleared (Trade Me: ${tmShipBad.replace(/_/g, " ")})`
                              : tmShipManual && totalShipping === 0 ? "✓ Shipping approved manually"
                              : totalShipping === 0 ? "❌ No shipping paid" : "✓ Shipping paid"}
                          </div>
                          <div style={{ fontSize: 12, color: "#666", marginTop: 2 }}>
                            {isMixedPackage
                              ? sourceAmounts.map(a => `${a.label} ${fmt(a.shipping, currencyCode)}`).join(" · ")
                              : selectedOrders.map(o => o.shippingTitle).filter((v, i, a) => a.indexOf(v) === i).join(", ")}
                          </div>
                        </div>
                        <div style={{ fontWeight: 700, fontSize: 20, color: !shippingOk ? "#d72c0d" : "#008060" }}>
                          {fmt(totalShipping, currencyCode)}
                        </div>
                      </div>

                      {orderNotes.length > 0 && (
                        <div style={{ background: "#fff3b0", border: "1px solid #e6c200", borderRadius: 6, padding: "10px 12px", fontSize: 13 }}>
                          <div style={{ fontWeight: 700, color: "#665200", marginBottom: 4 }}>📝 Order note{orderNotes.length > 1 ? "s" : ""}</div>
                          {orderNotes.map(n => (
                            <div key={n.orderName} style={{ color: "#4a3c00", lineHeight: 1.5 }}>
                              {orderNotes.length > 1 && <strong>{n.orderName}: </strong>}
                              {n.note}
                            </div>
                          ))}
                        </div>
                      )}

                      {tradeMeAddress && (
                        <div style={{ background: "#f8f8f8", borderRadius: 6, padding: "10px 12px", fontSize: 13 }}>
                          <div style={{ fontWeight: 700, color: "#333", marginBottom: 4 }}>📦 Ship to (Trade Me):</div>
                          <div style={{ color: "#555", lineHeight: 1.6, whiteSpace: "pre-line" }}>{tradeMeAddress}</div>
                        </div>
                      )}

                      {shippingAddress && (
                        <div style={{ background: "#f8f8f8", borderRadius: 6, padding: "10px 12px", fontSize: 13 }}>
                          <div style={{ fontWeight: 700, color: "#333", marginBottom: 4 }}>
                            📦 Ship to:{" "}
                            <span style={{ color: shippingAddress.name.toLowerCase() !== selectedOrders[0].customer.toLowerCase() ? "#d72c0d" : "#333" }}>
                              {shippingAddress.name}
                              {shippingAddress.name.toLowerCase() !== selectedOrders[0].customer.toLowerCase() && (
                                <span style={{ fontSize: 11, marginLeft: 6, background: "#ffeeba", color: "#856404", padding: "1px 6px", borderRadius: 3, fontWeight: 700 }}>⚠️ different name</span>
                              )}
                            </span>
                          </div>
                          <div style={{ color: "#555", lineHeight: 1.6 }}>
                            {shippingAddress.address1}{shippingAddress.address2 ? `, ${shippingAddress.address2}` : ""}<br />
                            {shippingAddress.city}{shippingAddress.province ? `, ${shippingAddress.province}` : ""} {shippingAddress.zip}<br />
                            {shippingAddress.country}
                          </div>
                        </div>
                      )}

                    </BlockStack>
                  ) : (
                    <Text as="p" tone="subdued">Select an order above to see details.</Text>
                  )}
                </BlockStack>
              </Card>

              {packItems.length > 0 && (
                <Card>
                  <BlockStack gap="300">
                    <InlineStack align="space-between" blockAlign="baseline" wrap>
                      <Text variant="headingMd" as="h2">Scan / Enter SKU</Text>
                      <Text variant="bodySm" tone="subdued" as="span">J = mark packed · K = undo · Space = next order</Text>
                    </InlineStack>
                    <TextField label="" labelHidden value={scanValue} onChange={handleScanChange}
                      onKeyDown={e => e.key === "Enter" && confirmScan()}
                      placeholder="Scan barcode or type SKU…"
                      autoComplete="off" autoCorrect="off" spellCheck={false}
                      ref={scanRef} size="large" />
                    {scanMsg.text && (
                      <Box background={scanMsg.tone === "success" ? "bg-fill-success" : scanMsg.tone === "critical" ? "bg-fill-critical" : "bg-fill-warning"} padding="200" borderRadius="200">
                        <Text variant="bodyMd" as="p" fontWeight="semibold">{scanMsg.text}</Text>
                      </Box>
                    )}
                  </BlockStack>
                </Card>
              )}
            </div>

            {/* RIGHT COLUMN */}
            {packItems.length > 0 && (
              <div style={{ display: "flex", flexDirection: "column", gap: 16, minWidth: 0 }}>
                <Card>
                  <BlockStack gap="400">
                    <InlineStack align="space-between" blockAlign="center">
                      <Text variant="headingMd" as="h2">Pick List</Text>
                      <ButtonGroup>
                        <Button variant={filter === "all" ? "primary" : "secondary"} onClick={() => setFilter("all")} size="slim">All</Button>
                        <Button variant={filter === "remaining" ? "primary" : "secondary"} onClick={() => setFilter("remaining")} size="slim">Remaining</Button>
                        <Button variant={filter === "done" ? "primary" : "secondary"} onClick={() => setFilter("done")} size="slim">Done</Button>
                      </ButtonGroup>
                    </InlineStack>
                    <Divider />
                    <BlockStack gap="200">
                      {filteredItems.length === 0 ? (
                        <Box padding="400"><Text as="p" tone="subdued" alignment="center">{filter === "remaining" ? "🎉 All items packed!" : "No items in this view."}</Text></Box>
                      ) : (
                        filteredItems.map(item => {
                          const done = item.scanned >= item.quantity;
                          const over = item.scanned > item.quantity;
                          const partial = item.scanned > 0 && item.scanned < item.quantity;
                          const c = getPrefixColour(item.sku);
                          const isNext = item === nextItem;
                          const isMostVal = item === mostValuable && !allPacked;

                          return (
                            <div key={item.id}
                              style={{ display: "flex", alignItems: "center", gap: "10px", padding: "10px 12px", borderRadius: "8px", border: `1px solid ${over ? "#d72c0d" : isNext ? c.bg : isMostVal ? "#f0c040" : done ? "#e3e3e3" : partial ? "#e1a900" : "#e3e3e3"}`, borderLeft: `5px solid ${c.bg}`, background: over ? "#fff4f4" : isNext ? `${c.bg}22` : isMostVal ? "#fffbeb" : done ? "#f8f8f8" : "#ffffff", opacity: done ? 0.55 : 1, transition: "all 0.15s" }}>

                              {/* Image — clickable to product */}
                              {item.productUrl ? (
                                <a href={item.productUrl} target="_blank" rel="noopener noreferrer" onClick={e => e.stopPropagation()} style={{ flexShrink: 0 }}>
                                  <Thumb src={item.imageUrl} sku={item.sku} title={item.title} size={40} radius={5} fontSize={10} colour={c} dim={done} />
                                </a>
                              ) : (
                                <div style={{ flexShrink: 0 }}>
                                  <Thumb src={item.imageUrl} sku={item.sku} title={item.title} size={40} radius={5} fontSize={10} colour={c} dim={done} />
                                </div>
                              )}

                              <div style={{ minWidth: 0, flex: 1, cursor: item.sku ? "pointer" : "default" }}
                                onClick={() => { if (item.sku) { setScanValue(item.sku); scanRef.current?.focus(); } }}>
                                <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 2, flexWrap: "wrap" }}>
                                  {item.sku ? (
                                    <div style={{ background: c.bg, color: c.text, fontFamily: "monospace", fontWeight: 700, fontSize: "13px", padding: "2px 7px", borderRadius: "4px", flexShrink: 0, textDecoration: done ? "line-through" : "none" }}>{item.sku}</div>
                                  ) : (
                                    <Badge tone="warning" size="small">No SKU</Badge>
                                  )}
                                  {isMostVal && <span style={{ fontSize: 10, fontWeight: 700, color: "#856404" }}>⭐</span>}
                                  {item.orderNames.length > 1 && <span style={{ fontSize: 10, color: "#888" }}>{item.orderNames.join(", ")}</span>}
                                  {item.productUrl && (
                                    <a href={item.productUrl} target="_blank" rel="noopener noreferrer" onClick={e => e.stopPropagation()} style={{ fontSize: 10, color: "#2563eb", textDecoration: "none" }}>↗</a>
                                  )}
                                </div>
                                <div style={{ fontSize: 12, color: done ? "#999" : "#444", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                                  {item.title}{item.variantTitle && item.variantTitle !== "Default Title" ? ` · ${item.variantTitle}` : ""}
                                </div>
                              </div>

                              {item.unitPrice > 0 && (
                                <div style={{ fontSize: 12, fontWeight: 700, color: done ? "#aaa" : "#333", flexShrink: 0, textAlign: "right", minWidth: 44 }}>
                                  ${item.unitPrice.toFixed(2)}
                                </div>
                              )}
                              <div style={{ fontFamily: "monospace", fontWeight: 700, fontSize: "15px", color: over ? "#d72c0d" : done ? "#008060" : partial ? "#e1a900" : "#6d7175", minWidth: "46px", textAlign: "right", flexShrink: 0 }}>
                                {item.scanned}/{item.quantity}
                              </div>
                              {!done ? (
                                <div onClick={e => e.stopPropagation()}>
                                  <Button size="slim" variant="primary" onClick={() => markPacked(item)}>✓</Button>
                                </div>
                              ) : (
                                <div style={{ fontSize: "18px", width: "22px", textAlign: "center", flexShrink: 0 }}>{over ? "⚠️" : "✅"}</div>
                              )}
                            </div>
                          );
                        })
                      )}
                    </BlockStack>
                    <Divider />
                    <InlineStack gap="200">
                      <Button onClick={undoLast} disabled={history.length === 0} tone="critical" variant="plain">↩ Undo <kbd style={{ marginLeft: 4, background: "#f0f0f0", padding: "1px 5px", borderRadius: 3, fontSize: 11, color: "#666" }}>K</kbd></Button>
                      <Button onClick={resetScans} tone="critical" variant="plain">Reset</Button>
                      <Button onClick={moveToNextOrder} variant="plain">Next Order <kbd style={{ marginLeft: 4, background: "#f0f0f0", padding: "1px 5px", borderRadius: 3, fontSize: 11, color: "#666" }}>Space</kbd></Button>
                    </InlineStack>
                  </BlockStack>
                </Card>
              </div>
            )}
          </div>
        </Layout.Section>

        {!loadingOrders && !packItems.length && selectedOrderIds.length === 0 && (
          <Layout.Section>
            <Card>
              <EmptyState heading="Loading orders..." image="https://cdn.shopify.com/s/files/1/0262/4071/2726/files/emptystate-files.png">
                <p>Orders are grouped by customer and the most recent loads automatically.</p>
              </EmptyState>
            </Card>
          </Layout.Section>
        )}
        </>)}
      </Layout>
    </Page>
  );
}
