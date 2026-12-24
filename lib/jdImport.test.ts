import { describe, expect, it } from "vitest";
import { buildJdExtract } from "./jdExtract";
import { prepareFetchedJd, prepareJdItems, type RawJdItem } from "./jdImport";
import { JD_MAX_CHARS, trimJdText } from "./jdTrim";
import { extractKeywords, VOCABULARY_VERSION } from "./vocabulary";

const jd = "About the team\nRequirements\n- Python and React\n";

function fetched(listingId: string, jdText?: string): RawJdItem {
  return { listingId, jdStatus: "fetched", jdSource: "lever", jdText };
}

describe("prepareFetchedJd", () => {
  it("computes keywords and extract from the title and JD", () => {
    expect(prepareFetchedJd(fetched("a", jd), "Data Intern")).toEqual({
      jdStatus: "fetched",
      listingId: "a",
      title: "Data Intern",
      jdSource: "lever",
      jdText: jd,
      jdExtract: buildJdExtract(jd),
      keywords: extractKeywords("Data Intern", jd),
      keywordsVersion: VOCABULARY_VERSION,
    });
  });

  it("derives everything from the trimmed text when the JD is over the cap", () => {
    const filler = "Benefits: medical, dental and 401k for everyone.\n".repeat(200);
    const long = `${filler}Requirements\n- Python\n${filler}We also use Kubernetes.`;
    expect(long.length).toBeGreaterThan(8000);

    const out = prepareFetchedJd(fetched("a", long), "Intern");
    const trimmed = trimJdText(long);
    expect(out.jdText).toBe(trimmed);
    expect(trimmed.length).toBeLessThanOrEqual(JD_MAX_CHARS);
    expect(out.keywords).toEqual(extractKeywords("Intern", trimmed));
    expect(out.jdExtract).toEqual(buildJdExtract(trimmed));
    // The requirements section survives trimming; the trailing line doesn't.
    expect(out.jdExtract?.requiredSkills).toContain("Python");
    expect(out.jdExtract?.skills).not.toContain("Kubernetes");
  });

  it("falls back to title-only keywords when there is no text", () => {
    const out = prepareFetchedJd(fetched("a"), "Python Intern");
    expect(out.jdText).toBeUndefined();
    expect(out.jdExtract).toBeUndefined();
    expect(out.keywords).toEqual(extractKeywords("Python Intern", null));
  });
});

describe("prepareJdItems", () => {
  it("puts failed items last and keeps their error", () => {
    const out = prepareJdItems(
      [
        { listingId: "f", jdStatus: "failed", jdError: "http 404" },
        fetched("a", jd),
        { listingId: "u", jdStatus: "unsupported", jdError: "login wall" },
      ],
      { a: "Intern" },
    );
    expect(out.map((i) => i.listingId)).toEqual(["a", "u", "f"]);
    expect(out[2]).toEqual({
      listingId: "f",
      jdStatus: "failed",
      jdError: "http 404",
    });
  });

  it("drops fetched items whose listing is gone", () => {
    expect(prepareJdItems([fetched("gone", jd)], {})).toEqual([]);
  });
});
