// Stripe webhook. Verifies the signature, then confirms the booking in the database.
// confirm_paid_booking locks the row and relies on the exclusion constraint, so a payment
// that races another booking for the same dates is flagged 'paid_conflict', never double-booked.
//
// The Stripe account is shared with Hopewick. After the signature checks out, events that
// are not RTT's are acknowledged with 200 (so Stripe does not retry) and nothing is written
// to the database, including stripe_events (id and type only). RTT handling is unchanged.
import { corsHeaders, Ctx, defaultCtx, UUID_RE } from "../_shared/context.ts";
import { rpc } from "../_shared/db.ts";
import { sendBookingEmail } from "../_shared/notify.ts";
import { verifyStripeSignature } from "../_shared/stripe.ts";
import { fetchPaymentMethod, savePaymentMethod, userIdForCustomer } from "../_shared/members.ts";
import {
  ensureSubscriptionTaxId,
  fetchSubscription,
  isRttSubscription,
  RTT_LOOKUP_KEYS,
  syncSubscription,
} from "../_shared/membership.ts";

// deno-lint-ignore no-explicit-any
type StripeObject = Record<string, any>;
interface StripeEvent { id: string; type: string; data: { object: StripeObject } }
type Ownership = "rtt" | "other" | "unknown";

function reply(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function eventApp(s: StripeObject): string | undefined {
  const bag = [
    s.metadata?.app,
    s.subscription_details?.metadata?.app,
    s.parent?.subscription_details?.metadata?.app,
    typeof s.subscription === "object" ? s.subscription?.metadata?.app : undefined,
  ];
  for (const v of bag) if (typeof v === "string" && v) return v;
}

function subscriptionIdOf(s: StripeObject): string | undefined {
  const sub = s.subscription ?? s.parent?.subscription_details?.subscription;
  if (!sub) return;
  return typeof sub === "string" ? sub : sub.id;
}

function hasRttPrice(s: StripeObject): boolean {
  const rows = [...(s.items?.data ?? []), ...(s.lines?.data ?? [])];
  return rows.some((it) => RTT_LOOKUP_KEYS[String(it?.price?.lookup_key ?? "")] != null);
}

function sawPrices(s: StripeObject): boolean {
  const rows = [...(s.items?.data ?? []), ...(s.lines?.data ?? [])];
  return rows.some((it) => it?.price != null);
}

function isRttCheckout(s: StripeObject): boolean {
  if (s.mode === "subscription") return s.metadata?.app === "rtt";
  return UUID_RE.test(String(s.metadata?.booking_id ?? ""));
}

/** Classify a Stripe object when the payload (or a fetched subscription) is already in hand. */
function objectOwnership(s: StripeObject): Ownership {
  if (isRttSubscription(s) || hasRttPrice(s)) return "rtt";
  if (sawPrices(s)) return "other";
  const app = eventApp(s);
  if (app && app !== "rtt") return "other";
  if (UUID_RE.test(String(s.metadata?.booking_id ?? ""))) return "rtt";
  if (typeof s.subscription === "object" && s.subscription) {
    const inner = objectOwnership(s.subscription);
    if (inner !== "unknown") return inner;
  }
  return "unknown";
}

async function loadSubscription(ctx: Ctx, id: string, fallback: StripeObject): Promise<{ sub: StripeObject; fetched: boolean }> {
  try {
    return { sub: await fetchSubscription(ctx, id), fetched: true };
  } catch {
    return { sub: fallback, fetched: false };
  }
}

/** If we still cannot tell whether a subscription is RTT after a failed refetch, Stripe should retry. */
function mustRetryUnknown(fetched: boolean, sub: StripeObject): boolean {
  return !fetched && objectOwnership(sub) === "unknown";
}

async function classifyInvoice(ctx: Ctx, invoice: StripeObject): Promise<string> {
  const own = objectOwnership(invoice);
  if (own === "other") return "ignored_other_app";
  if (own === "rtt") return "ignored";
  const subId = subscriptionIdOf(invoice);
  if (!subId) return "ignored";
  const { sub, fetched } = await loadSubscription(ctx, subId, invoice);
  const subOwn = objectOwnership(sub);
  if (subOwn === "other") return "ignored_other_app";
  if (subOwn === "unknown" && !fetched) return "ignored";
  return subOwn === "rtt" ? "ignored" : "ignored_other_app";
}

function shouldPersist(result: string, type: string, s: StripeObject): boolean {
  if (result === "ignored_other_app") return false;
  if (type.startsWith("checkout.session.") && !isRttCheckout(s)) return false;
  return true;
}

export async function handler(req: Request, ctx: Ctx = defaultCtx()): Promise<Response> {
  if (req.method !== "POST") return new Response("method not allowed", { status: 405, headers: corsHeaders(ctx, req) });
  const secret = ctx.env("STRIPE_WEBHOOK_SECRET") ?? "";
  const payload = await req.text();
  const ok = await verifyStripeSignature(payload, req.headers.get("stripe-signature"), secret,
    Math.floor(ctx.now().getTime() / 1000));
  if (!ok) return reply(400, { error: "bad_signature" });

  let event: StripeEvent;
  try { event = JSON.parse(payload); } catch { return reply(400, { error: "bad_payload" }); }
  const s = event.data?.object ?? {};
  // Only hire bookings carry metadata.booking_id (the Stripe account is shared with another app).
  const rawBooking = String(s.metadata?.booking_id ?? "");
  const bookingId: string | undefined = UUID_RE.test(rawBooking) ? rawBooking : undefined;

  try {
    let result = "ignored";
    switch (event.type) {
      case "checkout.session.completed":
      case "checkout.session.async_payment_succeeded": {
        if (s.mode === "subscription") {
          if (s.metadata?.app !== "rtt") { result = "ignored_other_app"; break; }
          if (!s.subscription) break;
          const subId = typeof s.subscription === "string" ? s.subscription : s.subscription.id;
          const { sub, fetched } = await loadSubscription(ctx, subId, typeof s.subscription === "object" ? s.subscription : s);
          if (mustRetryUnknown(fetched, sub)) throw new Error("subscription_refetch_failed");
          result = await syncSubscription(ctx, sub);
          break;
        }
        if (!bookingId) { result = "ignored_other_app"; break; }
        if (s.payment_status !== "paid") { result = "awaiting_payment"; break; }
        result = await rpc<string>(ctx, "confirm_paid_booking", {
          p_booking_id: bookingId, p_session_id: s.id,
          p_payment_intent: typeof s.payment_intent === "string" ? s.payment_intent : s.payment_intent?.id ?? null,
          p_amount_cents: s.amount_total ?? 0,
        });
        if (result === "confirmed") await sendBookingEmail(ctx, bookingId, "confirmed").catch(console.error);
        if (result === "conflict") await sendBookingEmail(ctx, bookingId, "paid_conflict").catch(console.error);
        break;
      }
      case "customer.subscription.created":
      case "customer.subscription.updated":
      case "customer.subscription.deleted": {
        // Re-read the subscription so out-of-order events can't apply a stale state.
        const { sub: fresh, fetched } = await loadSubscription(ctx, s.id, s);
        if (mustRetryUnknown(fetched, fresh)) throw new Error("subscription_refetch_failed");
        result = await syncSubscription(ctx, fresh);
        if (result === "ignored_other_app") break;
        if (event.type === "customer.subscription.created") await ensureSubscriptionTaxId(ctx, fresh);
        break;
      }
      case "invoice.payment_failed": {
        const subId = subscriptionIdOf(s);
        if (!subId) break;
        const { sub, fetched } = await loadSubscription(ctx, subId, typeof s.subscription === "object" && s.subscription ? s.subscription : s);
        if (mustRetryUnknown(fetched, sub)) throw new Error("subscription_refetch_failed");
        result = await syncSubscription(ctx, sub);
        break;
      }
      case "checkout.session.expired":
      case "checkout.session.async_payment_failed":
        if (s.mode === "subscription") {
          if (s.metadata?.app !== "rtt") result = "ignored_other_app";
          break;
        }
        if (bookingId) { await rpc(ctx, "release_checkout", { p_booking_id: bookingId }); result = "released"; }
        else result = "ignored_other_app";
        break;
      // Member saved a card (account.html, SetupIntent + Payment Element): store the summary only.
      case "setup_intent.succeeded": {
        const userId: string | undefined = s.metadata?.supabase_user_id;
        const pmId = typeof s.payment_method === "string" ? s.payment_method : s.payment_method?.id;
        if (!userId || !pmId) { result = "ignored_other_app"; break; }
        await savePaymentMethod(ctx, await fetchPaymentMethod(ctx, pmId), userId);
        result = "card_saved";
        break;
      }
      case "payment_method.attached": {
        const customer = typeof s.customer === "string" ? s.customer : s.customer?.id;
        const userId = customer ? await userIdForCustomer(ctx, customer) : null;
        if (!userId) { result = "ignored_other_app"; break; }
        await savePaymentMethod(ctx, s, userId);
        result = "card_saved";
        break;
      }
      default: {
        if (event.type.startsWith("invoice.")) {
          result = await classifyInvoice(ctx, s);
        } else if (event.type.startsWith("customer.") && !event.type.startsWith("customer.subscription.")) {
          const app = eventApp(s);
          if (app && app !== "rtt") { result = "ignored_other_app"; break; }
          const customer = s.object === "customer" ? s.id : (typeof s.customer === "string" ? s.customer : s.customer?.id);
          if (customer) {
            const userId = await userIdForCustomer(ctx, customer);
            if (!userId) result = "ignored_other_app";
          }
        } else if (event.type.startsWith("charge.") || event.type.startsWith("payment_intent.")) {
          if (!isRttCheckout(s) && objectOwnership(s) !== "rtt" && eventApp(s) !== "rtt") {
            result = "ignored_other_app";
          }
        } else if (objectOwnership(s) === "other" || (eventApp(s) && eventApp(s) !== "rtt")) {
          result = "ignored_other_app";
        }
      }
    }
    if (shouldPersist(result, event.type, s)) {
      await rpc(ctx, "record_stripe_event", { p_id: event.id, p_type: event.type }).catch(() => undefined);
    }
    return reply(200, { received: true, result });
  } catch (e) {
    // Never 500 a non-RTT event: Stripe would retry it. Do not log the payload or customer details.
    if (objectOwnership(s) === "other" || (event.type?.startsWith("checkout.session.") && !isRttCheckout(s))) {
      return reply(200, { received: true, result: "ignored_other_app" });
    }
    console.error(e);
    return reply(500, { error: "processing_failed" });   // Stripe retries
  }
}
