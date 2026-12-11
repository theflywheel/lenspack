import { describe, expect, it } from "vitest";

import { closeValues, normaliseValue, soundKey, wordLikeness } from "../src/fuzzy";

// Made-up places. The list is in the order a values query returns it: the most common first.
const places = [
  "Clinique Sainte-Marie",
  "Centre Médical Sainte-Marie",
  "Poste de Santé Kabakoro",
  "Centre Médical Kabakoro",
  "Centre Médical Lagunaville",
  "Centre Médical Cocoplage",
  "Hôpital Saint-Martin",
  "Centre de Santé Bellevue",
  "Dispensaire du Lac",
];

describe("normaliseValue", () => {
  it("sets aside accents, case, punctuation and spacing", () => {
    expect(normaliseValue("  Centre  Médical (Sainte-Marie) ")).toBe("centre medical sainte marie");
    expect(normaliseValue("CLINIQUE SAINTE MARIE")).toBe(normaliseValue("clinique sainte-marie"));
    expect(normaliseValue("Œuvre l'Étoile")).toBe("oeuvre l etoile");
  });

  it("keeps digits and letters of other scripts as they are", () => {
    expect(normaliseValue("Poste n°12")).toBe("poste n 12");
    expect(normaliseValue("रामपुर केंद्र")).toBe("रामपुर केंद्र");
  });
});

describe("soundKey", () => {
  it("gives two spellings of the same sound one key", () => {
    for (const [a, b] of [
      ["kabakoro", "cabacorro"],
      ["sainte", "sinte"],
      ["marie", "mari"],
      ["clinique", "klinik"],
      ["cocoplage", "kokoplaj"],
      ["hopital", "opital"],
      ["pharmacie", "farmasi"],
      ["chantal", "shantal"],
    ])
      expect(soundKey(a!), `${a} / ${b}`).toBe(soundKey(b!));
  });

  it("keeps different names apart", () => {
    expect(soundKey("kabakoro")).not.toBe(soundKey("cocoplage"));
    expect(soundKey("marie")).not.toBe(soundKey("martin"));
  });

  it("leaves a word in another script as it is", () => {
    expect(soundKey("रामपुर")).toBe("रामपुर");
  });
});

describe("wordLikeness", () => {
  it("scores the same word, the same sound, a start and a slip", () => {
    expect(wordLikeness("kabakoro", "kabakoro")).toBe(1);
    expect(wordLikeness("cabacorro", "kabakoro")).toBe(0.9);
    expect(wordLikeness("lagun", "lagunaville")).toBe(0.85);
    expect(wordLikeness("kokop", "cocoplage")).toBe(0.8);
    expect(wordLikeness("bellvue", "bellevue")).toBeGreaterThanOrEqual(0.75);
    expect(wordLikeness("kabakoro", "bellevue")).toBeLessThan(0.5);
  });
});

describe("closeValues", () => {
  it("finds a misheard name by its sound", () => {
    // Equally close: the value with fewer other words comes first.
    expect(closeValues("Cabacorro", places)).toEqual(["Centre Médical Kabakoro", "Poste de Santé Kabakoro"]);
    expect(closeValues("Kokoplaj", places)).toEqual(["Centre Médical Cocoplage"]);
    expect(closeValues("Kokop", places)).toEqual(["Centre Médical Cocoplage"]);
  });

  it("finds a whole name with accents left off and words misspelt", () => {
    expect(closeValues("centre medical kokoplage", places)).toEqual(["Centre Médical Cocoplage"]);
    expect(closeValues("Opital Saint Martin", places)).toEqual(["Hôpital Saint-Martin"]);
    expect(closeValues("Sinte Mari", places)).toEqual(["Clinique Sainte-Marie", "Centre Médical Sainte-Marie"]);
  });

  it("matches on the telling word, not on the words many values share", () => {
    // "Centre Médical" is in four values; only the place's own name decides.
    expect(closeValues("centre medical cabacoro", places)).toEqual(["Centre Médical Kabakoro"]);
    // The place's own name matches nothing, so no centre is offered in its place.
    expect(closeValues("Centre Médical Zanzibarville", places)).toEqual([]);
    // A word the data does not have is set aside when the rest picks out a few values.
    expect(closeValues("maternité Kabakoro", places)).toEqual(["Centre Médical Kabakoro", "Poste de Santé Kabakoro"]);
  });

  it("ranks the better match first, and leaves out words that match nothing", () => {
    expect(closeValues("le poste santé kabakoro svp", places)[0]).toBe("Poste de Santé Kabakoro");
  });

  it("returns nothing for a name unlike any value, and stays within the bound", () => {
    expect(closeValues("Zzzz", places)).toEqual([]);
    expect(closeValues("", places)).toEqual([]);
    expect(closeValues("Kabakoro", [])).toEqual([]);
    expect(closeValues("centre", places, 2)).toHaveLength(2);
  });
});
