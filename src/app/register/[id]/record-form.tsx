import type { AccessRecord, VendorInstance } from "@prisma/client";
import { DateField } from "@/components/date-field";
import { Card } from "@/components/ui";
import { ACCOUNT_FIELDS, fingerprint } from "@/lib/edits";
import { confirmRecord, markRecordRemoved, updateRecord } from "@/app/actions/records";

/**
 * Edit form for one register row.
 *
 * Each date has a companion control so an operator can say "this vendor does not
 * expose this" explicitly, rather than leaving a blank that reads as unfinished
 * work. Who the account belongs to is not here: it has a panel of its own.
 */

export function RecordForm({
  record,
  instances,
  editable,
}: {
  record: AccessRecord;
  instances: VendorInstance[];
  editable: boolean;
}) {
  const seen = fingerprint(record, ACCOUNT_FIELDS);
  return (
    <Card
      title="Account details"
      actions={
        editable ? (
          <div className="flex gap-2">
            <form action={confirmRecord}>
              <input type="hidden" name="id" value={record.id} />
              <input type="hidden" name="seen" value={seen} />
              <button className="btn-secondary btn-sm" type="submit">
                Confirm as correct
              </button>
            </form>
            {record.accountStatus !== "REMOVED" ? (
              <form action={markRecordRemoved}>
                <input type="hidden" name="id" value={record.id} />
                <button className="btn-danger btn-sm" type="submit">
                  Mark removed
                </button>
              </form>
            ) : null}
          </div>
        ) : null
      }
    >
      <form key={seen} action={updateRecord} className="card-body grid gap-4 md:grid-cols-2">
        <input type="hidden" name="id" value={record.id} />
        <input type="hidden" name="seen" value={seen} />

        <Text label="Username" name="rawUsername" defaultValue={record.rawUsername} disabled={!editable} />
        <Text label="Email" name="rawEmail" type="email" defaultValue={record.rawEmail} disabled={!editable} />
        <Text label="Role" name="role" defaultValue={record.role} disabled={!editable} />
        <Text
          label="Permission level"
          name="permissionLevel"
          defaultValue={record.permissionLevel}
          disabled={!editable}
          hint="Use where the named role is not specific enough."
        />

        <div>
          <label className="label">Account status</label>
          <select
            name="accountStatus"
            defaultValue={record.accountStatus}
            className="input"
            disabled={!editable}
          >
            <option value="ACTIVE">Active</option>
            <option value="DISABLED">Disabled</option>
            <option value="REMOVED">Removed</option>
          </select>
        </div>

        {instances.length ? (
          <div>
            <label className="label">Instance</label>
            <select
              name="instanceId"
              defaultValue={record.instanceId ?? ""}
              className="input"
              disabled={!editable}
            >
              <option value="">None</option>
              {instances.map((instance) => (
                <option key={instance.id} value={instance.id}>
                  {instance.name}
                </option>
              ))}
            </select>
          </div>
        ) : (
          <input type="hidden" name="instanceId" value={record.instanceId ?? ""} />
        )}

        <DateField
          label="Last login"
          name="lastLogin"
          value={record.lastLogin}
          state={record.lastLoginState}
          none="Never signed in"
          disabled={!editable}
        />
        <DateField
          label="Account created"
          name="accountCreated"
          value={record.accountCreated}
          state={record.accountCreatedState}
          disabled={!editable}
        />
        <DateField
          label="Account expiry"
          name="accountExpiry"
          value={record.accountExpiry}
          state={record.accountExpiryState}
          none="Does not expire"
          disabled={!editable}
        />
        <DateField
          label="Password expiry"
          name="passwordExpiry"
          value={record.passwordExpiry}
          state={record.passwordExpiryState}
          none="Does not expire"
          disabled={!editable}
        />

        <div className="md:col-span-2">
          <label className="label">Justification — why do they have this access?</label>
          <textarea
            name="justification"
            defaultValue={record.justification}
            rows={3}
            className="input"
            disabled={!editable}
          />
        </div>

        {editable ? (
          <div className="md:col-span-2">
            <button type="submit" className="btn-primary">
              Save changes
            </button>
            <span className="ml-3 text-xs text-slate-500">
              Saving also stamps this row as confirmed today.
            </span>
          </div>
        ) : null}
      </form>
    </Card>
  );
}

function Text({
  label,
  name,
  defaultValue,
  disabled,
  type = "text",
  hint,
}: {
  label: string;
  name: string;
  defaultValue: string;
  disabled: boolean;
  type?: string;
  hint?: string;
}) {
  return (
    <div>
      <label className="label">{label}</label>
      <input name={name} type={type} defaultValue={defaultValue} className="input" disabled={disabled} />
      {hint ? <p className="mt-1 text-[11px] text-slate-400">{hint}</p> : null}
    </div>
  );
}
