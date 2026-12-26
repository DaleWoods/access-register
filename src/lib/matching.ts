import { prisma } from "@/lib/db";

/**
 * Identity matching and dedup.
 *
 * Policy, straight from the requirements: email is authoritative and matches
 * automatically; a fuzzy name match is only ever a *suggestion* a human
 * confirms. The pipeline never silently guesses who an account belongs to.
 */

export function normaliseEmail(value: string | null | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

/** One address and nothing else. "N/A" is not one, and nor is a list of two. */
export function isEmailAddress(value: string): boolean {
  return value.length <= 254 && /^[^\s@<>,;]+@[^\s@<>,;]+$/.test(value);
}

/**
 * The stable identity of an account within a vendor+instance.
 * Username wins when present, because vendors rename email addresses more
 * often than they reissue usernames.
 */
export function buildMatchKey(rawUsername: string, rawEmail: string): string {
  const username = rawUsername.trim().toLowerCase();
  if (username) return `u:${username}`;
  const email = normaliseEmail(rawEmail);
  if (email) return `e:${email}`;
  return "";
}

/**
 * A name without the differences that do not matter: case, accents, punctuation
 * and "Woods, Dale" for Dale Woods. Numbers do matter, because Store 101 Manager
 * is not Store 102 Manager.
 */
export function normaliseName(value: string): string {
  return value
    .replace(/^([^,]+),([^,]+)$/, "$2 $1")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f'’`]/g, "") // accents, and the mark in O'Brien
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .trim();
}

/** Used over and over, because making new ones was most of the work. */
let above = new Uint32Array(64);
let current = new Uint32Array(64);

/**
 * How many letters have to be added, dropped or changed to make one word into the
 * other. Stops once that is sure to be more than `limit`, and then says Infinity.
 */
function editDistance(a: string, b: string, limit: number): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > limit) return Infinity;
  if (above.length <= b.length) {
    above = new Uint32Array(b.length * 2);
    current = new Uint32Array(b.length * 2);
  }
  for (let j = 0; j <= b.length; j += 1) above[j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    current[0] = i;
    let least = i;
    const letter = a.charCodeAt(i - 1);
    for (let j = 1; j <= b.length; j += 1) {
      const swapped = above[j - 1] + (letter === b.charCodeAt(j - 1) ? 0 : 1);
      const distance = Math.min(current[j - 1] + 1, above[j] + 1, swapped);
      current[j] = distance;
      if (distance < least) least = distance;
    }
    // Nothing further down can be less than the least in a row.
    if (least > limit) return Infinity;
    [above, current] = [current, above];
  }
  return above[b.length];
}

/** How alike two words are, 0-1. Anything under `floor` may come back as less than it really is. */
function editSimilarity(a: string, b: string, floor = 0): number {
  const longest = Math.max(a.length, b.length);
  if (longest === 0) return 1;
  // Rounded up, so that a pair exactly on the line is measured and not guessed at.
  const distance = editDistance(a, b, Math.ceil((1 - floor) * longest));
  return distance === Infinity ? -1 : 1 - distance / longest;
}

/**
 * As close as two different names can come. A score of 1 is kept for the same
 * name, because those can be accepted in bulk, and James Thomas is not
 * necessarily Thomas James.
 */
const NOT_QUITE = 0.99;

/** The numbers in a name. Two names with different ones are a digit apart and unrelated. */
const numbersIn = (name: string) => (name.match(/\p{N}+/gu) ?? []).sort().join(" ");
const differentNumbers = (a: string, b: string) => a !== "" && b !== "" && a !== b;

/**
 * Similarity of two human names, 0-1.
 * Token-set aware so "Dale Woods" and "Woods Dale" score as nearly the same,
 * while still tolerating a typo inside a token.
 */
export function nameSimilarity(a: string, b: string): number {
  const left = normaliseName(a);
  const right = normaliseName(b);
  if (!left || !right) return 0;
  if (left === right) return 1;
  if (differentNumbers(numbersIn(left), numbersIn(right))) return 0;

  const leftTokens = left.split(" ").filter(Boolean);
  const rightTokens = right.split(" ").filter(Boolean);

  // Greedy best-pair matching between token sets.
  const unused = [...rightTokens];
  let total = 0;
  for (const token of leftTokens) {
    let bestScore = 0;
    let bestIndex = -1;
    unused.forEach((candidate, index) => {
      const score = editSimilarity(token, candidate);
      if (score > bestScore) {
        bestScore = score;
        bestIndex = index;
      }
    });
    if (bestIndex >= 0) unused.splice(bestIndex, 1);
    total += bestScore;
  }

  const matched = total / Math.max(leftTokens.length, rightTokens.length);
  // A straight edit-distance comparison catches "dalewoods" vs "dale woods".
  const squashed = editSimilarity(left.replace(/ /g, ""), right.replace(/ /g, ""));
  return Math.min(NOT_QUITE, Math.max(matched, squashed));
}

/** Could two names be one person's, allowing for a typo, an initial or a missing middle name? */
export function couldBeOnePerson(a: string, b: string): boolean {
  const [left, right] = [a, b].map((name) => [...new Set(normaliseName(name).split(" "))]);
  const [fewer, more] = left.length < right.length ? [left, right] : [right, left];
  const initialOf = (short: string, word: string) => /^\p{L}$/u.test(short) && word.startsWith(short);
  const matches = (word: string) =>
    more.some((other) => word === other || initialOf(word, other) || initialOf(other, word));
  return fewer.every(matches) || nameSimilarity(a, b) >= 0.86;
}

/** Derive a display name from an email when the export gives us nothing else. */
export function nameFromEmail(email: string): string {
  const local = normaliseEmail(email).split("@")[0] ?? "";
  if (!local) return "";
  return local
    .split(/[._\-+]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

/**
 * How a person is named in a picker. Always unique, so that choosing "John
 * Smith" from a list can only ever mean one of them.
 */
export function personLabel(person: { id: string; fullName: string; primaryEmail: string | null }): string {
  return `${person.fullName} (${person.primaryEmail || `no email, ref ${person.id.slice(-6)}`})`;
}

/** Someone in the register an account might belong to. */
export type PersonCandidate = {
  id: string;
  fullName: string;
  primaryEmail: string | null;
  alternateEmails: string[];
};

export type NameSuggestion = {
  personId: string;
  fullName: string;
  score: number;
};

export type PersonMatcher = {
  /** Exact match on a primary or alternate address. Authoritative. */
  byEmail(email: string): PersonCandidate | null;
  /** More than one person has this address as an alternate, so it settles nothing. */
  isShared(email: string): boolean;
  /**
   * Best name at or above the threshold — a suggestion for a human to accept,
   * never something a caller may apply by itself. `shared` is set, and no
   * suggestion made, when two people tie: picking one would be a guess.
   */
  byName(
    fullName: string,
    threshold: number,
  ): { suggestion: NameSuggestion | null; shared: string | null };
};

type PreparedName = {
  name: string;
  tokens: string[];
  squashed: string;
  numbers: string;
  /** How many of each letter, for ruling out a pair of names without comparing them. */
  letters: Uint32Array;
};

/** Enough about a name to rule out nearly every other one without looking at either. */
type Outline = { length: number; words: number; /** A bit for each letter it has. */ letters: number };

function prepareName(fullName: string): PreparedName {
  const name = normaliseName(fullName);
  const squashed = name.replace(/ /g, "");
  // Two characters can land in one place, which only makes names look more alike.
  const letters = new Uint32Array(32);
  for (let i = 0; i < squashed.length; i += 1) letters[squashed.charCodeAt(i) & 31] += 1;
  return { name, tokens: name.split(" ").filter(Boolean), squashed, numbers: numbersIn(name), letters };
}

function outlineOf({ squashed, tokens, letters }: PreparedName): Outline {
  const bits = letters.reduce((held, count, letter) => (count ? held | (1 << letter) : held), 0);
  return { length: squashed.length, words: tokens.length, letters: bits };
}

/** How many bits of a number are set. */
function countBits(bits: number): number {
  let n = bits - ((bits >>> 1) & 0x55555555);
  n = (n & 0x33333333) + ((n >>> 2) & 0x33333333);
  return Math.imul((n + (n >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
}

/**
 * Index everyone once, then match each row in memory. Asking the database per
 * row meant thousands of round trips on a large export, and comparing every
 * name in full took most of a minute.
 */
export function createPersonMatcher(people: PersonCandidate[]): PersonMatcher {
  const byAddress = new Map<string, PersonCandidate>();
  const shared = new Set<string>();
  for (const person of people) {
    for (const alternate of person.alternateEmails) {
      const email = normaliseEmail(alternate);
      if (!isEmailAddress(email)) continue;
      const other = byAddress.get(email);
      if (other && other.id !== person.id) shared.add(email);
      byAddress.set(email, person);
    }
  }
  for (const email of shared) byAddress.delete(email);
  // Primary addresses win over somebody else's alternate, as they always have.
  for (const person of people) {
    const email = normaliseEmail(person.primaryEmail);
    if (!isEmailAddress(email)) continue;
    byAddress.set(email, person);
    shared.delete(email);
  }

  const prepared = people
    .map((person) => ({ person, ...prepareName(person.fullName) }))
    .filter((candidate) => candidate.name);
  // In columns, because every one of these is read for every row of a file.
  const outlines = prepared.map(outlineOf);
  const lengths = Uint32Array.from(outlines, (o) => o.length);
  const words = Uint32Array.from(outlines, (o) => o.words);
  const letters = Int32Array.from(outlines, (o) => o.letters);

  return {
    byEmail: (email) => byAddress.get(normaliseEmail(email)) ?? null,
    isShared: (email) => shared.has(normaliseEmail(email)),

    byName(fullName, threshold) {
      const wanted = prepareName(fullName);
      if (!wanted.name) return { suggestion: null, shared: null };
      const outline = outlineOf(wanted);

      let best: NameSuggestion | null = null;
      let tied = false;
      let floor = threshold;
      for (let i = 0; i < prepared.length; i += 1) {
        if (cannotReach(floor, outline, lengths[i], words[i], letters[i])) continue;
        const candidate = prepared[i];
        const score: number | null =
          candidate.name === wanted.name ? 1 : scoreAtLeast(wanted, candidate, floor);
        if (score === null) continue;
        if (best && score === best.score) {
          tied = true;
        } else if (!best || score > best.score) {
          best = { personId: candidate.person.id, fullName: candidate.person.fullName, score };
          floor = Math.max(score, threshold);
          tied = false;
        }
      }
      if (best && tied) return { suggestion: null, shared: best.fullName };
      return { suggestion: best, shared: null };
    },
  };
}

/**
 * The word score is an average. If every other word were perfect, this is the least that
 * one could have, and the least that the letters could come to.
 */
const leastWordFor = (floor: number, words: number) => 1 - (1 - floor) * words - 1e-9;

/**
 * Whether `scoreAtLeast` is sure to give up on two names. A big file is millions of pairs,
 * and nearly all of them end here: letters that only one of the names has are too many.
 */
function cannotReach(floor: number, wanted: Outline, length: number, words: number, letters: number): boolean {
  const longest = Math.max(wanted.length, length);
  const common = Math.min(
    wanted.length - countBits(wanted.letters & ~letters),
    length - countBits(letters & ~wanted.letters),
  );
  const most = Math.max(wanted.words, words);
  const needed = Math.min(wanted.words, words) / most >= floor ? leastWordFor(floor, most) : floor;
  return 1 - (longest - common) / longest < needed;
}

/**
 * `nameSimilarity`, but giving up as soon as the score cannot reach `floor`.
 * Returns exactly what `nameSimilarity` would, or null when that is below the
 * floor; `tests/matching.test.ts` holds the two together.
 */
function scoreAtLeast(left: PreparedName, right: PreparedName, floor: number): number | null {
  if (differentNumbers(left.numbers, right.numbers)) return null;
  // Every letter that is not in both has to be put right, which caps both scores below.
  const longest = Math.max(left.squashed.length, right.squashed.length);
  let common = 0;
  for (let i = 0; i < 32; i += 1) common += Math.min(left.letters[i], right.letters[i]);
  const ceiling = 1 - (longest - common) / longest;

  let score = -1;
  const most = Math.max(left.tokens.length, right.tokens.length);
  const fewest = Math.min(left.tokens.length, right.tokens.length);
  const leastWord = leastWordFor(floor, most);
  if (fewest / most >= floor && ceiling >= leastWord) {
    const unused = [...right.tokens];
    let total = 0;
    let remaining = left.tokens.length;
    let reachable = true;
    for (const token of left.tokens) {
      let bestScore = 0;
      let bestIndex = -1;
      for (let i = 0; i < unused.length; i += 1) {
        const candidate = editSimilarity(token, unused[i], Math.max(bestScore, leastWord));
        if (candidate > bestScore) {
          bestScore = candidate;
          bestIndex = i;
        }
      }
      if (bestIndex >= 0) unused.splice(bestIndex, 1);
      total += bestScore;
      remaining -= 1;
      if ((total + remaining) / most < floor) {
        reachable = false;
        break;
      }
    }
    if (reachable) score = total / most;
  }

  if (ceiling >= Math.max(floor, score)) {
    score = Math.max(score, editSimilarity(left.squashed, right.squashed, floor));
  }
  score = Math.min(NOT_QUITE, score);
  return score >= floor ? score : null;
}
