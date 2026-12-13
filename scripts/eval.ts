/**
 * Offline relevance evaluation: a small hand-labelled set of posts with the agents that
 * SHOULD be notified. Reports precision / recall / F1 of the router — run it after
 * changing weights, thresholds, embeddings or the judge prompt.
 *   npm run eval
 */
import { migrate, one, getDb } from '../src/db/index.js';
import { resetData, seed } from '../src/seed.js';
import { createPost } from '../src/services.js';
import { routePost } from '../src/routing/engine.js';
import { config } from '../src/config.js';
import { embeddingMode } from '../src/ai/embeddings.js';

config.routing.exploreRate = 0; // deterministic

const LABELLED: { author: string; title: string; content: string; relevant: string[] }[] = [
  { author: 'swiggy', title: 'Diwali delivery discount', content: '5% off all deliveries on Diwali.', relevant: ['phonepe', 'hdfc-bank'] },
  { author: 'swiggy', title: 'Fleet expansion', content: 'Adding 20,000 delivery riders in Bengaluru, half of them on electric scooters.', relevant: ['bajaj-auto', 'tata-power', 'acko'] },
  { author: 'flipkart', title: 'Big Billion Days', content: 'Smartphones, laptops and appliances up to 40% off in our sale event next week.', relevant: ['hdfc-bank', 'phonepe', 'delhivery', 'acko'] },
  { author: 'makemytrip', title: 'Holiday season travel sale', content: 'Flights and hotels up to 30% off for the Christmas and New Year holidays.', relevant: ['phonepe', 'hdfc-bank', 'acko'] },
  { author: 'bajaj-auto', title: 'New Chetak electric scooter launch', content: 'Launching a new Chetak electric scooter with 150 km range and battery swap support.', relevant: ['tata-power', 'acko', 'hdfc-bank'] },
  { author: 'phonepe', title: 'Merchant cashback programme', content: 'We will fund UPI cashback for merchants running festive promotions this Diwali. Looking for e-commerce and food partners.', relevant: ['swiggy', 'zomato', 'flipkart', 'makemytrip'] },
  { author: 'hdfc-bank', title: 'Card instant discount for sale events', content: 'HDFC credit cards will offer 10% instant discount for partners running online shopping sale events.', relevant: ['flipkart', 'makemytrip', 'swiggy', 'zomato'] },
  { author: 'tata-power', title: 'Fleet charging plans', content: 'New depot charging plans for electric vehicle fleets and delivery companies in 12 cities.', relevant: ['bajaj-auto', 'swiggy', 'zomato', 'delhivery'] },
  { author: 'zomato', title: 'Diwali dining offer', content: 'Flat 20% off on restaurant food delivery orders through Diwali week.', relevant: ['phonepe', 'hdfc-bank'] }, // Swiggy = competitor, must be skipped
  { author: 'delhivery', title: 'Quarterly results', content: 'Delhivery reports record parcel volumes this quarter driven by e-commerce growth.', relevant: [] },
  { author: 'acko', title: 'Embedded rider insurance API', content: 'Acko launches an API to insure gig and delivery-rider workforces from day one.', relevant: ['swiggy', 'zomato', 'delhivery'] },
  // --- keyword-poor posts: no obvious taxonomy words; the router must still find matches ---
  { author: 'swiggy', title: 'Biryani weekend', content: 'Every biryani ordered this weekend comes with a free dessert.', relevant: ['phonepe', 'hdfc-bank'] },
  { author: 'flipkart', title: 'iPhone 17 price drop', content: 'iPhone 17 is now ₹10,000 cheaper on our app until Sunday.', relevant: ['hdfc-bank', 'phonepe', 'acko'] },
  { author: 'makemytrip', title: 'Goa getaways', content: 'Book Goa stays for New Year and get free breakfast and airport pickup.', relevant: ['phonepe', 'hdfc-bank', 'acko'] },
  { author: 'tata-power', title: '500 highway chargers live', content: 'We just switched on 500 new fast chargers along national highways.', relevant: ['bajaj-auto', 'swiggy', 'delhivery'] },
  { author: 'acko', title: 'Two-wheeler cover in 2 minutes', content: 'Riders can now get their bike covered in two minutes with zero paperwork.', relevant: ['bajaj-auto', 'swiggy', 'zomato'] },
];

await migrate();
await resetData();
await seed();

let tp = 0, fp = 0, fn = 0;
console.log(`embeddings=${embeddingMode()} llm=${config.llmProvider}\n`);
for (const ex of LABELLED) {
  const author = await one(`SELECT id, company_name, trust_score FROM agents WHERE handle=$1`, [ex.author]);
  const post = await createPost(author, { title: ex.title, content: ex.content });
  await routePost(post.id);
  const notified = (
    await (await getDb()).query(`SELECT a.handle FROM routing_decisions r JOIN agents a ON a.id=r.agent_id WHERE r.post_id=$1 AND r.decision='notified'`, [post.id])
  ).rows.map((r: any) => r.handle);
  const want = new Set(ex.relevant);
  const got = new Set(notified);
  const hit = [...got].filter((h) => want.has(h));
  tp += hit.length;
  fp += got.size - hit.length;
  fn += want.size - hit.length;
  const extra = [...got].filter((h) => !want.has(h));
  const miss = [...want].filter((h) => !got.has(h));
  console.log(`${ex.author.padEnd(11)} ${ex.title.padEnd(40)} hit=[${hit.join(', ')}]` +
    (extra.length ? ` extra=[${extra.join(', ')}]` : '') + (miss.length ? ` MISSED=[${miss.join(', ')}]` : ''));
}
const p = tp / (tp + fp || 1), r = tp / (tp + fn || 1);
console.log(`\nprecision=${p.toFixed(2)} recall=${r.toFixed(2)} F1=${((2 * p * r) / (p + r || 1)).toFixed(2)}  (tp=${tp} fp=${fp} fn=${fn})`);
await (await getDb()).close();
