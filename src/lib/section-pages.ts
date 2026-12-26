/**
 * A long preview has several sections, and each has pages of its own. Which ones
 * are showing is kept in the address and sent back with every decision. Without
 * that, each click on page four of a section sent the person back to page one.
 */

export type SectionPages<Section extends string> = Record<Section, number>;

/**
 * Which page of a list to show. One past the end is taken as the last there is: once the
 * only row on it has been dealt with, it would be an empty table with no way back.
 */
export function pageWithin(asked: string | null | undefined, rows: number, size: number): number {
  const page = Number(asked);
  const last = Math.max(1, Math.ceil(rows / size));
  return Number.isSafeInteger(page) && page > 1 ? Math.min(page, last) : 1;
}

export function readPages<Section extends string>(
  sections: readonly Section[],
  get: (key: string) => string | null | undefined,
  /** Left out where the pages are only being passed on. */
  { rowsIn = () => Infinity, size = 1 }: { rowsIn?: (section: Section) => number; size?: number } = {},
): SectionPages<Section> {
  return Object.fromEntries(
    sections.map((section) => [section, pageWithin(get(section), rowsIn(section), size)]),
  ) as SectionPages<Section>;
}

export function pagesQuery(pages: Record<string, number>): string {
  return new URLSearchParams(
    Object.entries(pages).flatMap(([key, page]) => (page > 1 ? [[key, String(page)]] : [])),
  ).toString();
}

/**
 * Where to go after a decision: the same pages again, saying what went wrong if
 * anything did. `filters` are whatever else in the address has to be kept.
 */
export function pathAfter(
  path: string,
  sections: readonly string[],
  formData: FormData,
  problem?: { code: string; row?: string },
  filters: readonly string[] = [],
): string {
  const sent = new URLSearchParams(String(formData.get("view") ?? ""));
  const params = new URLSearchParams(pagesQuery(readPages(sections, (key) => sent.get(key))));
  for (const key of filters) if (sent.get(key)) params.set(key, sent.get(key)!);
  if (problem) params.set("problem", problem.code);
  if (problem?.row) params.set("at", problem.row);
  const query = params.toString();
  return query ? `${path}?${query}` : path;
}
