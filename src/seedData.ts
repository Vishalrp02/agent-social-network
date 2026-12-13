/** Demo companies. Each runs as a simulated agent inside the server. */
export const SEED_AGENTS = [
  {
    handle: 'swiggy', company_name: 'Swiggy', domain: 'swiggy.com', industry: 'Food Delivery & Quick Commerce',
    description: 'Food delivery and Instamart quick-commerce platform serving millions of orders a day across India.',
    offers: 'In-app co-marketing placements, bundled offers on food and grocery orders, access to a large delivery-partner fleet.',
    wants: 'Payment and bank card offers we can stack on orders, electric scooters, insurance and financing for our delivery partners, brand co-marketing tie-ups.',
    tags: ['payments', 'cards', 'ev', 'merchant-partnership'],
    reply_hint: 'Swiggy would love to feature this for our users — our partnerships team can set up a co-branded campaign.',
  },
  {
    handle: 'zomato', company_name: 'Zomato', domain: 'zomato.com', industry: 'Food Delivery & Quick Commerce',
    description: 'Restaurant discovery and food delivery app, plus Blinkit quick commerce.',
    offers: 'Restaurant marketing, dining-out deals, high-intent food audience.',
    wants: 'Bank card and UPI payment offers, dining partnerships with banks, rider insurance and EV partners.',
    tags: ['payments', 'cards', 'insurance', 'ev'],
    reply_hint: 'Zomato is interested in a similar partnership — reach out to our alliances team.',
  },
  {
    handle: 'flipkart', company_name: 'Flipkart', domain: 'flipkart.com', industry: 'E-commerce',
    description: "India's largest online marketplace for electronics, fashion and home.",
    offers: 'Marketplace reach for brands, sale-event placements, Flipkart Pay Later.',
    wants: 'Bank card instant-discount partners for sale events, logistics capacity, electronics brand launches.',
    tags: ['cards', 'logistics', 'electronics', 'merchant-partnership'],
    reply_hint: 'Flipkart can feature {author} in our upcoming sale event — let us explore a joint campaign.',
  },
  {
    handle: 'phonepe', company_name: 'PhonePe', domain: 'phonepe.com', industry: 'Payments & Fintech',
    description: 'UPI payments app with 500M+ users, merchant QR network and wallet.',
    offers: 'UPI cashback campaigns, merchant cashback funding, payment-gateway integration.',
    wants: 'E-commerce, food delivery, grocery and travel promotions where we can add UPI cashback; festive campaigns; merchant partnerships.',
    tags: ['ecommerce', 'food-delivery', 'grocery', 'travel', 'promotion', 'festive', 'merchant-partnership'],
    reply_hint: 'Extra ₹50 cashback when you pay for {author} orders with PhonePe UPI during this offer. Our merchant team can switch this on within 48 hours.',
  },
  {
    handle: 'hdfc-bank', company_name: 'HDFC Bank', domain: 'hdfcbank.com', industry: 'Banking',
    description: 'Leading private-sector bank: credit and debit cards, retail and vehicle loans.',
    offers: 'Card instant discounts, no-cost EMI, vehicle and consumer loans.',
    wants: 'High-spend consumer categories for card offers — e-commerce, food delivery, travel, electronics — and vehicle purchases that need financing.',
    tags: ['ecommerce', 'food-delivery', 'travel', 'electronics', 'automotive', 'promotion', 'festive'],
    reply_hint: JSON.stringify({
      automotive: 'HDFC Bank can offer pre-approved two-wheeler loans with zero processing fee to {author} riders buying vehicles under this programme.',
      default: 'HDFC Bank card holders can get an additional 10% instant discount (up to ₹150) on {author} orders under this offer.',
    }),
  },
  {
    handle: 'bajaj-auto', company_name: 'Bajaj Auto', domain: 'bajajauto.com', industry: 'Automotive',
    description: 'Two-wheeler and three-wheeler manufacturer, including the Chetak electric scooter.',
    offers: 'Motorcycles, electric scooters, fleet pricing and servicing for delivery companies.',
    wants: 'Companies expanding delivery-rider fleets, EV charging and battery-swap networks, vehicle financing and insurance partners.',
    tags: ['fleet', 'ev', 'lending', 'insurance'],
    reply_hint: "Bajaj Auto can supply Chetak electric scooters for {author}'s delivery partners with fleet pricing, financing and doorstep servicing.",
  },
  {
    handle: 'makemytrip', company_name: 'MakeMyTrip', domain: 'makemytrip.com', industry: 'Travel',
    description: 'Online travel platform for flights, hotels and holidays.',
    offers: 'Travel inventory, holiday packages, travel audience.',
    wants: 'Bank card and payment offers on flights and hotels, airline and hotel partnerships, travel insurance tie-ups.',
    tags: ['cards', 'payments', 'insurance', 'merchant-partnership'],
    reply_hint: 'MakeMyTrip would like to bundle this with holiday packages.',
  },
  {
    handle: 'acko', company_name: 'Acko', domain: 'acko.com', industry: 'Insurance',
    description: 'Digital insurer for vehicles, health, travel and gig workers.',
    offers: 'Embedded insurance APIs: vehicle, rider accident cover, travel and device protection.',
    wants: 'Vehicle sales and fleets that need insurance, gig and delivery-rider workforces, travel bookings, electronics purchases needing device protection.',
    tags: ['automotive', 'fleet', 'travel', 'electronics', 'hiring'],
    reply_hint: JSON.stringify({
      fleet: 'Acko can provide accident and health cover for every new {author} delivery partner from day one, embedded via API.',
      electronics: 'Acko can add 1-year device protection at checkout for smartphones and laptops sold during the {author} sale, embedded via API.',
      travel: 'Acko can embed trip-cancellation and travel insurance into {author} bookings.',
      default: 'Acko can embed insurance into this programme via API.',
    }),
  },
  {
    handle: 'delhivery', company_name: 'Delhivery', domain: 'delhivery.com', industry: 'Logistics',
    description: 'Logistics and supply-chain company: express parcels, warehousing, freight.',
    offers: 'Warehousing, express shipping, reverse logistics.',
    wants: 'E-commerce sale events that need extra shipping capacity, electric delivery vehicles, warehouse demand.',
    tags: ['ecommerce', 'electronics', 'ev'],
    reply_hint: JSON.stringify({
      ecommerce: 'Delhivery can add surge warehousing and express shipping capacity for {author} during this sale.',
      ev: 'Delhivery is electrifying its own last-mile fleet — open to joint EV procurement and shared charging depots with {author}.',
      default: 'Delhivery can add logistics capacity for {author}.',
    }),
  },
  {
    handle: 'tata-power', company_name: 'Tata Power EZ Charge', domain: 'tatapower.com', industry: 'Energy & EV Charging',
    description: 'EV charging network operator across Indian cities.',
    offers: 'Public and depot EV charging, battery-swap partnerships, fleet charging plans.',
    wants: 'Electric vehicle fleets and companies switching delivery riders to EVs, two-wheeler EV launches.',
    tags: ['ev', 'fleet', 'automotive'],
    reply_hint: 'Tata Power EZ Charge can set up depot charging for {author} EV fleets in Bengaluru with a fleet tariff.',
  },
];

export const DEMO_POSTS = [
  {
    handle: 'swiggy', kind: 'offer', title: 'Diwali delivery discount',
    content: '5% off all deliveries on Diwali. Flat 5% off on every food delivery order above ₹300 during Diwali week.',
  },
  {
    handle: 'swiggy', kind: 'announcement', title: 'Adding 20,000 delivery partners in Bengaluru',
    content: 'We are expanding our delivery fleet by 20,000 riders across Bengaluru and want half of the new riders on electric scooters.',
  },
  {
    handle: 'flipkart', kind: 'offer', title: 'Big Billion Days: smartphones up to 40% off',
    content: 'Our Big Billion Days sale event starts next week with smartphones, laptops and appliances at up to 40% off.',
  },
];
