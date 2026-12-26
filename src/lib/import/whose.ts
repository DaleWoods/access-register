import { inParts, prisma } from "@/lib/db";
import { couldBeOnePerson, nameFromEmail, type PersonCandidate, type PersonMatcher } from "@/lib/matching";
import { takeTurns } from "@/lib/take-turns";

/**
 * Whose account is it?
 *
 * An exact address is an answer. Everything else is a suggestion for somebody to
 * accept: a name like theirs, or another account with the same address that is
 * theirs. One address is one person, so what is known about any account with it
 * counts for all of them. Where that points to two people neither is suggested,
 * and a new person is only made in bulk for an account nobody here might have.
 */

/** An account in the file, and what is known about whose it is. */
export type Claim = {
  /** What to call the account in a note about another one. */
  label: string;
  /** The name the file gives, if any. */
  name: string;
  /** The address it has, or will have once this is committed. */
  email: string;
  /** The file gives no address, so that is the one the register already had. */
  emailHeld: boolean;
  recordId: string | null;
  /** Who it is linked to already. */
  personId: string | null;
};

export type Owner = {
  /** Somebody else in the register has exactly this address. */
  matched: string | null;
  suggested: { personId: string; score: number | null; because: string | null } | null;
  /** It might belong to somebody who is already here. */
  unclear: boolean;
  /** Another account in the file has the same address. Whoever they are, they are one person. */
  samePerson: boolean;
  notes: string[];
};

/** Everything known about one address, from every account that has it. */
type Address = {
  accounts: number;
  names: string[];
  /** Two of the names could not be one person's, so somebody is sharing it. */
  strangers: boolean;
  /** Who it might be, and why. */
  people: Map<string, string>;
  /** A name on one of the accounts that two people in the register have. */
  tied: string | null;
};

export async function findOwners(
  claims: Claim[],
  people: PersonCandidate[],
  matcher: PersonMatcher,
  threshold: number,
): Promise<Owner[]> {
  const fullNames = new Map(people.map((person) => [person.id, person.fullName]));
  const turn = takeTurns();
  const byName: (ReturnType<PersonMatcher["byName"]> | null)[] = [];
  for (const { personId, name, email } of claims) {
    await turn();
    byName.push(personId || matcher.byEmail(email) ? null : matcher.byName(name || nameFromEmail(email), threshold));
  }

  // An account with no address is on its own.
  const blank = (): Address => ({ accounts: 0, names: [], strangers: false, people: new Map(), tied: null });
  const shared = new Map<string, Address>();
  const addresses = claims.map(({ email }) => {
    const address = shared.get(email) ?? blank();
    if (email) shared.set(email, address);
    address.accounts += 1;
    return address;
  });
  const learn = (address: Address, name: string, personId?: string, why = "") => {
    if (name && !address.names.includes(name)) {
      address.strangers ||= address.names.some((other) => !couldBeOnePerson(name, other));
      address.names.push(name);
    }
    if (personId && !address.people.has(personId)) address.people.set(personId, why);
  };

  // Accounts that are somebody's say more about an address than names do.
  for (const [i, { label, personId }] of claims.entries()) {
    if (personId) learn(addresses[i], fullNames.get(personId) ?? "", personId, `“${label}” has the same address and is theirs`);
  }
  const wanted = new Set(claims.flatMap(({ email }, i) => (email && byName[i] ? [email] : [])));
  const inFile = new Set(claims.map(({ recordId }) => recordId));
  for (const { id, rawEmail, personId } of await linkedAccounts([...wanted])) {
    // One that is in this file has been counted, under the address it has now.
    if (inFile.has(id)) continue;
    learn(shared.get(rawEmail)!, fullNames.get(personId!) ?? "", personId!, "another account with the same address is theirs");
  }
  for (const [i, { label, name }] of claims.entries()) {
    const found = byName[i];
    if (!found) continue;
    learn(addresses[i], name, found.suggestion?.personId, `“${label}” in this file has the same address and might be theirs`);
    if (found.shared) addresses[i].tied ??= name || nameFromEmail(claims[i].email);
  }

  return claims.map((claim, i): Owner => {
    const { email, personId } = claim;
    const address = addresses[i];
    const owner: Owner = { matched: null, suggested: null, unclear: false, samePerson: address.accounts > 1, notes: [] };

    const found = byName[i];
    if (!found) {
      // An account that is already linked stays where it is. That the address is
      // somebody else's is only news when this file is what says so.
      const holder = matcher.byEmail(email);
      const news = holder && holder.id !== personId && !(personId && claim.emailHeld);
      return { ...owner, matched: news ? holder.id : null };
    }

    const { suggestion } = found;
    if (suggestion) {
      owner.suggested = { personId: suggestion.personId, score: Number(suggestion.score.toFixed(3)), because: null };
    }
    const unclear = (why: string) => {
      owner.unclear = true;
      owner.notes.push(why);
    };
    if (address.strangers) {
      const { names } = address;
      unclear(
        `${email} is given for ${names.slice(0, 3).join(", ")}${names.length > 3 ? " and others" : ""}. ` +
          `One address can only be one person, so check whose it is.`,
      );
    } else if (address.people.size > 1) {
      const names = [...address.people.keys()].map((id) => fullNames.get(id));
      owner.suggested = null;
      unclear(`Accounts with the address ${email} point to ${names.join(" and ")}, so nobody is suggested.`);
    } else if (address.people.size === 1) {
      const [[only, because]] = address.people;
      owner.suggested ??= { personId: only, score: null, because };
    } else if (address.tied) {
      unclear(`More than one person in the register could be “${address.tied}”, so none is suggested.`);
    }
    if (matcher.isShared(email)) {
      unclear(`More than one person in the register has the address ${email}, so none is chosen.`);
    }
    return owner;
  });
}

/** Accounts with these addresses that belong to somebody, whichever vendor they are at. */
async function linkedAccounts(addresses: string[]) {
  const found: { id: string; rawEmail: string; personId: string | null }[] = [];
  await inParts(addresses, async (part) => {
    const linked = await prisma.accessRecord.findMany({
      where: { rawEmail: { in: part }, personId: { not: null } },
      select: { id: true, rawEmail: true, personId: true },
    });
    found.push(...linked);
  });
  return found;
}
