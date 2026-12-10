import { Badge, BlockStack, Button, Card, InlineStack, Text } from "@shopify/polaris";
import { Thumb } from "./Thumb";
import { CLEARANCE_LABEL, type Clearance } from "../lib/clearance";
import { bagVerdict } from "../lib/bagVerdict";

// Pack Check's "Packed" and "Ready to ship" views. A bag (packages filed
// together) is Ready to ship only when everything's packed, nothing from the
// same buyer is waiting elsewhere, and payment + shipping are cleared
// (lib/bagVerdict.ts). Everything else is Packed, with "Don't send yet"
// reasons. Undo returns a package to To pack.

export interface ShipTo { source: string; name: string | null; username: string | null; lines: string[] }

export interface PackedPackageView {
  id: string;
  label: string;
  packedAt: string;
  customer: string;
  email: string | null;
  tradeMeItems: number;
  orders: { id: string; name: string; channel: string; sent: boolean }[];
  items: { sku: string; title: string; quantity: number; imageUrl: string | null }[];
  clearance?: Clearance;
  remainingToPack?: number;
  possibleAdditions?: number;
  bagId?: string;
  bagCode?: string;
  shipTo?: ShipTo[];
  identity?: { usernames?: string[]; emails?: string[] };
  sentState?: { state: "sent" | "partial" | "unsent"; sent: number; total: number };
  dispatch?: DispatchView | null;
}

// Sent status from the local app's dispatch (contract v1). Separate from
// scanning: it never changes what was physically packed.
export interface DispatchView { provenance: string; dispatchedAt: string | null; tracking: string[]; sources: string[] }
export interface UnmatchedDispatch { groupKey: string; purchaseIds: string[]; shopifyOrderIds: string[]; dispatchedAt: string | null; tracking: string[] }

export interface LegacyPackedParcel {
  groupKey: string;
  packedAt: string;
  purchaseIds: string[];
  buyer: string | null;
  clearance?: Clearance;
  remainingToPack?: number;
  possibleAdditions?: number;
  shipTo?: ShipTo[];
  sentState?: { state: "sent" | "partial" | "unsent"; sent: number; total: number };
  dispatch?: DispatchView | null;
}

const BADGE_TONE: Record<string, "success" | "critical" | "warning" | "attention" | undefined> = {
  cleared: "success",
  blocked: "critical",
  payment_outstanding: "warning",
  shipping_not_cleared: "attention",
  unknown: undefined,
};

// One plain verdict for a bag, plus the payment/shipping detail.
export function SendStatus({ pkgs, waiting = [] }: { pkgs: { clearance?: Clearance; remainingToPack?: number; possibleAdditions?: number }[]; waiting?: string[] }) {
  const v = bagVerdict(pkgs, waiting);
  return (
    <BlockStack gap="100">
      <div style={{ fontWeight: 700, fontSize: 14, color: v.ready ? "#047857" : "#b91c1c" }}>
        {v.ready ? "✅ OK to send" : `🚫 Don't send yet — ${v.holds.join("; ")}`}
      </div>
      <InlineStack gap="200" wrap blockAlign="center">
        <Badge tone={BADGE_TONE[v.clearance.state]}>{CLEARANCE_LABEL[v.clearance.state]}</Badge>
        {v.clearance.reasons.length > 0 && <Text as="span" variant="bodySm" tone="subdued">{v.clearance.reasons.join(" · ")}</Text>}
      </InlineStack>
    </BlockStack>
  );
}

const GREY = { bg: "#e0e0e0", text: "#444" };

function ago(iso: string) {
  const mins = Math.floor((Date.now() - new Date(iso).getTime()) / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

// ── Bags ────────────────────────────────────────────────────────────────
interface BagView {
  key: string;
  code: string;
  name: string;
  usernames: string[];
  emails: string[];
  packedAt: string; // first packed
  lastPackedAt: string; // most recent packing (first pack or an addition)
  pkgs: PackedPackageView[]; // newest first
  legacy: LegacyPackedParcel | null;
  shipTo: ShipTo[];
  orderNames: string[];
  items: { sku: string; title: string; quantity: number; imageUrl: string | null }[];
  ready: boolean;
  isTradeMe: boolean; // has Trade Me items or Trade Me-channel orders
  waiting: string[]; // items in To pack that belong in this bag
  siblings: string[]; // other bags for the same buyer (codes)
  dispatch: DispatchView | null;
}

function uniqueShipTo(list: ShipTo[]): ShipTo[] {
  const out: ShipTo[] = [];
  for (const t of list) {
    const k = t.lines.join("|").toLowerCase();
    const e = out.find((o) => o.lines.join("|").toLowerCase() === k);
    if (e) { e.username ??= t.username; e.name ??= t.name; } else out.push({ ...t });
  }
  return out;
}

function mergeDispatch(ds: (DispatchView | null)[]): DispatchView | null {
  const real = ds.filter((d): d is DispatchView => !!d);
  if (!real.length) return null;
  const dates = real.map((d) => d.dispatchedAt).filter((d): d is string => !!d).sort();
  return {
    provenance: real[0].provenance,
    dispatchedAt: dates.length ? dates[dates.length - 1] : null,
    tracking: [...new Set(real.flatMap((d) => d.tracking))],
    sources: [...new Set(real.flatMap((d) => d.sources))],
  };
}

export function buildBags(packages: PackedPackageView[], legacy: LegacyPackedParcel[] = [], waitingByBag: Record<string, string[]> = {}): BagView[] {
  const map = new Map<string, PackedPackageView[]>();
  for (const p of packages) map.set(p.bagId ?? p.id, [...(map.get(p.bagId ?? p.id) ?? []), p]);
  const bags: BagView[] = [...map.entries()].map(([key, pkgs]) => {
    const first = pkgs[pkgs.length - 1];
    const shipTo = uniqueShipTo(pkgs.flatMap((p) => p.shipTo ?? []));
    return {
      key,
      code: first.bagCode ?? key,
      name: first.customer || first.label,
      usernames: [...new Set([...pkgs.flatMap((p) => p.identity?.usernames ?? []), ...shipTo.map((s) => s.username).filter((u): u is string => !!u)])],
      emails: [...new Set(pkgs.flatMap((p) => [...(p.identity?.emails ?? []), ...(p.email ? [p.email] : [])]))],
      packedAt: first.packedAt,
      lastPackedAt: pkgs.map((p) => p.packedAt).sort().slice(-1)[0],
      pkgs,
      legacy: null,
      shipTo,
      orderNames: pkgs.flatMap((p) => p.orders.map((o) => o.name)),
      items: pkgs.flatMap((p) => p.items),
      ready: bagVerdict(pkgs, waitingByBag[key] ?? []).ready,
      isTradeMe: pkgs.some((p) => p.tradeMeItems > 0 || p.orders.some((o) => o.channel === "Trade Me")),
      waiting: waitingByBag[key] ?? [],
      siblings: [],
      dispatch: mergeDispatch(pkgs.map((p) => p.dispatch ?? null)),
    };
  });
  for (const l of legacy) {
    const shipTo = uniqueShipTo(l.shipTo ?? []);
    bags.push({
      key: `legacy:${l.groupKey}`,
      code: `PARCEL-${l.groupKey}`,
      name: l.buyer ?? `Trade Me parcel ${l.groupKey}`,
      usernames: shipTo.map((s) => s.username).filter((u): u is string => !!u),
      emails: [],
      packedAt: l.packedAt,
      lastPackedAt: l.packedAt,
      pkgs: [],
      legacy: l,
      shipTo,
      orderNames: [],
      items: l.purchaseIds.map((id) => ({ sku: "", title: `Trade Me purchase ${id}`, quantity: 1, imageUrl: null })),
      ready: bagVerdict([l], waitingByBag[`legacy:${l.groupKey}`] ?? []).ready,
      isTradeMe: true,
      waiting: waitingByBag[`legacy:${l.groupKey}`] ?? [],
      siblings: [],
      dispatch: l.dispatch ?? null,
    });
  }
  // Same buyer (email or Trade Me username) with more than one bag: flag so
  // they're combined before sending rather than shipped twice.
  const norm = (xs: string[]) => xs.map((x) => x.trim().toLowerCase()).filter(Boolean);
  for (const b of bags) {
    const ids = new Set([...norm(b.emails), ...norm(b.usernames)]);
    b.siblings = bags.filter((o) => o !== b && [...norm(o.emails), ...norm(o.usernames)].some((x) => ids.has(x))).map((o) => o.code);
  }
  return bags.sort((a, b) => b.packedAt.localeCompare(a.packedAt));
}

// Packed / Ready to ship hide bags whose MOST RECENT packing is older than
// this (so a bag added to today gets its full two weeks again). They stay
// reachable with "Show older packed". To pack is never affected.
export const OLDER_PACKED_DAYS = 14;
export function isOlderBag(b: { lastPackedAt: string }, now = Date.now()) {
  return now - new Date(b.lastPackedAt).getTime() > OLDER_PACKED_DAYS * 86400000;
}

// Keys of bags recent enough to show by default (used to keep older bags
// out of "Add to existing bag" suggestions too).
export function recentBagKeys(packages: PackedPackageView[], legacy: LegacyPackedParcel[] = []) {
  return new Set(buildBags(packages, legacy).filter((b) => !isOlderBag(b)).map((b) => b.key));
}

export function bagCounts(packages: PackedPackageView[], legacy: LegacyPackedParcel[] = [], waitingByBag: Record<string, string[]> = {}, showOlder = false) {
  const bags = buildBags(packages, legacy, waitingByBag);
  const shown = bags.filter((b) => showOlder || !isOlderBag(b));
  return {
    packed: shown.filter((b) => !b.ready).length,
    ready: shown.filter((b) => b.ready).length,
    older: bags.filter((b) => isOlderBag(b)).length,
  };
}

// Search across everything a packer might type: name, Trade Me username,
// email, bag code, order number, SKU, card title, address.
function matchesQuery(bag: BagView, query: string) {
  const hay = [
    bag.code, bag.name, ...bag.usernames, ...bag.emails, ...bag.orderNames,
    ...bag.items.flatMap((i) => [i.sku, i.title]),
    ...bag.shipTo.flatMap((s) => [s.name ?? "", s.username ?? "", ...s.lines]),
    ...(bag.dispatch?.tracking ?? []),
  ].join(" ").toLowerCase();
  return query.toLowerCase().replace(/#/g, " ").split(/\s+/).filter(Boolean).every((w) => hay.includes(w));
}

// The Trade Me username matters for Trade Me bags: use the address's own,
// else the bag's known usernames; if there's none, say so plainly.
function TradeMeName({ username }: { username: string | null }) {
  return username
    ? <div style={{ fontWeight: 700, color: "#00547a" }}>Trade Me: {username}</div>
    : <div style={{ fontWeight: 600, color: "#b45309" }}>Trade Me username not known — check the local app</div>;
}

function Address({ shipTo, isTradeMe, usernames }: { shipTo: ShipTo[]; isTradeMe: boolean; usernames: string[] }) {
  const fallback = usernames.length ? usernames.join(", ") : null;
  if (!shipTo.length) {
    return (
      <BlockStack gap="100">
        {isTradeMe && <TradeMeName username={fallback} />}
        <Text as="span" tone="critical" variant="bodySm">No delivery address on record — check before sending</Text>
      </BlockStack>
    );
  }
  return (
    <BlockStack gap="150">
      {shipTo.length > 1 && <Text as="span" tone="critical" variant="bodySm" fontWeight="semibold">⚠️ {shipTo.length} different addresses — check before sending</Text>}
      {shipTo.map((s, i) => (
        <div key={i} style={{ fontSize: 14, lineHeight: 1.45 }}>
          {s.name && <div style={{ fontWeight: 700 }}>{s.name}</div>}
          {(isTradeMe || s.username) && <TradeMeName username={s.username ?? fallback} />}
          {s.lines.map((line, j) => <div key={j}>{line}</div>)}
        </div>
      ))}
    </BlockStack>
  );
}

export function PackedList({ packages, legacy = [], days, loading, error, undoingId, onUndo, onUndoLegacy, mode = "packed", query = "", waitingByBag = {}, unmatched = [], showOlder = false }: {
  packages: PackedPackageView[];
  legacy?: LegacyPackedParcel[];
  onUndoLegacy?: (parcel: LegacyPackedParcel) => void;
  days: number;
  loading: boolean;
  error: string | null;
  undoingId: string | null;
  onUndo: (pkg: PackedPackageView) => void;
  mode?: "packed" | "ready" | "sent";
  query?: string;
  waitingByBag?: Record<string, string[]>;
  unmatched?: UnmatchedDispatch[];
  showOlder?: boolean;
}) {
  if (error) return <Card><Text as="p" tone="critical">⚠️ {error}</Text></Card>;

  // In "sent" mode the caller passes only sent bags.
  const all = buildBags(packages, legacy, waitingByBag)
    .filter((b) => (mode === "sent" ? true : mode === "ready" ? b.ready : !b.ready))
    .filter((b) => mode === "sent" || showOlder || !isOlderBag(b));
  const bags = query.trim() ? all.filter((b) => matchesQuery(b, query)) : all;

  if (mode === "sent") {
    return (
      <BlockStack gap="200">
        {unmatched.length > 0 && (
          <Card>
            <BlockStack gap="150">
              <Text as="h3" variant="headingSm" tone="caution">⚠️ {unmatched.length} dispatch report{unmatched.length !== 1 ? "s" : ""} from the local app don't match a packed bag yet</Text>
              <Text as="p" variant="bodySm" tone="subdued">Kept and re-checked on every load. Usually items dispatched without being packed in Pack Check.</Text>
              {unmatched.map((u) => (
                <Text key={u.groupKey} as="p" variant="bodySm">
                  Parcel {u.groupKey}{u.dispatchedAt ? ` · sent ${ago(u.dispatchedAt)}` : ""} · purchases {u.purchaseIds.join(", ") || "—"}{u.shopifyOrderIds.length ? ` · ${u.shopifyOrderIds.length} Shopify order(s)` : ""}{u.tracking.length ? ` · tracking ${u.tracking.join(", ")}` : ""}
                </Text>
              ))}
            </BlockStack>
          </Card>
        )}
        <Text as="p" tone="subdued" variant="bodySm">
          Sent in the last 30 days: every item and order in the bag is dispatched (by the local app) or fulfilled in Shopify. Searchable history.
        </Text>
        {bags.length === 0 ? (
          <Card><Text as="p" tone="subdued">{query.trim() ? `Nothing matches "${query}".` : "Nothing sent yet."}</Text></Card>
        ) : (
          <Card padding="0">
            {bags.map((b, idx) => (
              <div key={b.key} style={{ display: "grid", gridTemplateColumns: "minmax(150px, 1fr) minmax(200px, 1.6fr) minmax(200px, 1.6fr)", gap: 16, padding: "14px 18px", borderTop: idx ? "1px solid #e3e3e3" : "none", alignItems: "start" }}>
                <BlockStack gap="100">
                  <span style={{ fontFamily: "monospace", fontWeight: 800, fontSize: 14, background: "#f1f5f9", color: "#334155", padding: "2px 8px", borderRadius: 4, alignSelf: "flex-start" }}>{b.code}</span>
                  <Text as="span" variant="bodySm" tone="subdued">Packed {ago(b.packedAt)}</Text>
                  {b.dispatch
                    ? <Text as="span" variant="bodySm">📮 Sent {b.dispatch.dispatchedAt ? ago(b.dispatch.dispatchedAt) : "(time not recorded)"} · {b.dispatch.provenance}</Text>
                    : <Text as="span" variant="bodySm">📮 Fulfilled in Shopify</Text>}
                  {b.dispatch?.tracking.length ? <Text as="span" variant="bodySm" fontWeight="semibold">Tracking: {b.dispatch.tracking.join(", ")}</Text> : null}
                </BlockStack>
                <Address shipTo={b.shipTo} isTradeMe={b.isTradeMe} usernames={b.usernames} />
                <div style={{ fontSize: 12, color: "#555", lineHeight: 1.5 }}>
                  {b.items.map((i) => `${i.sku || i.title}${i.quantity > 1 ? ` ×${i.quantity}` : ""}`).join(", ")}
                  {b.orderNames.length > 0 && <div>{b.orderNames.join(", ")}</div>}
                </div>
              </div>
            ))}
          </Card>
        )}
      </BlockStack>
    );
  }

  if (!loading && bags.length === 0) {
    return (
      <Card>
        <Text as="p" tone="subdued">
          {query.trim() ? `Nothing matches "${query}".`
            : mode === "ready" ? "Nothing is ready to ship yet. Bags appear here once they're fully packed, paid and shipping-cleared."
            : `Nothing packed and waiting in the last ${days} days.`}
        </Text>
      </Card>
    );
  }

  // ── Ready to ship: a compact list with addresses ──
  if (mode === "ready") {
    return (
      <BlockStack gap="200">
        <Text as="p" tone="subdued" variant="bodySm">
          Fully packed, paid and shipping-cleared. {bags.length} bag{bags.length !== 1 ? "s" : ""} ready to send.
        </Text>
        <Card padding="0">
          {bags.map((b, idx) => {
            const units = b.items.reduce((n, i) => n + i.quantity, 0);
            return (
              <div key={b.key} style={{ display: "grid", gridTemplateColumns: "minmax(140px, 1fr) minmax(220px, 2fr) minmax(160px, 1.5fr)", gap: 16, padding: "14px 18px", borderTop: idx ? "1px solid #e3e3e3" : "none", alignItems: "start" }}>
                <BlockStack gap="100">
                  <span style={{ fontFamily: "monospace", fontWeight: 800, fontSize: 14, background: "#ecfdf5", color: "#047857", padding: "2px 8px", borderRadius: 4, alignSelf: "flex-start" }}>{b.code}</span>
                  <Text as="span" variant="bodySm" tone="subdued">Packed {ago(b.packedAt)} · {units} item{units !== 1 ? "s" : ""}</Text>
                  {b.orderNames.length > 0 && <Text as="span" variant="bodySm" tone="subdued">{b.orderNames.join(", ")}</Text>}
                  {b.siblings.length > 0 && <span style={{ fontSize: 12, fontWeight: 700, color: "#b45309" }}>⚠️ Same buyer also has {b.siblings.join(", ")} — combine before sending</span>}
                </BlockStack>
                <Address shipTo={b.shipTo} isTradeMe={b.isTradeMe} usernames={b.usernames} />
                <div style={{ fontSize: 12, color: "#555", lineHeight: 1.5 }}>
                  {b.items.map((i) => `${i.sku || i.title}${i.quantity > 1 ? ` ×${i.quantity}` : ""}`).join(", ")}
                </div>
              </div>
            );
          })}
        </Card>
      </BlockStack>
    );
  }

  // ── Packed: full cards with reasons and undo ──
  return (
    <BlockStack gap="300">
      <Text as="p" tone="subdued" variant="bodySm">
        Packed or added to in the last {days} days but not ready to ship yet. A bag moves to "Ready to ship" once everything's
        packed and payment and shipping are cleared.
      </Text>
      {bags.map((b) => {
        const units = b.items.reduce((n, i) => n + i.quantity, 0);
        if (b.legacy) {
          const l = b.legacy;
          return (
            <Card key={b.key}>
              <BlockStack gap="200">
                <InlineStack align="space-between" blockAlign="center" wrap>
                  <BlockStack gap="100">
                    <Text as="h3" variant="headingMd">{b.name}</Text>
                    <Text as="span" tone="subdued" variant="bodySm">
                      Packed {ago(l.packedAt)} with the earlier button · {l.purchaseIds.length} item{l.purchaseIds.length !== 1 ? "s" : ""} · parcel {l.groupKey}
                    </Text>
                    <Text as="span" tone="subdued" variant="bodySm">Purchases: {l.purchaseIds.join(", ")}</Text>
                  </BlockStack>
                  {onUndoLegacy && (
                    <Button tone="critical" loading={undoingId === `legacy:${l.groupKey}`} onClick={() => onUndoLegacy(l)}>Undo packed</Button>
                  )}
                </InlineStack>
                <SendStatus pkgs={[l]} waiting={b.waiting} />
              </BlockStack>
            </Card>
          );
        }
        const first = b.pkgs[b.pkgs.length - 1];
        return (
          <Card key={b.key}>
            <BlockStack gap="300">
              <BlockStack gap="100">
                <InlineStack gap="200" blockAlign="center">
                  <span style={{ fontFamily: "monospace", fontWeight: 800, fontSize: 14, background: "#eef2ff", color: "#1d4ed8", padding: "2px 8px", borderRadius: 4 }}>{b.code}</span>
                  <Text as="h3" variant="headingMd">{b.name}</Text>
                  {b.usernames.length > 0 && <Text as="span" variant="bodySm" tone="subdued">Trade Me: {b.usernames.join(", ")}</Text>}
                </InlineStack>
                <Text as="span" tone="subdued" variant="bodySm">
                  Packed {ago(first.packedAt)}{b.pkgs.length > 1 ? ` · added to ${b.pkgs.length - 1} time${b.pkgs.length > 2 ? "s" : ""} since` : ""} · {units} item{units !== 1 ? "s" : ""}{first.email ? ` · ${first.email}` : ""}
                </Text>
              </BlockStack>
              <SendStatus pkgs={b.pkgs} waiting={b.waiting} />
              {b.siblings.length > 0 && <Text as="span" variant="bodySm" fontWeight="semibold" tone="caution">⚠️ Same buyer also has {b.siblings.join(", ")} — combine before sending</Text>}
              {b.pkgs.map((p) => (
                <BlockStack key={p.id} gap="150">
                  <InlineStack align="space-between" blockAlign="center" wrap>
                    <InlineStack gap="200" wrap blockAlign="center">
                      <Text as="span" variant="bodySm" fontWeight="semibold">{b.pkgs.length > 1 ? (p === first ? "First packed" : "Added") : "Packed"} {ago(p.packedAt)}</Text>
                      {p.orders.map((o) => (
                        <Badge key={o.id} tone={o.sent ? "success" : "attention"}>{`${o.name} · ${o.sent ? "sent" : "not sent"}`}</Badge>
                      ))}
                      {p.tradeMeItems > 0 && <Badge tone="info">{`Trade Me · ${p.tradeMeItems} item${p.tradeMeItems !== 1 ? "s" : ""}`}</Badge>}
                    </InlineStack>
                    <Button tone="critical" size="slim" loading={undoingId === p.id} onClick={() => onUndo(p)}>Undo packed</Button>
                  </InlineStack>
                  {p.items.map((i, idx) => (
                    <InlineStack key={`${i.sku}-${idx}`} gap="300" blockAlign="center" wrap={false}>
                      <Thumb src={i.imageUrl} sku={i.sku} title={i.title} size={36} radius={5} fontSize={10} colour={GREY} />
                      <div style={{ fontFamily: "monospace", fontWeight: 700, fontSize: 13, minWidth: 90 }}>{i.sku || "—"}</div>
                      <div style={{ flex: 1, minWidth: 0, fontSize: 13, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{i.title}</div>
                      <div style={{ fontWeight: 700, fontSize: 13 }}>×{i.quantity}</div>
                    </InlineStack>
                  ))}
                </BlockStack>
              ))}
            </BlockStack>
          </Card>
        );
      })}
    </BlockStack>
  );
}
