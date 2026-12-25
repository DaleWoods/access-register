import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { RegisterTable } from "@/app/register/table";

vi.mock("@/app/actions/records", () => ({ bulkConfirmRecords: "", bulkRemoveRecords: "" }));

const RECORD = {
  id: "r1",
  vendor: { id: "v1", name: "Adyen" },
  instance: null,
  person: { id: "p1", fullName: "Dale Woods", employeeStatus: "ACTIVE" },
  rawUsername: "dwoods",
  rawEmail: "dale.woods@wosg.example",
  role: "Admin",
  permissionLevel: "",
  accountStatus: "DISABLED" as const,
  lastLogin: new Date("2026-01-01"),
  lastLoginState: "CAPTURED" as const,
  accountExpiry: new Date("2027-02-02"),
  accountExpiryState: "CAPTURED" as const,
  passwordExpiry: new Date("2027-03-03"),
  passwordExpiryState: "CAPTURED" as const,
  lastConfirmed: new Date("2026-04-04"),
  flags: [],
};

/**
 * The headings and the cells were once in different orders, so the register
 * showed last logins as account expiries. Every date here is different, so any
 * mix-up shows.
 */
it("shows every value under its own heading", () => {
  const html = renderToStaticMarkup(
    <RegisterTable records={[RECORD]} params={{}} sort="vendor" dir="asc" qs="" canWrite={false} />,
  );
  const texts = (tag: string) =>
    [...html.matchAll(new RegExp(`<${tag}[^>]*>(.*?)</${tag}>`, "gs"))].map(([, inner]) =>
      inner.replace(/<[^>]*>/g, "").replace(/[▲▼]/g, ""),
    );
  const row = Object.fromEntries(texts("th").map((heading, i) => [heading, texts("td")[i]]));
  expect(row).toMatchObject({
    Vendor: "Adyen",
    Person: "Dale Woods",
    Username: "dwoods",
    Email: "dale.woods@wosg.example",
    Role: "Admin",
    Status: "Disabled",
    "Last login": "2026-01-01",
    "Account expiry": "2027-02-02",
    "Password expiry": "2027-03-03",
    "Last confirmed": "2026-04-04",
  });
});
