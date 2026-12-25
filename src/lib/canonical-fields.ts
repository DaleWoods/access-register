/**
 * The canonical field vocabulary an import maps onto.
 *
 * Every vendor CSV looks different; a ColumnMapping records
 * `{ "<their header>": "<canonical key>" }` so the same export can be
 * re-imported later without re-mapping. This file is the single source of
 * truth for what a canonical key means, how it is parsed, and how it is
 * compared during the diff.
 */

export type CanonicalKind = "string" | "date" | "accountStatus";

export type CanonicalField = {
  key: string;
  label: string;
  kind: CanonicalKind;
  /** Column on AccessRecord this writes to. */
  column: string;
  /** Companion FieldState column, for fields a vendor may not expose. */
  stateColumn?: string;
  /** Included in the change diff and audited. */
  diffable: boolean;
  help?: string;
  /**
   * May be fed by more than one source column, combined per row. Vendors split
   * names in two, and Atlassian writes one "Last seen" column per product.
   */
  several?: boolean;
  /** Headers that name this field outright, the plainest first. */
  aliases: string[];
  /** Phrases that point to this field when they appear inside a longer header. */
  phrases?: string[];
  /** Words that rule this field out, however well the rest of the header fits. */
  rejects?: string[];
};

/** "Manager email" is an address, but not the address of whoever has the account. */
const SOMEBODY_ELSE = ["manager", "supervisor", "approver", "sponsor", "owner", "reports to", "by"];
/** Nor is "Store email". Taken for one, it would link everybody there to whoever has that mailbox. */
const SOMEWHERE = ["store", "shop", "branch", "site", "office", "department", "team", "group", "billing", "support"];

export const CANONICAL_FIELDS: CanonicalField[] = [
  {
    key: "rawUsername",
    label: "Username (as in vendor system)",
    kind: "string",
    column: "rawUsername",
    diffable: true,
    help: "Identity key. At least one of username / email is required per row.",
    aliases: [
      "username", "user name", "login", "login name", "login id", "logon name", "user id", "userid",
      "user principal name", "sam account name", "account", "account name", "account id", "user",
    ],
    phrases: ["username", "user name", "login name", "login id", "user id", "user principal name"],
    rejects: SOMEBODY_ELSE,
  },
  {
    key: "rawEmail",
    label: "Email (as in vendor system)",
    kind: "string",
    column: "rawEmail",
    diffable: true,
    help: "Identity key and the primary way rows are matched to a Person.",
    aliases: ["email", "e mail", "mail", "email address", "e mail address", "upn", "work email", "user email"],
    phrases: ["email", "e mail"],
    rejects: [
      ...SOMEBODY_ELSE, ...SOMEWHERE, "verified", "status", "type", "recovery", "secondary", "alternate",
      "personal", "home", "opt", "enabled", "sent", "notifications", "authentication",
    ],
  },
  {
    key: "fullName",
    label: "Person full name",
    kind: "string",
    column: "__personName",
    diffable: false,
    help: "Not stored on the account row; used to match or create a Person.",
    several: true,
    aliases: ["name", "full name", "fullname", "display name", "displayname", "user full name", "employee name", "person"],
    phrases: ["full name", "display name"],
    rejects: SOMEBODY_ELSE,
  },
  {
    key: "role",
    label: "Role",
    kind: "string",
    column: "role",
    diffable: true,
    several: true,
    aliases: ["role", "roles", "group", "groups", "profile", "job role", "user group", "user groups"],
    phrases: ["role", "roles", "access level"],
    rejects: ["id", "description", "date", "count", "expiry"],
  },
  {
    key: "permissionLevel",
    label: "Permission level",
    kind: "string",
    column: "permissionLevel",
    diffable: true,
    several: true,
    aliases: ["permission", "permissions", "permission level", "rights", "access rights", "privileges", "scope"],
    phrases: ["permission", "permissions"],
    rejects: ["id", "description", "date", "count"],
  },
  {
    key: "accountStatus",
    label: "Account status",
    kind: "accountStatus",
    column: "accountStatus",
    diffable: true,
    help: "Recorded as Active, Disabled or Removed. A word the register does not know is asked about.",
    aliases: [
      "status", "account status", "user status", "state", "active", "is active", "enabled", "is enabled",
      "account enabled", "blocked", "is blocked", "block credential", "suspended", "is suspended",
      "locked", "is locked", "disabled", "is disabled", "account disabled", "login disabled",
      "frozen", "is frozen", "deactivated", "is deactivated",
    ],
    phrases: ["status"],
    // Two-factor and licence columns are full of yes and no, and read as a
    // status they would call everyone without a second factor disabled. Somebody's
    // employment or training is not whether their account works either.
    rejects: [
      "2fa", "tfa", "mfa", "2sv", "otp", "factor", "step", "verification", "verified", "authentication",
      "authenticator", "sso", "enrolment", "enrollment", "billing", "license", "licence", "password",
      "email", "subscription", "payment", "order", "marital", "invite", "invitation", "sync",
      "employment", "employee", "training", "approval", "online",
    ],
  },
  {
    key: "accountCreated",
    label: "Account created",
    kind: "date",
    column: "accountCreated",
    stateColumn: "accountCreatedState",
    diffable: true,
    aliases: [
      "created", "created at", "created on", "account created", "date created", "created date",
      "creation date", "start date", "added", "added on", "date added", "joined", "member since",
      "registered", "registration date",
    ],
    phrases: ["created", "creation date", "date added", "added to"],
    rejects: ["by"],
  },
  {
    key: "accountExpiry",
    label: "Account expiry",
    kind: "date",
    column: "accountExpiry",
    stateColumn: "accountExpiryState",
    diffable: true,
    aliases: [
      "account expiry", "account expires", "account expiration", "account expiry date", "account expiration date",
      "expiry", "expires", "expires on", "expires at", "expiry date", "expiration", "expiration date",
      "valid until", "valid to",
    ],
    phrases: ["account expiry", "account expires", "account expiration", "expiry date", "expiration date", "valid until"],
    rejects: ["password", "pwd", "token", "key", "certificate", "card", "license", "licence", "session"],
  },
  {
    key: "passwordExpiry",
    label: "Password expiry",
    kind: "date",
    column: "passwordExpiry",
    stateColumn: "passwordExpiryState",
    diffable: true,
    aliases: ["password expiry", "password expires", "password expiration", "pwd expiry"],
    phrases: ["password expiry", "password expires", "password expiration", "pwd expiry"],
  },
  {
    key: "lastLogin",
    label: "Last login",
    kind: "date",
    column: "lastLogin",
    stateColumn: "lastLoginState",
    diffable: true,
    several: true,
    aliases: ["last login", "last logon", "last sign in", "last signin", "last access", "last active", "last seen", "last used"],
    phrases: [
      "last login", "last logon", "last sign in", "last signin", "last signed in", "last logged in",
      "last access", "last accessed", "last active", "last activity", "last seen", "last used",
      "last interactive sign in", "latest login", "sign in activity",
    ],
    // An attempt that failed is not a login, and an unused account attracts them.
    rejects: [
      "failed", "failure", "failures", "attempt", "attempts", "unsuccessful", "days", "ip", "location",
      "count", "method", "device", "country", "by",
    ],
  },
  {
    key: "justification",
    label: "Justification",
    kind: "string",
    column: "justification",
    diffable: true,
    // Not "notes" or "comments": a stray note recorded as the business reason
    // would clear the No justification flag without anyone giving one.
    aliases: ["justification", "business justification", "reason", "business reason", "reason for access"],
    phrases: ["justification"],
  },
];

export const CANONICAL_BY_KEY = new Map(CANONICAL_FIELDS.map((f) => [f.key, f]));

/** Canonical keys that participate in the "changed" diff and get audit rows. */
export const DIFFABLE_KEYS = CANONICAL_FIELDS.filter((f) => f.diffable).map((f) => f.key);

/** Date fields carry a FieldState so "N/A - not exposed" survives round trips. */
export const STATEFUL_FIELDS = CANONICAL_FIELDS.filter((f) => f.stateColumn);

/**
 * Which vendor flag governs each stateful field. When a vendor does not expose
 * a field, its accounts get NOT_EXPOSED rather than a misleading blank.
 */
export const VENDOR_EXPOSURE_FLAG: Record<string, string> = {
  lastLogin: "exposesLastLogin",
  passwordExpiry: "exposesPasswordExpiry",
  accountExpiry: "exposesAccountExpiry",
  accountCreated: "exposesAccountCreated",
};
