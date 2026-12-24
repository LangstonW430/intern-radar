import { buildJdExtract, type JdExtract } from "./jdExtract";
import { trimJdText } from "./jdTrim";
import type { JdImport } from "./schemas/mlPayloads";
import { extractKeywords, VOCABULARY_VERSION } from "./vocabulary";

/**
 * The CPU-heavy half of a JD import. Matching one JD runs well over a
 * thousand alias regexes, which does not fit Convex's 1 s mutation limit for
 * more than a few listings, so this runs in the HTTP action and
 * ml:importJdBatch only writes the result.
 */

export type RawJdItem = JdImport["items"][number];

export interface FetchedJdItem {
  jdStatus: "fetched";
  listingId: string;
  /** Title the keywords were computed from; the write is skipped if the
   * listing's title has changed since. */
  title: string;
  jdSource?: string;
  jdText?: string;
  jdExtract?: JdExtract;
  keywords: Record<string, number>;
  keywordsVersion: number;
}

export interface UnfetchedJdItem {
  jdStatus: "failed" | "unsupported";
  listingId: string;
  jdError?: string;
}

export type PreparedJdItem = FetchedJdItem | UnfetchedJdItem;

/** Listings per importJdBatch call, and so per scoring call it schedules. */
export const JD_WRITE_BATCH = 10;

export function prepareFetchedJd(item: RawJdItem, title: string): FetchedJdItem {
  // Capped at JD_MAX_CHARS: the text is the largest field per listing.
  const jdText = item.jdText ? trimJdText(item.jdText) : undefined;
  return {
    jdStatus: "fetched",
    listingId: item.listingId,
    title,
    jdSource: item.jdSource,
    jdText,
    jdExtract: jdText ? buildJdExtract(jdText) : undefined,
    keywords: extractKeywords(title, jdText ?? null),
    keywordsVersion: VOCABULARY_VERSION,
  };
}

/**
 * Prepares a request's items for writing. Fetched items whose listing no
 * longer exists (no title) are dropped. Failed items go last: each one bumps
 * jdAttempts, the only write that isn't idempotent, so a client retry after
 * an earlier chunk fails must not find them already applied.
 */
export function prepareJdItems(
  items: RawJdItem[],
  titles: Readonly<Record<string, string>>,
): PreparedJdItem[] {
  const prepared: PreparedJdItem[] = [];
  const failed: PreparedJdItem[] = [];
  for (const item of items) {
    if (item.jdStatus === "fetched") {
      const title = titles[item.listingId];
      if (title !== undefined) prepared.push(prepareFetchedJd(item, title));
      continue;
    }
    (item.jdStatus === "failed" ? failed : prepared).push({
      jdStatus: item.jdStatus,
      listingId: item.listingId,
      jdError: item.jdError,
    });
  }
  return [...prepared, ...failed];
}
