import { describe, expect, it } from "vitest";
import {
  couldBeOnePerson,
  createPersonMatcher,
  nameSimilarity,
  personLabel,
  type PersonCandidate,
} from "@/lib/matching";
import { sequence } from "./helpers";

const person = (id: string, fullName: string, more: Partial<PersonCandidate> = {}): PersonCandidate => ({
  id,
  fullName,
  primaryEmail: null,
  alternateEmails: [],
  ...more,
});

describe("matching a name to somebody in the register", () => {
  it("gives the same answer as comparing against every name in full", () => {
    const first = ["Dale", "Priya", "Tom", "Sarah", "Sara", "Mohammed", "Muhammad", "Jo", "Anne-Marie", "José"];
    const last = ["Woods", "Wood", "Shah", "Reeves", "Reeve", "O'Neill", "Smith", "Smyth", "de Souza", "Li"];
    const next = sequence(7);
    const name = () => `${first[next(first.length)]} ${last[next(last.length)]}`;
    const people = Array.from({ length: 60 }, (_, i) => person(`p${i}`, name()));
    const matcher = createPersonMatcher(people);

    for (let i = 0; i < 150; i += 1) {
      // Half are knocked about a little, the way hand-typed names are.
      const typed = name();
      const cut = next(typed.length);
      const wanted = i % 2 ? typed : `${typed.slice(0, cut)}${typed.slice(cut + 1)}`;
      for (const threshold of [0.6, 0.86]) {
        const scores = people.map((p) => ({ id: p.id, score: nameSimilarity(wanted, p.fullName) }));
        const top = Math.max(...scores.map((s) => s.score));
        const winners = scores.filter((s) => s.score === top);
        const { suggestion, shared } = matcher.byName(wanted, threshold);

        if (top < threshold) {
          expect({ wanted, suggestion, shared }).toEqual({ wanted, suggestion: null, shared: null });
        } else if (winners.length > 1) {
          expect({ wanted, suggestion }).toEqual({ wanted, suggestion: null });
          expect(shared).not.toBeNull();
        } else {
          expect({ wanted, id: suggestion?.personId, score: suggestion?.score }).toEqual({
            wanted,
            id: winners[0].id,
            score: top,
          });
        }
      }
    }
  });

  it("keeps numbers apart, and a perfect score for the very same name", () => {
    // Every one of these used to be an exact match, so one button accepted them all.
    for (const [a, b] of [["Store 101 Manager", "Store 102 Manager"], ["John Smith 2", "John Smith 3"]]) {
      expect(nameSimilarity(a, b)).toBe(0);
    }
    for (const [a, b] of [["John Smith", "John Smith 2"], ["Anna Li", "Ann Ali"], ["James Thomas", "Thomas James"]]) {
      expect(nameSimilarity(a, b)).toBeGreaterThan(0.8);
      expect(nameSimilarity(a, b)).toBeLessThan(1);
    }
    expect(nameSimilarity("  dale  WOODS ", "Dale Woods")).toBe(1);
  });

  it.each([
    ["Dale Woods", "Dale A. Woods", true],
    ["Dale Woods", "Dale Wods", true],
    ["Dale", "Dale Woods", true],
    ["D. Woods", "Dale Woods", true],
    ["D. Woods", "Priya Woods", false],
    ["Dale Woods", "Payroll Service", false],
    ["Ann Archer", "Bob Baker", false],
  ])("tells whether %s and %s could be one person", (a, b, expected) => {
    expect(couldBeOnePerson(a, b)).toBe(expected);
    expect(couldBeOnePerson(b, a)).toBe(expected);
  });

  it("suggests nobody when two people have the same name", () => {
    const matcher = createPersonMatcher([person("a", "John Smith"), person("b", "Smith, John")]);
    expect(matcher.byName("John Smith", 0.86)).toEqual({ suggestion: null, shared: "John Smith" });
  });

  it("matches an address exactly, and its owner before somebody's old alternate", () => {
    const matcher = createPersonMatcher([
      person("a", "Ann", { alternateEmails: ["Shared@X.example"] }),
      person("b", "Bob", { primaryEmail: "shared@x.example" }),
    ]);
    expect(matcher.byEmail(" SHARED@x.example ")?.id).toBe("b");
    expect(matcher.byEmail("nobody@x.example")).toBeNull();
    expect(matcher.byEmail("")).toBeNull();
  });

  it("takes an address for nobody's when two people have it, or when it is not one", () => {
    const matcher = createPersonMatcher([
      person("a", "Ann", { alternateEmails: ["desk@x.example"] }),
      person("b", "Bob", { alternateEmails: ["desk@x.example"] }),
      person("c", "Cat", { primaryEmail: "n/a" }),
    ]);
    expect(matcher.byEmail("desk@x.example")).toBeNull();
    expect(matcher.isShared("desk@x.example")).toBe(true);
    expect(matcher.byEmail("n/a")).toBeNull();
  });

  it("labels two people with one name differently", () => {
    const labels = [
      { id: "0000-aaaaaa", fullName: "John Smith", primaryEmail: null },
      { id: "0000-bbbbbb", fullName: "John Smith", primaryEmail: null },
      { id: "0000-cccccc", fullName: "John Smith", primaryEmail: "john@x.example" },
    ].map(personLabel);
    expect(new Set(labels).size).toBe(3);
  });
});
