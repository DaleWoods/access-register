/** `next.config.ts` lets a little more through, for what is sent along with the file. */
const MAX_UPLOAD_MB = 10;

/** Why a file is too big to upload, or nothing if it is not. */
export function tooBigToSend(bytes: number): string {
  const size = bytes / 1024 / 1024;
  if (size <= MAX_UPLOAD_MB) return "";
  return (
    `This file holds ${Math.ceil(size)} MB, and no more than ${MAX_UPLOAD_MB} MB can be read. Do not split it. ` +
    "Leave out the columns that are not needed, and upload it again."
  );
}
