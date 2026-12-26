// Importing this makes file syncs do nothing in this test process. Opening, writing, closing and
// renaming stay real and started child processes keep real syncs. Do not import it in a file that
// checks syncs or makes one fail.
import { open } from 'node:fs/promises';

const handle = await open(new URL(import.meta.url), 'r');
try {
  Object.getPrototypeOf(handle).sync = async () => {};
} finally {
  await handle.close();
}
