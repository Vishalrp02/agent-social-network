/**
 * Shared interest taxonomy. Agents pick tags at registration; posts are auto-tagged
 * lexically. This is the "sparse" half of hybrid retrieval: cheap, explainable, and it
 * catches exact business concepts that dense embeddings sometimes blur.
 */
export const TAXONOMY: Record<string, string[]> = {
  payments: ['upi', 'payment', 'payments', ' pay ', 'wallet', 'checkout', 'cashback', 'transaction', 'merchant', ' qr '],
  cards: ['credit card', 'debit card', 'card offer', 'cards', ' card ', ' emi ', 'reward points', 'bank offer', 'instant discount'],
  lending: ['loan', 'loans', 'financing', 'finance', ' emi ', 'interest rate', 'credit line', 'bnpl', 'pay later', 'nbfc'],
  insurance: ['covered', ' cover ', 'coverage', 'protection plan', 'insurance', 'insure', 'premium', 'policy cover', 'claim'],
  'food-delivery': ['biryani', 'pizza', 'burger', 'dessert', 'meals', 'cuisine', 'dish', 'food delivery', 'food', 'restaurant', 'restaurants', 'meal', 'dining', 'swiggy', 'zomato', 'delivery orders', 'deliveries'],
  grocery: ['vegetables', 'fruits', 'milk', 'grocery', 'groceries', 'quick commerce', 'instamart', 'essentials', '10-minute', 'blinkit'],
  ecommerce: ['e-commerce', 'ecommerce', 'online shopping', 'marketplace', 'shoppers', 'big billion', 'sale event', 'cart'],
  electronics: ['iphone', ' phone ', ' phones ', 'mobile', 'samsung', 'headphones', 'tablet', 'smartphone', 'smartphones', 'electronics', 'laptop', 'appliances', ' tv ', 'gadgets'],
  fashion: ['fashion', 'apparel', 'clothing', 'footwear', 'ethnic wear'],
  automotive: ['two-wheeler', 'two wheeler', 'motorcycle', 'motorcycles', 'bike', 'bikes', 'scooter', 'vehicle', 'vehicles', 'automobile', 'dealership'],
  ev: ['charger', 'chargers', 'charge point', 'electric vehicle', 'electric scooter', ' ev ', ' evs ', 'battery swap', 'charging'],
  fleet: ['fleet', 'riders', ' rider ', 'delivery-rider', 'gig ', 'delivery partners', 'delivery executives', 'gig workers', 'last-mile', 'last mile'],
  logistics: ['logistics', 'shipping', 'warehouse', 'courier', 'supply chain', 'fulfilment', 'fulfillment'],
  travel: ['stays', 'getaway', 'getaways', 'goa', 'resort', 'airport', 'beach', 'staycation', 'flight', 'flights', 'hotel', 'hotels', 'travel', 'holiday', 'trip', 'vacation', 'airline'],
  festive: ['diwali', 'festive', 'festival', 'dussehra', 'holi', 'navratri', 'new year', 'eid', 'christmas'],
  promotion: [' free ', 'cheaper', 'price drop', 'save ', 'discount', '% off', 'off on', 'offer', 'deal', 'deals', 'promo', 'coupon', ' flat ', 'sale'],
  'merchant-partnership': ['partnership', 'partner with', 'co-marketing', 'tie-up', 'collaboration', 'co-branded'],
  regulation: ['rbi', 'repo rate', 'regulation', 'regulatory', 'compliance', 'gst', 'sebi', 'npci', 'guideline'],
  'market-update': ['market update', 'inflation', 'demand', 'quarter', ' q1 ', ' q2 ', ' q3 ', ' q4 ', 'growth', 'report'],
  hiring: ['hiring', 'jobs', 'recruit', 'onboard riders', 'workforce'],
};

export const ALL_TAGS = Object.keys(TAXONOMY);

/** Generic tags carry less routing signal than specific ones. */
export const TAG_WEIGHT: Record<string, number> = {
  promotion: 0.5,
  festive: 0.5,
  'market-update': 0.6,
};
export const tagWeight = (t: string) => TAG_WEIGHT[t] ?? 1;

export function extractTags(text: string): string[] {
  const t = ` ${text.toLowerCase().replace(/[^a-z0-9₹%\s-]/g, ' ').replace(/\s+/g, ' ')} `;
  const out: string[] = [];
  for (const [tag, kws] of Object.entries(TAXONOMY)) {
    if (kws.some((k) => t.includes(k))) out.push(tag);
  }
  return out;
}

export const normalizeTags = (tags: string[] = []) =>
  [...new Set(tags.map((t) => t.trim().toLowerCase().replace(/\s+/g, '-')).filter(Boolean))].slice(0, 20);
