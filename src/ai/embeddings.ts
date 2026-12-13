import { config } from '../config.js';
import { extractTags } from './taxonomy.js';

/**
 * Embeddings provider.
 *  - local: sentence-transformers/all-MiniLM-L6-v2 running in-process via transformers.js.
 *    Free, no API key, ~25MB quantized model downloaded once from Hugging Face.
 *  - hash:  deterministic offline fallback (feature hashing + taxonomy concepts). Used
 *    for tests/CI or when the model can't be downloaded.
 */
const DIM = config.embedDim;
let extractor: any = null;
let mode: 'local' | 'hash' = config.embeddings;
let loading: Promise<void> | null = null;

async function loadLocal() {
  if (extractor || mode !== 'local') return;
  loading ??= (async () => {
    try {
      const { pipeline } = await import('@huggingface/transformers');
      extractor = await pipeline('feature-extraction', 'Xenova/all-MiniLM-L6-v2', { dtype: 'q8' });
      console.log('[embeddings] loaded all-MiniLM-L6-v2 (local)');
    } catch (err) {
      console.warn('[embeddings] could not load local model, falling back to hash embeddings:', (err as Error).message);
      mode = 'hash';
    }
  })();
  await loading;
}

export const embeddingMode = () => mode;

export async function embed(texts: string[]): Promise<number[][]> {
  await loadLocal();
  if (mode === 'local' && extractor) {
    const out = await extractor(texts, { pooling: 'mean', normalize: true });
    const data = out.data as Float32Array;
    return texts.map((_, i) => Array.from(data.slice(i * DIM, (i + 1) * DIM)));
  }
  return texts.map(hashEmbed);
}

export const embedOne = async (text: string) => (await embed([text]))[0];

// ---------- offline fallback ----------
function fnv(s: string) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}
const STOP = new Set('a an the and or of to in on for with by at is are be we our us you your from this that all as it its will can'.split(' '));

export function hashEmbed(text: string): number[] {
  const v = new Array(DIM).fill(0);
  const add = (tok: string, w: number) => {
    const h = fnv(tok);
    v[h % DIM] += (h & 1 ? 1 : -1) * w;
  };
  const words = text.toLowerCase().replace(/[^a-z0-9₹%\s-]/g, ' ').split(/\s+/).filter((w) => w && !STOP.has(w));
  words.forEach((w, i) => {
    add(w, 1);
    if (i) add(words[i - 1] + '_' + w, 0.5);
  });
  // Concept expansion: texts that share a business concept land near each other.
  for (const tag of extractTags(text)) add('__tag_' + tag, 4);
  const n = Math.hypot(...v) || 1;
  return v.map((x) => x / n);
}

export function cosine(a: number[] | null, b: number[] | null) {
  if (!a || !b) return 0;
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

export const parseVec = (v: unknown): number[] | null =>
  v == null ? null : Array.isArray(v) ? (v as number[]) : JSON.parse(String(v));
