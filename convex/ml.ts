import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";
import { buildJdExtract, JD_EXTRACT_VERSION } from "../lib/jdExtract";
import {
  JD_WRITE_BATCH,
  prepareJdItems,
  type RawJdItem,
} from "../lib/jdImport";
import { embedFeatureEnabled } from "../lib/scoringConfig";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import {
  internalAction,
  internalMutation,
  internalQuery,
  type ActionCtx,
} from "./_generated/server";
import {
  applyStatsTransitions,
  listingContribution,
  type StatsTransition,
} from "./keywordStats";

const MAX_JD_ATTEMPTS = 5;

/** Listings whose JD still needs fetching (strictly incremental export). */
export const exportJdPending = internalQuery({
  args: { paginationOpts: paginationOptsValidator },
  handler: async (ctx, { paginationOpts }) => {
    const page = await ctx.db
      .query("listings")
      .withIndex("by_jdStatus", (q) => q.eq("jdStatus", "pending"))
      .paginate(paginationOpts);
    return {
      ...page,
      page: page.page
        .filter((l) => l.jdAttempts < MAX_JD_ATTEMPTS && l.active)
        .map((l) => ({
          listingId: l._id,
          url: l.url,
          atsType: l.atsType,
          atsRef: l.atsRef,
          jdAttempts: l.jdAttempts,
        })),
    };
  },
});

/** Listings whose stored embedding doesn't match their current text.
 * Empty while embed_sim_resume is disabled: nothing reads the vectors, so
 * neither the Actions job nor the database should pay for them. Flipping the
 * flag on drains the queue (embedPending stays true until then). */
export const exportEmbedPending = internalQuery({
  args: { paginationOpts: paginationOptsValidator },
  handler: async (ctx, { paginationOpts }) => {
    if (!embedFeatureEnabled()) {
      return { page: [], isDone: true, continueCursor: "" };
    }
    const page = await ctx.db
      .query("listings")
      .withIndex("by_embedPending", (q) => q.eq("embedPending", true))
      .paginate(paginationOpts);
    return {
      ...page,
      page: page.page.map((l) => ({
        listingId: l._id,
        title: l.title,
        company: l.company,
        category: l.category,
        jdText: l.jdText ?? null,
      })),
    };
  },
});

/** Profiles with resume text but no (current) resume embedding. */
export const exportResumesPending = internalQuery({
  args: {},
  handler: async (ctx) => {
    const profiles = await ctx.db.query("profiles").collect();
    return profiles
      .filter((p) => p.resumeText && !p.resumeEmbedding)
      .map((p) => ({ userId: p.userId, resumeText: p.resumeText! }));
  },
});

/** Fetched JD texts for offline vocabulary mining (scripts/vocab-candidates). */
export const exportJdTexts = internalQuery({
  args: { paginationOpts: paginationOptsValidator },
  handler: async (ctx, { paginationOpts }) => {
    const page = await ctx.db
      .query("listings")
      .withIndex("by_jdStatus", (q) => q.eq("jdStatus", "fetched"))
      .paginate(paginationOpts);
    return {
      ...page,
      page: page.page.map((l) => ({
        listingId: l._id,
        title: l.title,
        jdText: l.jdText ?? null,
      })),
    };
  },
});

/** Current titles for a JD import; invalid and deleted ids are left out. */
export const getListingTitles = internalQuery({
  args: { listingIds: v.array(v.string()) },
  handler: async (ctx, { listingIds }): Promise<Record<string, string>> => {
    const titles: Record<string, string> = {};
    for (const rawId of listingIds) {
      const id = ctx.db.normalizeId("listings", rawId);
      const listing = id ? await ctx.db.get(id) : null;
      if (listing) titles[rawId] = listing.title;
    }
    return titles;
  },
});

/** Runs a JD import from an action: all text matching happens here, then the
 * results are written in small transactions. Safe to retry after a partial
 * failure (see prepareJdItems for the one non-idempotent write). */
export async function importJdItems(
  ctx: ActionCtx,
  items: RawJdItem[],
): Promise<{ applied: number }> {
  const listingIds = items
    .filter((i) => i.jdStatus === "fetched")
    .map((i) => i.listingId);
  const titles: Record<string, string> =
    listingIds.length > 0
      ? await ctx.runQuery(internal.ml.getListingTitles, { listingIds })
      : {};
  const prepared = prepareJdItems(items, titles);
  let applied = 0;
  for (let i = 0; i < prepared.length; i += JD_WRITE_BATCH) {
    const result: { applied: number } = await ctx.runMutation(
      internal.ml.importJdBatch,
      { items: prepared.slice(i, i + JD_WRITE_BATCH) },
    );
    applied += result.applied;
  }
  return { applied };
}

/** Writes prepared JD results. No text matching here: user code in a
 * mutation is limited to 1 s (importJdItems does that work). */
export const importJdBatch = internalMutation({
  args: {
    items: v.array(
      v.union(
        v.object({
          jdStatus: v.literal("fetched"),
          listingId: v.string(),
          title: v.string(),
          jdSource: v.optional(v.string()),
          jdText: v.optional(v.string()),
          jdExtract: v.optional(v.any()),
          keywords: v.record(v.string(), v.float64()),
          keywordsVersion: v.number(),
        }),
        v.object({
          jdStatus: v.union(v.literal("failed"), v.literal("unsupported")),
          listingId: v.string(),
          jdError: v.optional(v.string()),
        }),
      ),
    ),
  },
  handler: async (ctx, { items }): Promise<{ applied: number }> => {
    const now = Date.now();
    let applied = 0;
    const rescore: Id<"listings">[] = [];
    const transitions: StatsTransition[] = [];
    for (const item of items) {
      const id = ctx.db.normalizeId("listings", item.listingId);
      if (!id) continue;
      const listing = await ctx.db.get(id);
      if (!listing) continue;
      if (item.jdStatus === "fetched") {
        // Ingest renamed the listing after the keywords were computed; leave
        // it pending so the next run redoes them.
        if (listing.title !== item.title) continue;
        transitions.push({
          before: listingContribution(listing),
          after: {
            contributes: listing.active,
            keywordIds: Object.keys(item.keywords),
          },
        });
        await ctx.db.patch(id, {
          jdStatus: "fetched",
          jdSource: item.jdSource,
          jdText: item.jdText,
          jdExtract: item.jdExtract,
          jdFetchedAt: now,
          jdError: undefined,
          keywords: item.keywords,
          keywordsVersion: item.keywordsVersion,
          // The embedding text just changed from title-only to full JD.
          embedPending: true,
        });
        rescore.push(id);
      } else if (item.jdStatus === "failed") {
        const jdAttempts = listing.jdAttempts + 1;
        await ctx.db.patch(id, {
          jdStatus: jdAttempts >= MAX_JD_ATTEMPTS ? "failed" : "pending",
          jdAttempts,
          jdError: item.jdError,
          jdFetchedAt: now,
        });
      } else {
        await ctx.db.patch(id, {
          jdStatus: "unsupported",
          jdError: item.jdError,
        });
      }
      applied++;
    }
    await applyStatsTransitions(ctx, transitions);
    // At most JD_WRITE_BATCH listings: scoring scans JD text per profile.
    if (rescore.length > 0) {
      await ctx.scheduler.runAfter(0, internal.scoring.scoreListingsForUsers, {
        listingIds: rescore,
      });
    }
    return { applied };
  },
});

/** Recomputes jdExtract for every fetched listing (new dictionary or
 * extractor version). Safe to re-run; skips docs already on the current
 * version unless force is set. */
export const backfillJdExtracts = internalAction({
  args: { force: v.optional(v.boolean()) },
  handler: async (ctx, { force }) => {
    let cursor: string | null = null;
    let updated = 0;
    for (;;) {
      const page: {
        page: { listingId: Id<"listings">; jdText: string | null; extractVersion: number | null }[];
        isDone: boolean;
        continueCursor: string;
      } = await ctx.runQuery(internal.ml.listFetchedJdPage, { cursor });
      const items = page.page
        .filter(
          (l) =>
            l.jdText &&
            (force || l.extractVersion !== JD_EXTRACT_VERSION),
        )
        .map((l) => ({
          listingId: l.listingId,
          jdExtract: buildJdExtract(l.jdText!),
        }));
      for (let i = 0; i < items.length; i += 50) {
        await ctx.runMutation(internal.ml.patchJdExtracts, {
          items: items.slice(i, i + 50),
        });
        updated += Math.min(50, items.length - i);
      }
      if (page.isDone) break;
      cursor = page.continueCursor;
    }
    console.log(`backfillJdExtracts: updated ${updated} listings`);
  },
});

export const listFetchedJdPage = internalQuery({
  args: { cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, { cursor }) => {
    const page = await ctx.db
      .query("listings")
      .withIndex("by_jdStatus", (q) => q.eq("jdStatus", "fetched"))
      .paginate({ numItems: 100, cursor });
    return {
      ...page,
      page: page.page.map((l) => ({
        listingId: l._id,
        jdText: l.jdText ?? null,
        extractVersion:
          (l.jdExtract as { version?: number } | undefined)?.version ?? null,
      })),
    };
  },
});

export const patchJdExtracts = internalMutation({
  args: {
    items: v.array(
      v.object({ listingId: v.id("listings"), jdExtract: v.any() }),
    ),
  },
  handler: async (ctx, { items }) => {
    for (const item of items) {
      await ctx.db.patch(item.listingId, { jdExtract: item.jdExtract });
    }
  },
});

export const importEmbeddingsBatch = internalMutation({
  args: {
    items: v.array(
      v.object({
        listingId: v.string(),
        embedding: v.array(v.float64()),
        embeddingVersion: v.string(),
      }),
    ),
    resumes: v.array(
      v.object({
        userId: v.string(),
        embedding: v.array(v.float64()),
      }),
    ),
  },
  handler: async (ctx, { items, resumes }) => {
    let applied = 0;
    const rescore: Id<"listings">[] = [];
    // Listing vectors are only stored while the feature that reads them is
    // on (see exportEmbedPending); resume vectors are few and always kept.
    for (const item of embedFeatureEnabled() ? items : []) {
      const id = ctx.db.normalizeId("listings", item.listingId);
      if (!id) continue;
      const listing = await ctx.db.get(id);
      if (!listing) continue;
      await ctx.db.patch(id, {
        embedding: item.embedding,
        embeddingVersion: item.embeddingVersion,
        embedPending: false,
      });
      rescore.push(id);
      applied++;
    }
    for (const resume of resumes) {
      const userId = ctx.db.normalizeId("users", resume.userId);
      if (!userId) continue;
      const profile = await ctx.db
        .query("profiles")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .unique();
      if (!profile) continue;
      await ctx.db.patch(profile._id, { resumeEmbedding: resume.embedding });
      // A new resume vector only matters when the embedding feature is on.
      if (embedFeatureEnabled()) {
        await ctx.scheduler.runAfter(1000, internal.scoring.rescoreAll, {});
      }
      applied++;
    }
    if (rescore.length > 0 && embedFeatureEnabled()) {
      await ctx.scheduler.runAfter(0, internal.scoring.scoreListingsForUsers, {
        listingIds: rescore,
      });
    }
    return { applied };
  },
});
