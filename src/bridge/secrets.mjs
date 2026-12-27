// Reads secret lines (hub token, then DSH launch URL) from piped stdin so they never appear in
// argv or the process list.
import process from 'node:process';
import { createInterface } from 'node:readline';

export async function readSecretStdin(needHubToken, needDshUrl) {
  const count = (needHubToken ? 1 : 0) + (needDshUrl ? 1 : 0);
  if (!count) return [];
  if (process.stdin.isTTY) {
    throw new Error('--hub-token-stdin/--dsh-url-stdin require piped stdin');
  }
  const lines = [];
  const reader = createInterface({ input: process.stdin, crlfDelay: Infinity });
  try {
    for await (const line of reader) {
      lines.push(line);
      if (lines.length >= count) break;
    }
  } finally {
    reader.close();
  }
  if (lines.length < count) {
    throw new Error('stdin did not provide the required secret lines');
  }
  return lines;
}
