import { Alert } from "@/components/ui";

/**
 * Confirmation after a save.
 *
 * Edit actions redirect back to the page they came from so the form is
 * re-rendered from the database rather than from the tree it was submitted
 * with — otherwise a saved change redisplays its old value, and saving again
 * writes that stale value back. The redirect costs the user their only signal
 * that anything happened, so it carries ?saved=1 and this puts it back.
 */
function one(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

type Account = { vendor: { name: string }; rawUsername: string; rawEmail: string };

export function SavedNotice({
  searchParams,
  accounts = [],
  children = "Saved.",
}: {
  searchParams: Record<string, string | string[] | undefined>;
  /** On a page with a form for each of many accounts, those, so that it can say which. */
  accounts?: { id: string; accessRecord: Account }[];
  children?: React.ReactNode;
}) {
  if (one(searchParams.problem) === "changed") {
    const account = accounts.find(({ id }) => id === one(searchParams.at))?.accessRecord;
    const name = account && `${account.rawUsername || account.rawEmail} at ${account.vendor.name}`;
    return (
      <div className="mb-4">
        <Alert tone="error" title={`Nothing was saved${name ? ` for ${name}` : ""}`}>
          This has changed since you opened the page, so saving it would have put the old details back.
          Here is how it is now. Check it, then make your change again.
        </Alert>
      </div>
    );
  }

  const bulk = one(searchParams.bulk);
  if (bulk) {
    const count = one(searchParams.count) ?? "0";
    if (bulk === "none") {
      return (
        <div className="mb-4">
          <Alert tone="warn">Nothing in your selection could be acted on.</Alert>
        </div>
      );
    }
    const verb = bulk === "removed" ? "Marked as removed" : "Confirmed";
    return (
      <div className="mb-4">
        <Alert tone="success">
          {verb} {count} account{count === "1" ? "" : "s"}.
        </Alert>
      </div>
    );
  }

  const value = searchParams.saved ?? searchParams.flags;
  if (!value) return null;

  return (
    <div className="mb-4">
      <Alert tone="success">{children}</Alert>
    </div>
  );
}
