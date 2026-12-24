import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();

crons.interval(
  "ingest simplify listings",
  { hours: 1 },
  internal.ingest.run,
  {},
);

// Hourly tick; each profile's frequency window (instant/daily/weekly)
// decides whether anything actually sends.
crons.hourly("digest tick", { minuteUTC: 40 }, internal.digest.tick, {});

// Strips JD text/extract/embedding from listings the feed dropped 14+ days
// ago and deletes their matches (storage budget; see prune.ts).
crons.daily(
  "prune inactive listings",
  { hourUTC: 9, minuteUTC: 15 },
  internal.prune.pruneInactive,
  {},
);

// Stored scores bake in the age penalty as of scoring time; this re-applies
// it as listings age (see aging.ts). Weekly, not daily: each run reads and
// rewrites thousands of matches per user, against 1 GB/month of free I/O.
crons.weekly(
  "refresh aged match scores",
  { dayOfWeek: "monday", hourUTC: 9, minuteUTC: 45 },
  internal.aging.refreshAgedScores,
  {},
);

export default crons;
