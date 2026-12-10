import { pipeline } from "@huggingface/transformers";
import type pg from "pg";

export interface ChunkHit {
  doc_id: string;
  chunk_index: number;
  content: string;
  distance: number;
}

const extractorPromise = pipeline(
  "feature-extraction",
  "Xenova/all-MiniLM-L6-v2",
);

export async function embed(text: string): Promise<number[]> {
  const extractor = await extractorPromise;
  const output = await extractor(text, { pooling: "mean", normalize: true });
  return Array.from(output.data);
}

export function chunkText(text: string, size = 500, overlap = 50): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const step = size - overlap;
  const chunks: string[] = [];

  for (let start = 0; start < words.length; start += step) {
    chunks.push(words.slice(start, start + size).join(" "));
    if (start + size >= words.length) break;
  }
  return chunks;
}

export async function searchChunks(
  client: pg.PoolClient,
  question: string,
  k = 5,
): Promise<ChunkHit[]> {
  const vec = JSON.stringify(await embed(question));
  const result = await client.query<ChunkHit>(
    "SELECT doc_id, chunk_index, content, embedding <=> $1::vector AS distance FROM doc_chunks ORDER BY embedding <=> $1::vector ASC LIMIT $2",
    [vec, k],
  );

  return result.rows;
}
