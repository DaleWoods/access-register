import Link from "next/link";
import type { ReviewCycle } from "@prisma/client";
import { recordReviewOutcome } from "@/app/actions/reviews";
import { SlowButton } from "@/components/slow-button";
import { Card, FlagList, StatefulValue, StatusBadge, formatDate } from "@/components/ui";
import { fingerprint } from "@/lib/edits";
import type { ReviewedAccount } from "@/lib/list-queries";
import { REVIEW_FIELDS, shownInReview } from "@/lib/review-challenges";

const OUTCOME_STYLES: Record<string, string> = {
  KEEP: "bg-emerald-100 text-emerald-800",
  DOWNGRADE: "bg-amber-100 text-amber-800",
  REMOVE: "bg-red-100 text-red-800",
};

/** One account in a review: what there is to know about it, what is odd about it, and the answer. */
export function ReviewItem({
  item,
  cycle,
  view,
  editable,
}: {
  item: ReviewedAccount;
  cycle: ReviewCycle;
  view: string;
  editable: boolean;
}) {
  const { accessRecord: account } = item;
  const name = account.rawUsername || account.rawEmail;
  const shown = shownInReview(item, cycle);
  const { challenges } = shown;
  const seen = fingerprint(shown, REVIEW_FIELDS);
  return (
    <Card>
      <div className="card-header">
        <div>
          <h3 className="text-sm font-semibold">
            {account.vendor.name}
            {account.instance ? ` — ${account.instance.name}` : ""}
          </h3>
          <p className="mt-0.5 text-xs text-slate-500">
            <Link href={`/register/${account.id}`} className="link font-mono">
              {name}
            </Link>
            {account.person ? (
              <>
                {" · "}
                <Link href={`/people/${account.person.id}`} className="link">
                  {account.person.fullName}
                </Link>
              </>
            ) : (
              " · unmatched"
            )}
            {account.role ? ` · ${account.role}` : ""}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <StatusBadge status={account.accountStatus} />
          {item.outcome ? (
            <span className={`badge ${OUTCOME_STYLES[item.outcome]}`}>{item.outcome.toLowerCase()}</span>
          ) : (
            <span className="badge bg-slate-200 text-slate-700">not reviewed</span>
          )}
        </div>
      </div>

      <div className="card-body space-y-3">
        <div className="grid gap-3 text-xs md:grid-cols-4">
          <div>
            <span className="text-slate-500">Last login: </span>
            <StatefulValue value={account.lastLogin} state={account.lastLoginState} none="Never" />
          </div>
          <div>
            <span className="text-slate-500">Permission: </span>
            {account.permissionLevel || "—"}
          </div>
          <div>
            <span className="text-slate-500">Justification: </span>
            {account.justification || <span className="italic text-amber-600">none recorded</span>}
          </div>
          <div>
            <FlagList flags={account.flags} />
          </div>
        </div>

        {challenges.length ? (
          <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2">
            <p className="text-xs font-semibold text-amber-900">Worth challenging</p>
            <ul className="mt-1 list-disc space-y-0.5 pl-4 text-xs text-amber-900">
              {challenges.map((challenge) => (
                <li key={challenge}>{challenge}</li>
              ))}
            </ul>
          </div>
        ) : null}

        {item.reviewedAt ? (
          <p className="text-xs text-slate-500">
            {item.outcome?.toLowerCase()} by {item.reviewer?.fullName ?? "unknown"} on {formatDate(item.reviewedAt)}
            {item.notes ? ` — ${item.notes}` : ""}
          </p>
        ) : null}

        {editable ? (
          <form key={seen} action={recordReviewOutcome} className="grid gap-3 md:grid-cols-4">
            <input type="hidden" name="itemId" value={item.id} />
            <input type="hidden" name="seen" value={seen} />
            <input type="hidden" name="view" value={view} />
            <div>
              <label className="label" htmlFor={`outcome-${item.id}`}>
                Outcome
              </label>
              <select id={`outcome-${item.id}`} name="outcome" defaultValue={item.outcome ?? "KEEP"} className="input">
                <option value="KEEP">Keep</option>
                <option value="DOWNGRADE">Downgrade</option>
                <option value="REMOVE">Remove</option>
              </select>
            </div>
            <div className="md:col-span-2">
              <label className="label" htmlFor={`notes-${item.id}`}>
                Notes
              </label>
              <input id={`notes-${item.id}`} name="notes" defaultValue={item.notes} className="input" />
            </div>
            <div className="flex items-end">
              <SlowButton working="Recording…" className="btn-primary btn-sm">
                Record
              </SlowButton>
            </div>
          </form>
        ) : null}
      </div>
    </Card>
  );
}
