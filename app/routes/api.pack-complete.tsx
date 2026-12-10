import type { ActionFunctionArgs, LoaderFunctionArgs } from "@react-router/node";
import { authenticate } from "../shopify.server";
import crypto from "node:crypto";
import db from "../db.server";
import { channelFields, fetchLiveOrders, reportPendingShopifyOrders, type LiveOrder } from "../lib/shopifyOrderEvents.server";
import { writeUnpackedEvents } from "../lib/unpack.server";
import { combineClearance, shopifyOrderClearance, tradeMeJobClearance, type Clearance } from "../lib/clearance";
import { isPickableSku } from "../lib/tradeMeItems";
import { bagCode } from "../lib/bagMatch";
import { loadSentIndex } from "../lib/dispatch.server";
import { packageSentState } from "../lib/dispatch";

async function purchaseIdsInPackages(shop: string): Promise<Set<string>> {
  const pkgs = await db.packedPackage.findMany({ where: { shop }, select: { purchaseIds: true } });
  return new Set(pkgs.flatMap((p) => JSON.parse(p.purchaseIds) as string[]));
}
import {
  checkShopifyOrders, checkTradeMePurchases,
  type Conflict, type SubmittedOrder, type SubmittedPurchase,
} from "../lib/packValidation";

// Records a fully scanned package as packed. Nothing is fulfilled in
// Shopify. Shopify orders go into PackedOrder (hidden from Pack Check from
// then on); Trade Me purchases go into TradeMePackedItem. The local Trade Me
// app reads both back via GET /api/trademe-sync on its next sync. A copy of
// the package is kept in PackedPackage for Pack Check's "Packed" view.
//
// GET    -> { packages: [...] }  packed in the last PACKED_VIEW_DAYS days and
//           not yet sent (see loader)
// POST   { label, snapshot,
//          shopifyOrders: [{ id, name, lineItems: [{ id, quantity }] }],
//          tradeMePurchases: [{ purchaseId, groupKey, quantity }] }
//        -> 200 { packageId } | 409 { conflicts } if anything changed since
//           the page loaded (nothing is recorded) | 400 malformed
//          [addToBagId]  — file it in an existing bag (see lib/bagMatch.ts)
// DELETE { packageId }  — undo: the package goes back to "To pack"

// Packed, Ready to ship and Sent history cover packages from this many days.
const PACKED_VIEW_DAYS = 30;
// Packed and Ready to ship only ever show bags whose most recent packing
// (first pack or an addition) is within this many days. Sent history keeps
// the longer window above.
const UNSENT_MAX_DAYS = 14;

interface ShipTo { source: "Trade Me" | "Shopify"; name: string | null; username: string | null; lines: string[] }
const MAX_SNAPSHOT_ITEMS = 200;

const str = (v: unknown, max = 500) => (typeof v === "string" ? v.slice(0, max) : "");
const httpsOrNull = (v: unknown) => (typeof v === "string" && /^https:\/\//i.test(v) && v.length <= 2048 ? v : null);

// Keep only the fields the Packed view shows, so the stored copy stays small
// and contains nothing unexpected.
function cleanSnapshot(raw: any) {
  const orders = Array.isArray(raw?.orders) ? raw.orders : [];
  const items = Array.isArray(raw?.items) ? raw.items : [];
  return {
    customer: str(raw?.customer, 200),
    email: str(raw?.email, 320) || null,
    orders: orders.slice(0, 100).map((o: any) => ({ id: str(o?.id), name: str(o?.name, 100), channel: str(o?.channel, 100) })),
    items: items.slice(0, MAX_SNAPSHOT_ITEMS).map((i: any) => ({
      sku: str(i?.sku, 100),
      title: str(i?.title, 300),
      quantity: Number.isFinite(i?.quantity) ? Math.max(0, Math.floor(i.quantity)) : 0,
      imageUrl: httpsOrNull(i?.imageUrl),
    })),
    // Buyer identity, for spotting later additions to this bag.
    identity: {
      groupKeys: strList(raw?.identity?.groupKeys, 100),
      usernames: strList(raw?.identity?.usernames, 100),
      emails: strList(raw?.identity?.emails, 320),
      addresses: (Array.isArray(raw?.identity?.addresses) ? raw.identity.addresses : []).slice(0, 20).map((a: any) => ({
        text: str(a?.text, 500) || null,
        structured: a?.structured ? { address1: str(a.structured.address1, 200), zip: str(a.structured.zip, 20) } : null,
      })),
    },
  };
}
const strList = (v: unknown, max: number) =>
  (Array.isArray(v) ? v : []).filter((x) => typeof x === "string" && x.trim()).slice(0, 50).map((x: string) => x.slice(0, max));

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const shop = session.shop;

  const packages = await db.packedPackage.findMany({
    where: { shop, packedAt: { gt: new Date(Date.now() - PACKED_VIEW_DAYS * 86400000) } },
    orderBy: { packedAt: "desc" },
  });

  // Ask Shopify which of these orders have since been fulfilled (= sent).
  const allIds = [...new Set(packages.flatMap((p) => JSON.parse(p.shopifyOrderIds) as string[]))];
  const fulfilled = new Set<string>();
  const shopifyClearance = new Map<string, Clearance>();
  const shopifyIdentity = new Map<string, { email: string | null; address: { address1: string; zip: string } | null; shipTo: ShipTo | null }>();
  for (let i = 0; i < allIds.length; i += 100) {
    const res = await admin.graphql(
      `#graphql
      query PackedOrderStatus($ids: [ID!]!) {
        nodes(ids: $ids) {
          ... on Order {
            id
            displayFulfillmentStatus
            displayFinancialStatus
            cancelledAt
            email
            shippingAddress { name address1 address2 city province zip country }
          }
        }
      }`,
      { variables: { ids: allIds.slice(i, i + 100) } },
    );
    const data: any = await res.json();
    for (const n of data?.data?.nodes ?? []) {
      if (n?.id && n.displayFulfillmentStatus === "FULFILLED") fulfilled.add(n.id);
      if (n?.id) shopifyClearance.set(n.id, shopifyOrderClearance(n.displayFinancialStatus, !!n.cancelledAt));
      if (n?.id) {
        const a = n.shippingAddress;
        shopifyIdentity.set(n.id, {
          email: n.email ?? null,
          address: a?.address1 ? { address1: a.address1, zip: a.zip ?? "" } : null,
          shipTo: a ? {
            source: "Shopify", name: a.name ?? null, username: null,
            lines: [a.address1, a.address2, [a.city, a.province].filter(Boolean).join(", "), [a.zip, a.country].filter(Boolean).join(" ")]
              .map((x: string | null) => (x ?? "").trim()).filter(Boolean),
          } : null,
        });
      }
    }
  }

  // Trade Me items packed without a package record (the first Trade Me
  // version's "Mark Trade Me job as packed" button), grouped by parcel, so
  // they can be seen and undone too.
  const since = new Date(Date.now() - PACKED_VIEW_DAYS * 86400000);
  const inPackages = await purchaseIdsInPackages(shop);
  const loose = (await db.tradeMePackedItem.findMany({ where: { shop, packedAt: { gt: since } }, orderBy: { packedAt: "desc" } }))
    .filter((r) => !inPackages.has(r.purchaseId));
  const byParcel = new Map<string, typeof loose>();
  for (const r of loose) byParcel.set(r.groupKey, [...(byParcel.get(r.groupKey) ?? []), r]);
  const jobs = await db.tradeMeJob.findMany({ where: { shop, groupKey: { in: [...byParcel.keys()] } } });
  const legacy = [...byParcel.entries()].map(([groupKey, rows]) => {
    const job = jobs.find((j) => j.groupKey === groupKey);
    return {
      groupKey,
      packedAt: rows[0].packedAt.toISOString(),
      purchaseIds: rows.map((r) => r.purchaseId),
      buyer: job ? job.buyerName || job.buyerUsername : null,
    };
  });

  // Send status (prepacking v1) and remaining work for the Trade Me side,
  // from the latest snapshot. A purchase missing from it is "unknown", never
  // cleared.
  const allPurchaseIds = [...new Set([
    ...packages.flatMap((p) => JSON.parse(p.purchaseIds) as string[]),
    ...legacy.flatMap((l) => l.purchaseIds),
  ])];
  const snapItems = await db.tradeMeJobItem.findMany({
    where: { purchaseId: { in: allPurchaseIds }, job: { shop } },
    include: { job: { include: { items: true } } },
  });
  const jobByPurchase = new Map(snapItems.map((i) => [i.purchaseId, i.job]));
  const packedNow = new Set((await db.tradeMePackedItem.findMany({ where: { shop }, select: { purchaseId: true } })).map((r) => r.purchaseId));
  const tradeMeStatus = (purchaseIds: string[]) => {
    const jobs = new Map<string, (typeof snapItems)[number]["job"]>();
    const sources: Clearance[] = [];
    for (const id of purchaseIds) {
      const job = jobByPurchase.get(id);
      if (!job) sources.push({ state: "unknown", reasons: ["not in the latest Trade Me sync — check the local app"] });
      else jobs.set(job.groupKey, job);
    }
    for (const job of jobs.values()) {
      sources.push(tradeMeJobClearance({
        dispatchClearance: job.dispatchClearance, paymentStatus: job.paymentStatus, shippingStatus: job.shippingStatus,
        dispatchBlockers: job.dispatchBlockers ? JSON.parse(job.dispatchBlockers) : null,
      }));
    }
    const remainingToPack = [...jobs.values()].reduce(
      (n, job) => n + job.items.filter((i) => !packedNow.has(i.purchaseId) && isPickableSku(i.sku)).length, 0);
    return { sources, remainingToPack };
  };

  // ── Bags: packages filed together (bagId), with everything needed to
  // spot additions for the same buyer. ──────────────────────────────────
  const packedRows = await db.tradeMePackedItem.findMany({ where: { shop, purchaseId: { in: allPurchaseIds } }, select: { purchaseId: true, groupKey: true } });
  const groupKeyOf = new Map(packedRows.map((r) => [r.purchaseId, r.groupKey]));
  const identityOf = (purchaseIds: string[], orderIds: string[], snap: any) => {
    const groupKeys = new Set<string>(snap?.identity?.groupKeys ?? []);
    const usernames = new Set<string>(snap?.identity?.usernames ?? []);
    const emails = new Set<string>([...(snap?.identity?.emails ?? []), ...(snap?.email ? [snap.email] : [])]);
    const addresses: { text?: string | null; structured?: { address1: string; zip: string } | null }[] = [...(snap?.identity?.addresses ?? [])];
    for (const id of purchaseIds) {
      const gk = groupKeyOf.get(id); if (gk) groupKeys.add(gk);
      const job = jobByPurchase.get(id);
      if (job) {
        groupKeys.add(job.groupKey);
        if (job.buyerUsername) usernames.add(job.buyerUsername);
        if (job.buyerEmail) emails.add(job.buyerEmail);
        if (job.deliveryAddress && !addresses.some((a) => a.text === job.deliveryAddress)) addresses.push({ text: job.deliveryAddress });
      }
    }
    for (const id of orderIds) {
      const si = shopifyIdentity.get(id);
      if (si?.email) emails.add(si.email);
      if (si?.address && !addresses.some((a) => a.structured?.address1 === si.address!.address1)) addresses.push({ structured: si.address });
    }
    return { groupKeys: [...groupKeys], usernames: [...usernames], emails: [...emails], addresses };
  };

  // Trade Me-channel Shopify orders (from the package copies) and the buyer
  // directory, for usernames on Omnivore orders.
  const tradeMeOrderIds = new Set(packages.flatMap((p) =>
    ((JSON.parse(p.snapshot).orders ?? []) as any[]).filter((o) => o.channel === "Trade Me").map((o) => o.id)));
  const buyerEmails = [...new Set([...shopifyIdentity.values()].map((v) => (v.email ?? "").trim().toLowerCase()).filter(Boolean))];
  const buyersByEmail = new Map((await db.tradeMeBuyer.findMany({ where: { shop, email: { in: buyerEmails } } })).map((b) => [b.email, b]));

  // Where to send it: every distinct delivery address in the package, with
  // the buyer's name and Trade Me username (for the Ready to ship list).
  const shipToOf = (purchaseIds: string[], orderIds: string[]): ShipTo[] => {
    const out: ShipTo[] = [];
    const seen = new Set<string>();
    const add = (t: ShipTo | null) => {
      if (!t) return;
      const key = t.lines.join("|").toLowerCase();
      const existing = out.find((o) => o.lines.join("|").toLowerCase() === key);
      if (existing) { existing.username ??= t.username; existing.name ??= t.name; return; }
      if (!seen.has(key)) { seen.add(key); out.push({ ...t }); }
    };
    const jobsSeen = new Set<string>();
    for (const id of purchaseIds) {
      const job = jobByPurchase.get(id);
      if (!job || jobsSeen.has(job.groupKey)) continue;
      jobsSeen.add(job.groupKey);
      add({
        source: "Trade Me", name: job.buyerName ?? null, username: job.buyerUsername ?? null,
        lines: (job.deliveryAddress ?? "").split(/\r?\n|,\s*/).map((x) => x.trim()).filter(Boolean),
      });
    }
    for (const id of orderIds) {
      const t = shopifyIdentity.get(id)?.shipTo ?? null;
      // Trade Me-channel (Omnivore) orders: fill in the Trade Me username
      // from the buyer directory, by exact email.
      if (t && !t.username && tradeMeOrderIds.has(id)) {
        const email = (shopifyIdentity.get(id)?.email ?? "").trim().toLowerCase();
        const buyer = email ? buyersByEmail.get(email) : undefined;
        if (buyer) t.username = buyer.username;
      }
      add(t);
    }
    return out;
  };

  // Same-buyer Trade Me items waiting to pack in a *different* parcel.
  const openJobs = await db.tradeMeJob.findMany({ where: { shop }, include: { items: true } });
  const possibleAdditions = (ident: { groupKeys: string[]; usernames: string[]; emails: string[] }) => {
    const lc = (xs: string[]) => new Set(xs.map((x) => x.trim().toLowerCase()));
    const u = lc(ident.usernames), e = lc(ident.emails), g = new Set(ident.groupKeys);
    return openJobs
      .filter((j) => !g.has(j.groupKey) && ((j.buyerUsername && u.has(j.buyerUsername.toLowerCase())) || (j.buyerEmail && e.has(j.buyerEmail.toLowerCase()))))
      .reduce((n, j) => n + j.items.filter((i) => !packedNow.has(i.purchaseId) && isPickableSku(i.sku)).length, 0);
  };

  // ── Sent (local dispatch contract v1, or Shopify fulfilment) ──────────
  // A package is sent only when every constituent purchase/order is sent;
  // partly sent packages stay visible and flagged. Matching is by exact IDs
  // against package membership, so a parcel gone from the active sync still
  // matches.
  const sentIdx = await loadSentIndex(shop);
  const dispatchInfo = (purchaseIds: string[], orderIds: string[]) => {
    const infos = [...purchaseIds.map((id) => sentIdx.purchases.get(id)), ...orderIds.map((id) => sentIdx.orders.get(id))].filter((x): x is NonNullable<typeof x> => !!x);
    if (!infos.length) return null;
    const dates = infos.map((i) => i.dispatchedAt).filter((d): d is string => !!d).sort();
    return {
      provenance: "local dispatch",
      dispatchedAt: dates.length ? dates[dates.length - 1] : null,
      tracking: [...new Set(infos.flatMap((i) => i.tracking))],
      sources: [...new Set(infos.map((i) => i.source))],
    };
  };

  const legacyOut = legacy.map((l) => {
    const tm = tradeMeStatus(l.purchaseIds);
    const identity = identityOf(l.purchaseIds, [], null);
    identity.groupKeys = [...new Set([...identity.groupKeys, l.groupKey])];
    return {
      ...l, clearance: combineClearance(tm.sources), remainingToPack: tm.remainingToPack, identity,
      possibleAdditions: possibleAdditions(identity), shipTo: shipToOf(l.purchaseIds, []),
      sentState: packageSentState(l.purchaseIds, [], sentIdx, new Set()), dispatch: dispatchInfo(l.purchaseIds, []),
    };
  });
  const pkgOut = packages.map((p) => {
    const orderIds = JSON.parse(p.shopifyOrderIds) as string[];
    const purchaseIds = JSON.parse(p.purchaseIds) as string[];
    const snapshot = JSON.parse(p.snapshot);
    const tm = tradeMeStatus(purchaseIds);
    const shopifySources = orderIds.map((id) => shopifyClearance.get(id) ?? { state: "unknown" as const, reasons: ["Shopify status unavailable"] });
    const identity = identityOf(purchaseIds, orderIds, snapshot);
    return {
      id: p.id,
      bagId: p.bagId ?? p.id,
      bagCode: bagCode(p.bagId ?? p.id),
      identity,
      shipTo: shipToOf(purchaseIds, orderIds),
      label: p.label,
      packedAt: p.packedAt.toISOString(),
      tradeMeItems: purchaseIds.length,
      ...snapshot,
      orders: (snapshot.orders ?? []).map((o: any) => ({ ...o, sent: fulfilled.has(o.id) || sentIdx.orders.has(o.id) })),
      sentState: packageSentState(purchaseIds, orderIds, sentIdx, fulfilled),
      dispatch: dispatchInfo(purchaseIds, orderIds),
      clearance: combineClearance([...shopifySources, ...tm.sources]),
      remainingToPack: tm.remainingToPack,
      possibleAdditions: possibleAdditions(identity),
    };
  });

  // Dispatch receipts that match no packed package or packed item (kept,
  // and re-matched on every load).
  const everyPkg = await db.packedPackage.findMany({ where: { shop }, select: { purchaseIds: true, shopifyOrderIds: true } });
  const knownPurchases = new Set([
    ...everyPkg.flatMap((p) => JSON.parse(p.purchaseIds) as string[]),
    ...(await db.tradeMePackedItem.findMany({ where: { shop }, select: { purchaseId: true } })).map((r) => r.purchaseId),
  ]);
  const knownOrders = new Set(everyPkg.flatMap((p) => JSON.parse(p.shopifyOrderIds) as string[]));
  const unmatchedDispatches = sentIdx.states
    .filter((st) => st.status === "dispatched" && !st.purchaseIds.some((id) => knownPurchases.has(id)) && !st.shopifyOrderIds.some((id) => knownOrders.has(id)))
    .map((st) => ({ groupKey: st.groupKey, purchaseIds: st.purchaseIds, shopifyOrderIds: st.shopifyOrderIds, dispatchedAt: st.dispatchedAt, tracking: st.tracking.map((t) => t.reference) }));

  // Unsent bags older than UNSENT_MAX_DAYS (by most recent packing) aren't
  // returned at all: not shown, not counted, not suggested for additions.
  const unsentCutoff = new Date(Date.now() - UNSENT_MAX_DAYS * 86400000).toISOString();
  const bagLastPacked = new Map<string, string>();
  for (const p of pkgOut) {
    const prev = bagLastPacked.get(p.bagId);
    if (!prev || p.packedAt > prev) bagLastPacked.set(p.bagId, p.packedAt);
  }

  return Response.json({
    days: UNSENT_MAX_DAYS,
    legacy: legacyOut.filter((l) => l.sentState.state !== "sent" && l.packedAt > unsentCutoff),
    packages: pkgOut.filter((p) => p.sentState.state !== "sent" && (bagLastPacked.get(p.bagId) ?? "") > unsentCutoff),
    sentLegacy: legacyOut.filter((l) => l.sentState.state === "sent"),
    sentPackages: pkgOut.filter((p) => p.sentState.state === "sent"),
    unmatchedDispatches,
  });
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const shop = session.shop;

  try {
    const body: any = await request.json();

    if (request.method === "DELETE") {
      // Legacy: Trade Me items packed without a package record (the first
      // Trade Me version's "Mark Trade Me job as packed"), undone by parcel.
      if (typeof body?.legacyGroupKey === "string") {
        const groupKey = body.legacyGroupKey;
        const inPackages = await purchaseIdsInPackages(shop);
        const rows = (await db.tradeMePackedItem.findMany({ where: { shop, groupKey } })).filter((r) => !inPackages.has(r.purchaseId));
        if (!rows.length) return Response.json({ error: "Nothing packed to undo for that parcel" }, { status: 404 });
        const purchaseIds = rows.map((r) => r.purchaseId);
        const unpacked = await db.$transaction(async (tx) => {
          const n = await writeUnpackedEvents(tx, shop, { purchaseIds, orderIds: [], packageId: null });
          await tx.tradeMePackedItem.deleteMany({ where: { shop, purchaseId: { in: purchaseIds } } });
          return n;
        });
        console.log(`[pack-complete] undo legacy shop=${shop} groupKey=${groupKey} purchases=${purchaseIds.join(",")} unpackedEvents=${unpacked}`);
        return Response.json({ success: true, unpackedEvents: unpacked });
      }

      const pkg = typeof body?.packageId === "string"
        ? await db.packedPackage.findFirst({ where: { id: body.packageId, shop } })
        : null;
      if (!pkg) return Response.json({ error: "Packed package not found" }, { status: 404 });
      const orderIds = JSON.parse(pkg.shopifyOrderIds) as string[];
      const purchaseIds = JSON.parse(pkg.purchaseIds) as string[];
      // Tell the local app about the undo for every purchase and order in the
      // package that it was told was packed, however that event was tagged.
      const unpacked = await db.$transaction(async (tx) => {
        const n = await writeUnpackedEvents(tx, shop, { purchaseIds, orderIds, packageId: pkg.id });
        await tx.packedOrder.deleteMany({ where: { shop, orderId: { in: orderIds } } });
        await tx.tradeMePackedItem.deleteMany({ where: { shop, purchaseId: { in: purchaseIds } } });
        await tx.packedPackage.delete({ where: { id: pkg.id } });
        return n;
      });
      console.log(`[pack-complete] undo shop=${shop} package=${pkg.label} unpackedEvents=${unpacked}`);
      return Response.json({ success: true, unpackedEvents: unpacked });
    }

    if (request.method !== "POST") {
      return Response.json({ error: "POST or DELETE only" }, { status: 405 });
    }

    const isStr = (v: any) => typeof v === "string" && v.trim().length > 0;
    const isQty = (v: any) => Number.isInteger(v) && v > 0;
    const shopifyOrders: SubmittedOrder[] = Array.isArray(body?.shopifyOrders)
      ? body.shopifyOrders.filter((o: any) => isStr(o?.id) && typeof o?.name === "string" && Array.isArray(o?.lineItems)
          && o.lineItems.every((li: any) => isStr(li?.id) && isQty(li?.quantity)))
      : [];
    const tradeMePurchases: SubmittedPurchase[] = Array.isArray(body?.tradeMePurchases)
      ? body.tradeMePurchases.filter((p: any) => isStr(p?.purchaseId) && isStr(p?.groupKey) && isQty(p?.quantity))
      : [];
    const sentOrders = Array.isArray(body?.shopifyOrders) ? body.shopifyOrders.length : 0;
    const sentPurchases = Array.isArray(body?.tradeMePurchases) ? body.tradeMePurchases.length : 0;
    if (shopifyOrders.length !== sentOrders || tradeMePurchases.length !== sentPurchases) {
      return Response.json({ error: "Malformed package: every order needs id, name and line items with quantities; every Trade Me purchase needs purchaseId, groupKey and quantity" }, { status: 400 });
    }
    if (!shopifyOrders.length && !tradeMePurchases.length) {
      return Response.json({ error: "Nothing to record" }, { status: 400 });
    }

    // ── Revalidate against the latest data ──────────────────────────────
    const groupKeys = [...new Set(tradeMePurchases.map((p) => p.groupKey))];
    const purchaseIds = tradeMePurchases.map((p) => p.purchaseId);
    const [snapshotRows, packedItems, packedOrders] = await Promise.all([
      db.tradeMeJobItem.findMany({
        where: { job: { shop }, OR: [{ job: { groupKey: { in: groupKeys } } }, { purchaseId: { in: purchaseIds } }] },
        include: { job: { select: { groupKey: true } } },
      }),
      db.tradeMePackedItem.findMany({ where: { shop }, select: { purchaseId: true } }),
      db.packedOrder.findMany({ where: { shop, orderId: { in: shopifyOrders.map((o) => o.id) } }, select: { orderId: true } }),
    ]);
    const live: Map<string, LiveOrder> = shopifyOrders.length
      ? await fetchLiveOrders(admin.graphql, shopifyOrders.map((o) => o.id))
      : new Map();
    const conflicts: Conflict[] = [
      ...checkTradeMePurchases(
        tradeMePurchases,
        snapshotRows.map((r) => ({ purchaseId: r.purchaseId, quantity: r.quantity, packed: r.packed, sku: r.sku, groupKey: r.job.groupKey })),
        new Set(packedItems.map((p) => p.purchaseId)),
      ),
      ...checkShopifyOrders(shopifyOrders, live as Map<string, any>, new Set(packedOrders.map((p) => p.orderId))),
    ];
    // Already dispatched by the local app: never record packing for it.
    const sentNow = await loadSentIndex(shop);
    for (const p of tradeMePurchases) if (sentNow.purchases.has(p.purchaseId)) conflicts.push({ ref: p.purchaseId, code: "dispatched", reason: "already dispatched (local app)" });
    for (const o of shopifyOrders) if (sentNow.orders.has(o.id)) conflicts.push({ ref: o.name, code: "dispatched", reason: "already dispatched (local app)" });
    if (conflicts.length) {
      console.log(`[pack-complete] refused shop=${shop} conflicts=${JSON.stringify(conflicts)}`);
      return Response.json({ error: "This package changed since it was loaded", conflicts }, { status: 409 });
    }

    // ── Which bag? ─────────────────────────────────────────────────────
    const packageId = cuidLike();
    let bagId = packageId;
    if (body?.addToBagId !== undefined && body?.addToBagId !== null) {
      const want = typeof body.addToBagId === "string" ? body.addToBagId : "";
      const inBag = want ? await db.packedPackage.findFirst({ where: { shop, OR: [{ bagId: want }, { id: want, bagId: null }] } }) : null;
      if (!inBag) {
        return Response.json({ error: "That bag no longer exists (undone?). Refresh and choose again.", conflicts: [{ ref: want, code: "bag_gone", reason: "bag no longer exists" }] }, { status: 409 });
      }
      bagId = want;
    }

    // ── Record ─────────────────────────────────────────────────────────
    await db.$transaction([
      db.packedPackage.create({
        data: {
          id: packageId,
          bagId,
          shop,
          label: str(body?.label, 200) || shopifyOrders.map((o) => o.name).join(", ") || "Trade Me package",
          shopifyOrderIds: JSON.stringify(shopifyOrders.map((o) => o.id)),
          purchaseIds: JSON.stringify(purchaseIds),
          snapshot: JSON.stringify(cleanSnapshot(body?.snapshot)),
        },
      }),
      // Shopify orders start pending (reportState null); they're reported to
      // the local app just below, or on a later sync if that fails.
      ...shopifyOrders.map((o) =>
        db.packedOrder.create({ data: { shop, orderId: o.id, orderName: o.name, ...channelFields(live.get(o.id)) } }),
      ),
      ...tradeMePurchases.map((p) =>
        db.tradeMePackedItem.create({ data: { shop, purchaseId: p.purchaseId, groupKey: p.groupKey } }),
      ),
      ...tradeMePurchases.map((p) =>
        db.packEvent.create({
          data: { shop, kind: "trademe_purchase", action: "packed", packageId, purchaseId: p.purchaseId, groupKey: p.groupKey, quantity: p.quantity },
        }),
      ),
    ]);
    let report: any = null;
    if (shopifyOrders.length) {
      try {
        report = await reportPendingShopifyOrders(shop, admin.graphql, { only: shopifyOrders.map((o) => o.id), live });
      } catch (e: any) {
        // Not fatal: the orders stay pending and the next sync read reports them.
        console.error("[pack-complete] reporting Shopify orders deferred:", e?.message);
      }
    }
    console.log(
      `[pack-complete] shop=${shop} orders=${shopifyOrders.map((o) => o.name).join(",")} purchases=${purchaseIds.join(",")} shopifyReport=${JSON.stringify(report)}`,
    );
    return Response.json({ success: true, packageId, bagId });
  } catch (error: any) {
    console.error("[pack-complete] failed:", error);
    return Response.json({ error: error.message ?? "Unknown error" }, { status: 500 });
  }
};

function cuidLike() {
  return `pkg_${Date.now().toString(36)}${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
}
