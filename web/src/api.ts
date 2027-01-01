// The only module that talks to the server (docs/api.md). Keep it typed and boring.

export type Status = 'unread' | 'reading' | 'read' | 'understood' | 'too_hard';
export type Level = 'known' | 'partial';
export type Axis = 'diff_conceptual' | 'diff_linguistic' | 'teachability' | 'research_orientation';

export interface Meta {
  schema_required: number; db_user_version: number; items: number; concepts: number; concept_edges: number;
  subfields: string[]; genres: string[];
}
export interface ItemNode {
  id: number; slug: string; title: string; year: number | null; genre: string | null; subfield: string | null; cluster: string | null;
  rank_conceptual: number; rank_teachability: number; rank_linguistic: number; status: Status;
}
export interface ItemEdge { src: number; dst: number; kind: 'prereq' | 'similar'; weight: number; flagged: boolean }
export interface ItemGraph { nodes: ItemNode[]; edges: ItemEdge[] }
export interface ConceptNode { id: number; name: string; n_items: number; difficulty: number; level: Level | null; wikidata_id: string | null; subfield: string | null; cluster: string | null; aliases: string[] }
export interface ConceptEdge { src: number; dst: number; confidence: number; sources: string; flagged: boolean }
export interface ConceptGraph { nodes: ConceptNode[]; edges: ConceptEdge[] }

export interface Score { value: number | null; why: string | null; rank: number | null; override: number | null }
export interface ConceptRef { id: number; name: string; salience?: number; evidence?: string; level: Level | null }
export interface Neighbour { id: number; title: string; weight: number; flagged?: boolean }
export interface ItemDetail {
  id: number; slug: string; title: string; authors: string[]; year: number | null; venue: string | null;
  url: string | null; doi: string | null; arxiv: string | null; genre: string | null; summary: string | null;
  abstract: string | null; pages: number | null; has_pdf: boolean; has_text: boolean;
  scores: Record<Axis, Score>;
  topics: { topic: string; subfield: string; field: string; score: number; primary: boolean }[];
  concepts: { introduces: ConceptRef[]; uses: ConceptRef[]; assumes: ConceptRef[] };
  before: Neighbour[]; after: Neighbour[]; similar: Neighbour[];
  state: { status: Status; note: string | null; updated_at: string | null };
}
export interface ConceptDetail {
  id: number; name: string; aliases: string[]; definition: string | null; wikidata_id: string | null;
  wikipedia_url: string | null; level: Level | null;
  items: { introduces: { id: number; title: string }[]; uses: { id: number; title: string }[]; assumes: { id: number; title: string }[] };
  prereqs: { id: number; name: string; confidence: number; flagged: boolean }[];
  dependants: { id: number; name: string; confidence: number; flagged: boolean }[];
}
export interface Pick {
  item: { id: number; title: string; year: number | null; genre: string | null; rank_conceptual: number; rank_teachability: number; status: Status };
  score: number; readiness: number; novelty: number; fit: number;
  why: { assumes: { id: number; name: string; level: 'known' | 'partial' | 'unknown' }[]; introduces: { id: number; name: string }[]; reason: string };
}
export interface Next { level: number; picks: Pick[] }
export interface ReviewCard {
  kind: 'prereq' | 'merge'; a: { id: number; name: string }; b: { id: number; name: string }; stratum: string;
  pipeline: boolean; reviewer: boolean; note: string | null;
  current: 'solid' | 'flagged' | 'absent' | 'merged' | 'apart'; owner: boolean | null;
}

/** Errors the UI may show: the message is human copy, never a raw exception or URL. `detail` is for the console. */
export class ApiError extends Error {
  constructor(public kind: 'network' | 'notfound' | 'bad' | 'server', public detail = '', public status = 0) {
    super(COPY[kind]);
  }
}
const COPY = {
  network: "Can't reach the reading server. Check your connection and try again.",
  notfound: "That isn't in your library.",
  bad: "The server didn't accept that. Please try again.",
  server: 'The reading server hit a problem. Try again in a moment.',
};
/** Text safe to show for any thrown value. */
export function errText(e: unknown): string {
  if (e instanceof ApiError) return e.message;
  if (e instanceof TypeError) return COPY.network;
  return 'Something went wrong. Try again.';
}

async function req<T>(url: string, init?: RequestInit): Promise<T> {
  let r: Response;
  try { r = await fetch(url, init); } catch (e) { throw new ApiError('network', String(e)); }
  if (!r.ok) {
    let detail = r.statusText;
    try { detail = (await r.json()).error ?? detail; } catch { /* not json */ }
    console.warn(`api ${r.status} ${url}: ${detail}`);
    throw new ApiError(r.status === 404 ? 'notfound' : r.status >= 500 ? 'server' : 'bad', detail, r.status);
  }
  return r.json() as Promise<T>;
}
const post = <T>(url: string, body: unknown) =>
  req<T>(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

export const getMeta = () => req<Meta>('/api/meta');
export const getItemGraph = () => req<ItemGraph>('/api/graph/items');
export const getConceptGraph = () => req<ConceptGraph>('/api/graph/concepts');
export const getItem = (id: number) => req<ItemDetail>(`/api/items/${id}`);
export const getConcept = (id: number) => req<ConceptDetail>(`/api/concepts/${id}`);
export const getNext = (limit = 8, subfield?: string) =>
  req<Next>(`/api/next?limit=${limit}${subfield ? `&subfield=${encodeURIComponent(subfield)}` : ''}`);
export const getReviewQueue = () => req<{ items: ReviewCard[] }>('/api/review-queue');
export const pdfUrl = (id: number) => `/api/items/${id}/pdf`;
export async function getItemText(id: number): Promise<string> {
  let r: Response;
  try { r = await fetch(`/api/items/${id}/text`); } catch (e) { throw new ApiError('network', String(e)); }
  if (!r.ok) throw new ApiError(r.status === 404 ? 'notfound' : 'server', r.statusText, r.status);
  return r.text();
}
export const setState = (id: number, status: Status, note?: string) =>
  post<{ item_id: number; status: Status; knowledge: { known: number; partial: number } }>(`/api/items/${id}/state`, { status, note });
export const setOverride = (id: number, axis: Axis, value: number | null) =>
  post<ItemDetail['scores']>(`/api/items/${id}/override`, { axis, value });
export const judgePrereq = (src_id: number, dst_id: number, correct: boolean) =>
  post<{ applied: boolean }>('/api/judgements/prereq', { src_id, dst_id, correct });
export const judgeMerge = (a_id: number, b_id: number, same: boolean) =>
  post<{ same: boolean }>('/api/judgements/merge', { a_id, b_id, same });
