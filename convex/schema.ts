import { authTables } from "@convex-dev/auth/server";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export const strengthValidator = v.union(
  v.literal("hard"),
  v.literal("strong"),
  v.literal("soft"),
  v.literal("ignore"),
);

export const interestValidator = v.object({
  keyword: v.string(),
  tag: v.union(v.literal("want"), v.literal("avoid")),
  strength: strengthValidator,
});

export const preferenceValidator = v.union(
  v.object({
    type: v.literal("location"),
    value: v.object({
      places: v.array(v.string()),
      radiusMiles: v.optional(v.number()),
    }),
    strength: strengthValidator,
  }),
  v.object({
    type: v.literal("workMode"),
    value: v.array(v.string()),
    strength: strengthValidator,
  }),
  v.object({
    type: v.literal("roleCategory"),
    value: v.array(v.string()),
    strength: strengthValidator,
  }),
  v.object({
    type: v.literal("sponsorship"),
    value: v.string(),
    strength: strengthValidator,
  }),
  v.object({
    type: v.literal("classYear"),
    value: v.literal("exclude_mismatched"),
    strength: strengthValidator,
  }),
  v.object({
    type: v.literal("degreeLevel"),
    value: v.literal("exclude_mismatched"),
    strength: strengthValidator,
  }),
  v.object({
    type: v.literal("excludeCompanies"),
    value: v.array(v.string()),
    strength: strengthValidator,
  }),
);

// Per-user keyword weights (lib/keywordWeights): initial is the anchor from
// interests or a direct edit; learning moves weight and decays toward it.
export const keywordWeightsValidator = v.record(
  v.string(),
  v.object({
    weight: v.float64(),
    initial: v.float64(),
    source: v.union(v.literal("user"), v.literal("learned")),
    sightings: v.float64(),
  }),
);

export const listingFieldsValidator = {
  sourceId: v.string(),
  company: v.string(),
  title: v.string(),
  category: v.string(),
  categoryRaw: v.string(),
  locations: v.array(v.string()),
  geo: v.optional(
    v.array(v.object({ lat: v.float64(), lon: v.float64(), name: v.string() })),
  ),
  remoteType: v.string(),
  sponsorship: v.string(),
  degrees: v.array(v.string()),
  url: v.string(),
  atsType: v.string(),
  atsRef: v.object({
    account: v.optional(v.string()),
    jobId: v.optional(v.string()),
  }),
  datePosted: v.number(),
  dateUpdated: v.number(),
  active: v.boolean(),
  contentHash: v.string(),
};

export default defineSchema({
  ...authTables,

  listings: defineTable({
    ...listingFieldsValidator,
    // Legacy copy of the feed record; no longer written (the normalized
    // fields cover it) and cleared by migrate:shrinkListings.
    raw: v.optional(v.any()),
    // Set when the feed drops the listing; cleared if it reappears.
    deactivatedAt: v.optional(v.number()),
    // Set by prune:pruneInactive once the heavy fields (jdText, jdExtract,
    // embedding) were stripped and the listing's matches deleted.
    prunedAt: v.optional(v.number()),
    jdStatus: v.union(
      v.literal("pending"),
      v.literal("fetched"),
      v.literal("failed"),
      v.literal("unsupported"),
    ),
    jdSource: v.optional(v.string()),
    jdText: v.optional(v.string()),
    // Rule-based extraction (lib/jdExtract): sections, skills, facts.
    // Shaped by JD_EXTRACT_VERSION; recomputed by ml:backfillJdExtracts.
    jdExtract: v.optional(v.any()),
    jdFetchedAt: v.optional(v.number()),
    jdError: v.optional(v.string()),
    jdAttempts: v.number(),
    ingestedAt: v.number(),
    embedPending: v.boolean(),
    // Only stored while embed_sim_resume is enabled in shared/scoring.json;
    // otherwise the vector would cost ~3 KB per listing for nothing.
    embedding: v.optional(v.array(v.float64())),
    embeddingVersion: v.optional(v.string()),
    // Vocabulary keyword id → position weight (lib/vocabulary extractKeywords).
    // Shaped by the vocabulary version; recomputed by migrate:backfillListingKeywords.
    keywords: v.optional(v.record(v.string(), v.float64())),
    keywordsVersion: v.optional(v.number()),
  })
    .index("by_sourceId", ["sourceId"])
    .index("by_active", ["active"])
    .index("by_jdStatus", ["jdStatus"])
    .index("by_embedPending", ["embedPending"])
    .index("by_active_pruned", ["active", "prunedAt"]),

  // Compact sourceId → contentHash map so hourly diffs never read full
  // listing documents (bandwidth budget in PLAN.md A5).
  ingestIndex: defineTable({
    chunk: v.number(),
    entries: v.array(
      v.object({ sourceId: v.string(), contentHash: v.string() }),
    ),
  }).index("by_chunk", ["chunk"]),

  // Single-document table: document frequency per vocabulary keyword over
  // active listings with a fetched JD, updated incrementally on JD import,
  // re-ingest, and deactivation. Read once per scoring batch for IDF.
  keywordStats: defineTable({
    totalWithJd: v.number(),
    df: v.record(v.string(), v.float64()),
  }),

  ingestState: defineTable({
    lastCommitSha: v.optional(v.string()),
    lastRunAt: v.optional(v.number()),
    lastError: v.optional(v.string()),
    lastNewCount: v.optional(v.number()),
    lastMalformedCount: v.optional(v.number()),
  }),

  matches: defineTable({
    userId: v.id("users"),
    listingId: v.id("listings"),
    droppedBy: v.union(v.string(), v.null()),
    // Structural feature values exactly as scored.
    features: v.record(v.string(), v.float64()),
    rawScore: v.number(),
    score: v.number(), // rawScore × NO_JD_PENALTY (no JD) × agePenalty
    // Inputs to the post-model multipliers, copied from the listing so the
    // weekly re-aging (convex/aging.ts) never reads listing docs. Optional
    // only for matches scored before they existed.
    datePosted: v.optional(v.number()),
    hasJd: v.optional(v.boolean()),
    // Legacy (trained-model era); dropped as matches are re-scored.
    modelVersion: v.optional(v.number()),
    // Why this score: contributions sum to the logit (lib/keywordScore).
    breakdown: v.optional(
      v.object({
        bias: v.float64(),
        keywords: v.array(
          v.object({
            id: v.string(),
            weight: v.float64(),
            idf: v.float64(),
            position: v.float64(),
            contribution: v.float64(),
          }),
        ),
        keywordOther: v.float64(),
        structural: v.array(
          v.object({
            name: v.string(),
            value: v.float64(),
            weight: v.float64(),
            contribution: v.float64(),
          }),
        ),
      }),
    ),
    exploration: v.boolean(),
    sentAt: v.optional(v.number()),
    createdAt: v.number(),
  })
    .index("by_user_listing", ["userId", "listingId"])
    .index("by_user_score", ["userId", "score"])
    .index("by_user_sent", ["userId", "sentAt"])
    .index("by_user_created", ["userId", "createdAt"])
    .index("by_datePosted", ["datePosted"]),

  feedback: defineTable({
    userId: v.id("users"),
    listingId: v.id("listings"),
    kind: v.union(
      v.literal("applied"),
      v.literal("thumbs_up"),
      v.literal("thumbs_down"),
      v.literal("good_suggestion"),
      v.literal("bad_suggestion"),
    ),
    source: v.union(v.literal("web"), v.literal("email")),
    createdAt: v.number(),
  })
    .index("by_user_listing", ["userId", "listingId"])
    .index("by_user", ["userId"])
    .index("by_createdAt", ["createdAt"]),

  labels: defineTable({
    userId: v.id("users"),
    listingId: v.id("listings"),
    label: v.union(v.literal("good"), v.literal("bad")),
    reason: v.string(),
    reviewed: v.boolean(),
    split: v.union(v.literal("train"), v.literal("eval")),
    hadJd: v.boolean(),
    createdAt: v.number(),
  })
    .index("by_user", ["userId"])
    .index("by_split", ["split"]),

  profiles: defineTable({
    userId: v.id("users"),
    email: v.string(),
    gradDate: v.string(), // YYYY-MM
    classYear: v.string(),
    degreeLevel: v.string(),
    preferences: v.array(preferenceValidator),
    // User-editable skill chips (prefilled from the resume, merged, never
    // silently overwritten) and want/avoid interest keywords.
    skills: v.optional(v.array(v.string())),
    interests: v.optional(v.array(interestValidator)),
    keywordWeights: v.optional(keywordWeightsValidator),
    resumeText: v.optional(v.string()),
    resumeEmbedding: v.optional(v.array(v.float64())),
    threshold: v.number(),
    frequency: v.union(
      v.literal("instant"),
      v.literal("daily"),
      v.literal("weekly"),
    ),
    wildcards: v.number(),
    // undefined means subscribed (default-on for existing profiles)
    subscribed: v.optional(v.boolean()),
    lastDigestAt: v.optional(v.number()),
  }).index("by_userId", ["userId"]),

  // Fixed-window counters guarding the shared Resend 100/day budget.
  rateLimits: defineTable({
    key: v.string(), // "otp:email:<email>" | "otp:ip:<ip>" | "otp:global"
    windowStart: v.number(),
    count: v.number(),
  }).index("by_key", ["key"]),

  // Single-use permits created by the gated /auth/request-code endpoint;
  // the OTP provider refuses to send without one, closing direct-signIn abuse.
  authPermits: defineTable({
    email: v.string(),
    expiresAt: v.number(),
  }).index("by_email", ["email"]),
});
