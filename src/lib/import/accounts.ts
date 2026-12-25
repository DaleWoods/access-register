import type { AccessRecord } from "@prisma/client";
import { isEmailAddress, normaliseEmail } from "@/lib/matching";

type Held = Pick<AccessRecord, "id" | "matchKey" | "rawUsername" | "rawEmail" | "accountStatus">;

/** The address the register has for an account, if it is one. Older imports recorded "N/A". */
export function heldAddress(record: Pick<AccessRecord, "rawEmail">): string {
  const email = normaliseEmail(record.rawEmail);
  return isEmailAddress(email) ? email : "";
}

/** What a row's account is known by, and whether another account in the file has its address. */
type Wanted = { matchKey: string; email: string; addressShared: boolean };

/**
 * Finds the account a row is about, among those the register already has for one
 * vendor and instance. Staging and committing both use it, so a commit can tell
 * when the answer has changed since the preview.
 *
 * Normally that goes by the username, or by the address when there is none. But
 * a vendor can start supplying usernames or stop, and somebody can fill one in
 * by hand, and it is still the same account. So where only one side has a
 * username, the address settles it. Where both have one and they differ it does
 * not, because people have an everyday account and an admin one on one address.
 */
export function accountFinder<T extends Held>(records: T[]) {
  const byKey = new Map(records.map((record) => [record.matchKey, record]));
  const byAddress = new Map<string, T[]>();
  for (const record of records) {
    const email = normaliseEmail(record.rawEmail);
    if (email) byAddress.set(email, [...(byAddress.get(email) ?? []), record]);
  }
  const atAddress = (email: string) => byAddress.get(normaliseEmail(email)) ?? [];

  return {
    byKey: (matchKey: string): T | null => byKey.get(matchKey) ?? null,
    atAddress,

    /**
     * `account` is null for a new one. `unclear` is set when the row could be an
     * account that is here, but nothing says which, or that it isn't another row's.
     * `otherRow` gives the row that an account already belongs to, if not this one.
     */
    find(
      { matchKey, email, addressShared }: Wanted,
      otherRow: (id: string) => { email: string } | null,
    ): { account: T | null; unclear: T[] | null } {
      const named = byKey.get(matchKey);
      if (named) return { account: named, unclear: null };

      if (matchKey.startsWith("u:")) {
        const nameless = addressShared ? [] : atAddress(email).filter((r) => !r.rawUsername);
        return { account: nameless[0] ?? null, unclear: null };
      }
      // An account whose own row gives a different address has moved on from this
      // one. Of the rest, a removed account is passed over for a live one.
      const everyone = atAddress(email).filter((r) => {
        const address = otherRow(r.id)?.email;
        return !address || address === email;
      });
      const live = everyone.filter((r) => r.accountStatus !== "REMOVED");
      const possible = live.length === 1 ? live : everyone;
      const settled = !addressShared && possible.length < 2 && !possible.some((r) => otherRow(r.id));
      return settled ? { account: possible[0] ?? null, unclear: null } : { account: null, unclear: possible };
    },
  };
}

export type AccountFinder<T extends Held> = ReturnType<typeof accountFinder<T>>;
