import Stripe from "stripe";
import { createClient } from "@supabase/supabase-js";

export const config = {
  api: {
    bodyParser: false, // IMPORTANT: need raw body for Stripe signature verification
  },
};

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

async function readRawBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).send("Method Not Allowed");

  const sig = req.headers["stripe-signature"];
  const rawBody = await readRawBody(req);

  let event;
  try {
    event = stripe.webhooks.constructEvent(
      rawBody,
      sig,
      process.env.STRIPE_WEBHOOK_SECRET
    );
  } catch (err) {
    // Stripe: signature verification errors usually mean wrong secret or non-raw body
    console.error("Webhook signature verification failed.", err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  // Only save on successful Checkout completion
  if (event.type === "checkout.session.completed") {
    const session = event.data.object;

    // For line items, fetch them from Stripe (session doesn't always include full list)
    const lineItems = await stripe.checkout.sessions.listLineItems(session.id, {
      limit: 100,
    });

    const orderPayload = {
      stripe_session_id: session.id,
      stripe_payment_intent: session.payment_intent ?? null,
      customer_email: session.customer_details?.email ?? null,
      amount_total: session.amount_total,
      currency: session.currency,
      status: "paid",
      raw: session,
    };

    // Insert order
    const { data: order, error: orderErr } = await supabase
      .from("orders")
      .insert(orderPayload)
      .select()
      .single();

    if (orderErr) {
      console.error(orderErr);
      return res.status(500).send("DB insert failed");
    }

    // Insert items
    const itemsPayload = lineItems.data.map((li) => ({
      order_id: order.id,
      sku: li.price?.id ?? "unknown",
      name: li.description ?? "item",
      unit_amount: li.price?.unit_amount ?? 0,
      quantity: li.quantity ?? 1,
    }));

    const { error: itemsErr } = await supabase
      .from("order_items")
      .insert(itemsPayload);

    if (itemsErr) {
      console.error(itemsErr);
      return res.status(500).send("Items insert failed");
    }
  }

  // Respond quickly so Stripe stops retrying
  return res.status(200).json({ received: true });
}
