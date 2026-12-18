// After a chain write this backend performed, the menu copy has to land before the client is told it succeeded.
// Retries are the copy write only. They do not submit the chain transaction again.

const ATTEMPTS = 6;
const DELAY_MS = 400;

export async function commitPublicCopy(label: string, write: () => Promise<void>): Promise<void> {
  let last: unknown;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    try {
      await write();
      return;
    } catch (e) {
      last = e;
      if (attempt < ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, DELAY_MS * attempt));
      }
    }
  }
  const message = last instanceof Error ? last.message : String(last);
  throw new Error(`${label}: the chain write succeeded but the stored copy was not updated (${message})`);
}
