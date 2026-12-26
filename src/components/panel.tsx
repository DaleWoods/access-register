import Link from "next/link";
import type { ReactNode } from "react";
import { Card, EmptyState } from "@/components/ui";

/** One table on a preview: what it is about, what to do with it, and which page of it this is. */
export function Panel({
  id,
  title,
  note,
  tone,
  actions,
  toolbar,
  head,
  footer,
  empty,
  children,
}: {
  id: string;
  title: string;
  note?: string;
  tone?: "red" | "amber";
  actions?: ReactNode;
  /** Answers for the rows that are ticked. */
  toolbar?: ReactNode;
  head: ReactNode;
  footer?: ReactNode;
  empty?: string;
  children: ReactNode;
}) {
  const blank = Array.isArray(children) && children.length === 0;
  return (
    <div id={id} className="mb-4 scroll-mt-24">
      <Card title={title} actions={actions} className={`overflow-hidden ${tone === "red" ? "border-red-300" : ""}`}>
        {note ? (
          <p
            className={`border-b px-5 py-2 text-xs ${
              tone === "red" ? "border-red-200 bg-red-50 text-red-900" : "border-slate-200 bg-amber-50 text-amber-900"
            }`}
          >
            {note}
          </p>
        ) : null}
        {toolbar}
        {blank && empty ? (
          <EmptyState>{empty}</EmptyState>
        ) : (
          <div className="overflow-x-auto">
            <table className="table">
              <thead>
                <tr>{head}</tr>
              </thead>
              <tbody>{children}</tbody>
            </table>
          </div>
        )}
        {footer}
      </Card>
    </div>
  );
}

/** Which rows of a section these are, and the way to the rest. Nothing, if they all fit. */
export function SectionPager({
  page,
  total,
  size,
  href,
}: {
  page: number;
  total: number;
  size: number;
  href: (page: number) => string;
}) {
  const pages = Math.ceil(total / size);
  if (pages <= 1) return null;
  return (
    <div className="flex items-center justify-between gap-3 px-5 py-3 text-xs text-slate-600">
      <span>
        {Math.min((page - 1) * size + 1, total)}–{Math.min(page * size, total)} of {total}
      </span>
      <span className="flex gap-2">
        {page > 1 ? (
          <Link href={href(page - 1)} className="btn-secondary btn-sm">
            Previous
          </Link>
        ) : null}
        {page < pages ? (
          <Link href={href(page + 1)} className="btn-secondary btn-sm">
            Next
          </Link>
        ) : null}
      </span>
    </div>
  );
}
