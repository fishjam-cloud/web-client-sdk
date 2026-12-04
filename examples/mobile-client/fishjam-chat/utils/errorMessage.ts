/**
 * Native modules often reject with plain `{ name, message }` objects rather
 * than `Error` instances, so read `message` from either.
 */
export function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (
    typeof e === 'object' &&
    e !== null &&
    'message' in e &&
    typeof e.message === 'string'
  ) {
    return e.message;
  }
  return String(e);
}
