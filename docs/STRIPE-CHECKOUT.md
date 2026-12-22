# Selling with Stripe Checkout

A small store doesn't need a commerce platform. Zelto holds the products, [Stripe Checkout](https://docs.stripe.com/payments/checkout) takes the payment on a page Stripe hosts, and your site adds two server routes between them. There's no monthly platform fee: Stripe charges per payment, and orders, receipts and refunds live in the Stripe Dashboard.

Nothing in Zelto needs turning on. This guide is the pattern, with code you can copy into a TanStack Start, Next.js, Astro, SvelteKit or Nuxt site.

## How it works

```mermaid
sequenceDiagram
  participant Shopper
  participant Site as Your site (server)
  participant Zelto
  participant Stripe
  Shopper->>Site: POST /api/checkout (SKUs and quantities)
  Site->>Zelto: Read those products: price, availability
  Site->>Stripe: Create a Checkout Session with Zelto's prices
  Stripe-->>Shopper: Stripe's checkout page
  Shopper->>Stripe: Pays (card, Apple Pay, Google Pay, …)
  Stripe->>Site: Webhook: checkout.session.completed
  Site->>Zelto: Record the sale, lower stock (one transaction)
  Stripe-->>Shopper: Receipt email
```

| Part      | Does                                                                                                                                                                       |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Zelto     | Products: names, descriptions, images, prices, variants, availability, stock. Editors get drafts, scheduling, localization, workflows and the Copilot, as for any content. |
| Stripe    | The checkout page, payment methods, shipping address and rates, promotion codes, tax (Stripe Tax), receipt emails, the order list, refunds and payouts.                    |
| Your site | The cart (in the browser), `POST /api/checkout`, and `POST /api/stripe/webhook`. Both routes run on the server, where the secrets are.                                     |

The browser sends only SKUs and quantities. Prices always come from Zelto on the server, so a shopper can't change what they pay.

## 1. The products

Create the project from the **E-commerce** starter template (**New project**, [projects](./PROJECTS.md)). Its `Product` model has a unique `sku`, a `price` (`amount` and `currency`), `availability` (`inStock`, `preorder`, `outOfStock`, `discontinued`), `images`, and `variants`, each with its own `sku` and an optional `price`.

Then add two models (**Schema → New model**, or in [`zelto.config.ts`](./SCHEMA-AS-CODE.md) after `zelto pull`):

| Model   | Field      | Type    | Settings                     |
| ------- | ---------- | ------- | ---------------------------- |
| `Stock` | `sku`      | String  | required, unique, filterable |
|         | `quantity` | Integer | required                     |
| `Sale`  | `session`  | String  | required, unique, filterable |
|         | `items`    | JSON    | required                     |
|         | `total`    | Float   | required                     |

- **`Stock`** holds one entry per thing you count: a variant's SKU when the product has variants, else the product's. Products without a `Stock` entry aren't counted (made to order, digital goods). Stock lives in its own model because the webhook publishes what it changes: if it wrote a field of `Product`, publishing would also publish an editor's unfinished edits to that product.
- **`Sale`** is one paid checkout: Stripe's session id, what was sold and the total, with no personal data. It's what makes the webhook safe to run twice (below), and it gives the Studio a list of sales. Customer names and addresses stay in Stripe.

## 2. Tokens

Under **Settings → API tokens** ([permissions](./PERMISSIONS.md#api-tokens)):

- **The site's read token** (`ZELTO_TOKEN`): Read, `PUBLISHED` only. If your site already reads Zelto, it has one.
- **The store token** (`ZELTO_STORE_TOKEN`), used only by the webhook: Read, Create, Update and Publish, with `DRAFT` and `PUBLISHED`. A writing token must read drafts, since mutations answer with the draft. To keep it to the store's models, have it follow a custom role whose content rules name only `Stock` and `Sale`.

## 3. Stripe

1. Create a Stripe account. Under **Developers → API keys**, use the secret key, or better a restricted key that can write Checkout Sessions and read Products (if a call is refused, Stripe's error names the permission it needs).
2. **Shipping** (physical goods): create shipping rates under **Settings → Shipping rates** and note their ids (`shr_…`).
3. **Tax** (optional): set up Stripe Tax, then turn on `automatic_tax` in the code below. Stripe Tax charges per transaction.
4. **Receipts:** turn on **Settings → Customer emails → Successful payments**.
5. **Webhook:** once the site is deployed, add an endpoint at `https://<your site>/api/stripe/webhook` for `checkout.session.completed` and `checkout.session.async_payment_succeeded`, and copy its signing secret (`whsec_…`).

## 4. Checkout

`POST /api/checkout` takes `{ items: [{ sku, variant?, quantity }] }`, where `sku` is the product's SKU and `variant` a variant's SKU, and answers `{ url }`: send the shopper there.

```ts
// lib/store.ts: server only
import { createHttpClient, ZeltoError } from "@zelto/client";
import Stripe from "stripe";

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);
const zelto = createHttpClient({
  url: process.env.ZELTO_URL!,
  token: process.env.ZELTO_TOKEN!,
  fetchOptions: { cache: "no-store" },
});

type Price = { amount: number; currency: string };
type Product = {
  sku: string;
  name: string;
  availability: string;
  price: Price;
  images: { url: string }[];
  variants: { sku: string; name: string; price: Price | null }[];
};
type CartItem = { sku: string; variant?: string; quantity: number };

const CART = `query Cart($skus: [String!]!) {
  products(where: { sku_in: $skus }, first: 100) {
    sku
    name
    availability
    price { amount currency }
    images { url(transform: { width: 800 }) }
    variants { sku name price { amount currency } }
  }
  stocks(where: { sku_in: $skus }, first: 100) { sku quantity }
}`;

export async function createCheckout(request: Request): Promise<Response> {
  const { items } = (await request.json()) as { items: CartItem[] };
  if (!Array.isArray(items) || items.length === 0 || items.length > 50) {
    return new Response("Empty or oversized cart", { status: 400 });
  }
  const skus = items.flatMap((item) =>
    item.variant ? [item.sku, item.variant] : [item.sku],
  );
  const { products, stocks } = await zelto.request<{
    products: Product[];
    stocks: { sku: string; quantity: number }[];
  }>(CART, { skus });

  const lineItems: Stripe.Checkout.SessionCreateParams.LineItem[] = [];
  const currencies = new Set<string>();
  for (const item of items) {
    const product = products.find((p) => p.sku === item.sku);
    const variant = item.variant
      ? product?.variants.find((v) => v.sku === item.variant)
      : undefined;
    if (
      !product ||
      (item.variant && !variant) ||
      !Number.isInteger(item.quantity) ||
      item.quantity < 1
    ) {
      return new Response(`Unknown item ${item.variant ?? item.sku}`, {
        status: 400,
      });
    }
    if (
      product.availability !== "inStock" &&
      product.availability !== "preorder"
    ) {
      return new Response(`${product.name} isn't available`, { status: 409 });
    }
    const counted = variant?.sku ?? product.sku; // the Stock entry's sku
    const left = stocks.find((s) => s.sku === counted)?.quantity;
    if (left !== undefined && left < item.quantity) {
      return new Response(`Only ${left} of ${product.name} left`, {
        status: 409,
      });
    }
    const price = variant?.price ?? product.price;
    currencies.add(price.currency);
    lineItems.push({
      quantity: item.quantity,
      price_data: {
        currency: price.currency.toLowerCase(),
        // In cents: the template's currencies all have them.
        unit_amount: Math.round(price.amount * 100),
        product_data: {
          name: variant ? `${product.name}, ${variant.name}` : product.name,
          images: product.images.slice(0, 8).map((image) => image.url),
          metadata: { sku: counted },
        },
      },
    });
  }
  if (currencies.size > 1)
    return new Response("One currency per checkout", { status: 400 });

  const origin = new URL(request.url).origin;
  const session = await stripe.checkout.sessions.create({
    mode: "payment",
    line_items: lineItems,
    success_url: `${origin}/thanks?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${origin}/cart`,
    shipping_address_collection: { allowed_countries: ["US", "CA"] },
    shipping_options: [{ shipping_rate: process.env.STRIPE_SHIPPING_RATE! }],
    allow_promotion_codes: true,
    // automatic_tax: { enabled: true }, // once Stripe Tax is set up
  });
  return Response.json({ url: session.url });
}
```

Digital goods: leave out `shipping_address_collection` and `shipping_options`.

## 5. The webhook

Stripe calls it when a payment succeeds. It checks Stripe's signature, then records the sale and lowers stock in **one GraphQL request, which Zelto runs as one transaction** ([mutations](./CONTENT-API.md#mutations)): either all of it is saved, or none of it.

```ts
// lib/store.ts, continued
const writer = createHttpClient({
  url: process.env.ZELTO_URL!,
  token: process.env.ZELTO_STORE_TOKEN!,
  fetchOptions: { cache: "no-store" },
});

const SALE = `query Sale($session: String!) {
  sale(where: { session: $session }) { id }
}`;
const STOCK = `query Stock($skus: [String!]!) {
  stocks(where: { sku_in: $skus }, stage: DRAFT, first: 100) { sku quantity }
}`;
type Stock = { sku: string; quantity: number };

export async function stripeWebhook(request: Request): Promise<Response> {
  let event: Stripe.Event;
  try {
    event = await stripe.webhooks.constructEventAsync(
      // The raw body: a parsed and re-serialized one fails the check.
      await request.text(),
      request.headers.get("stripe-signature") ?? "",
      process.env.STRIPE_WEBHOOK_SECRET!,
    );
  } catch {
    return new Response("Invalid signature", { status: 400 });
  }
  if (
    event.type === "checkout.session.completed" ||
    event.type === "checkout.session.async_payment_succeeded"
  ) {
    await recordSale(event.data.object.id);
  }
  return new Response(null, { status: 200 });
}

async function recorded(session: string): Promise<boolean> {
  type Result = { sale: { id: string } | null };
  const { sale } = await writer.request<Result>(SALE, { session });
  return sale !== null;
}

async function recordSale(sessionId: string): Promise<void> {
  const session = await stripe.checkout.sessions.retrieve(sessionId);
  // A bank debit can complete unpaid; async_payment_succeeded follows
  // when the money arrives.
  if (session.payment_status === "unpaid") return;
  if (await recorded(sessionId)) return;

  const lineItems = await stripe.checkout.sessions.listLineItems(sessionId, {
    limit: 100,
    expand: ["data.price.product"],
  });
  const sold = new Map<string, number>();
  for (const item of lineItems.data) {
    const sku = (item.price?.product as Stripe.Product).metadata.sku;
    if (sku) sold.set(sku, (sold.get(sku) ?? 0) + (item.quantity ?? 0));
  }
  const { stocks } = await writer.request<{ stocks: Stock[] }>(STOCK, {
    skus: [...sold.keys()],
  });

  const declarations = ["$session: String!", "$items: Json!", "$total: Float!"];
  const fields = [
    "createSale(data: { session: $session, items: $items, total: $total }) {",
    "  id",
    "}",
    "publishSale(where: { session: $session }) { id }",
  ];
  const variables: Record<string, unknown> = {
    session: sessionId,
    items: [...sold].map(([sku, quantity]) => ({ sku, quantity })),
    total: (session.amount_total ?? 0) / 100,
  };
  stocks.forEach((stock, i) => {
    declarations.push(`$sku${i}: String!`, `$quantity${i}: Int!`);
    variables[`sku${i}`] = stock.sku;
    variables[`quantity${i}`] = Math.max(
      0,
      stock.quantity - (sold.get(stock.sku) ?? 0),
    );
    fields.push(
      `update${i}: updateStock(`,
      `  where: { sku: $sku${i} }`,
      `  data: { quantity: $quantity${i} }`,
      ") { id }",
      `publish${i}: publishStock(where: { sku: $sku${i} }) { id }`,
    );
  });
  const mutation = `mutation RecordSale(${declarations.join(", ")}) {
${fields.join("\n")}
}`;
  try {
    await writer.request(mutation, variables);
  } catch (error) {
    // Stripe can deliver an event more than once, even at the same time.
    // When another delivery recorded this sale first, this request fails
    // as a whole and its stock changes are undone.
    if (error instanceof ZeltoError && (await recorded(sessionId))) return;
    throw error; // answered with a 500, so Stripe retries
  }
}
```

Mount the two handlers as routes. In Next.js, `app/api/checkout/route.ts` is `export { createCheckout as POST } from "@/lib/store";` (and the same for the webhook). In TanStack Start, call them from a server route's `POST` handler; in SvelteKit and Astro, from a `+server.ts` or an API endpoint.

The cart itself can be a list of `{ sku, variant, quantity }` in `localStorage`. **Checkout** posts it and follows the answer:

```ts
const response = await fetch("/api/checkout", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ items: cart }),
});
if (response.ok) location.href = (await response.json()).url;
else alert(await response.text());
```

## Environment

| Variable                | Value                                                       |
| ----------------------- | ----------------------------------------------------------- |
| `ZELTO_URL`             | The deployment's HTTP actions URL (`https://….convex.site`) |
| `ZELTO_TOKEN`           | The site's published-only read token                        |
| `ZELTO_STORE_TOKEN`     | The webhook's token (step 2)                                |
| `STRIPE_SECRET_KEY`     | `sk_…` or a restricted `rk_…` key                           |
| `STRIPE_WEBHOOK_SECRET` | The endpoint's `whsec_…` (from `stripe listen` locally)     |
| `STRIPE_SHIPPING_RATE`  | A shipping rate id `shr_…` (physical goods)                 |

All of them are server-side only: never prefix them for the browser (`NEXT_PUBLIC_`, `VITE_`, `PUBLIC_`).

## Testing locally

Use Stripe's test mode keys. The [Stripe CLI](https://docs.stripe.com/stripe-cli) forwards events to your machine and prints the signing secret to use as `STRIPE_WEBHOOK_SECRET`:

```bash
stripe listen --forward-to localhost:3000/api/stripe/webhook
```

Pay with card `4242 4242 4242 4242`, any future date and any CVC. Then check the **Sales** list in the Studio and the `Stock` entries' quantities. Paying the same session twice can't happen, but `stripe events resend <event id>` sends a delivery again: it changes nothing.

## Running the store

- **Orders** are payments in the Stripe Dashboard (and its phone app), with the items, the customer's email and the shipping address. Refunds are made there.
- **Restocking**: edit the product's `Stock` entry and publish it.
- **Prices and products**: edit them in the Studio and publish. The next checkout uses them; sessions already open keep the price they were created with.
- **Shipping labels**: Stripe doesn't print them. Pirate Ship, Shippo and similar services take the address from the payment.

## Limits

- **Stock isn't held during checkout.** Two people can pay for the last item at about the same time, and two sales recorded at the same moment for the same SKU can both start from the same count. For a small store, refund the extra order. To hold stock, lower it when the session is created (with `expires_at`) and give it back on `checkout.session.expired`.
- **One currency per checkout**, and prices with cents: zero-decimal currencies such as JPY need `unit_amount` without the `* 100`.
- **Not included**: abandoned-cart emails, subscriptions (Checkout's `mode: "subscription"` works the same way, with recurring prices), customer accounts, and analytics beyond Stripe's own.
- Shopify, commercetools or Stripe product catalogs can instead stay where they are and be shown through [remote content](./REMOTE-CONTENT.md#presets).
