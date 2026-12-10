/** Make discriminated-union switches fail at compile time when a case is added. */
export function assertNever(value: never): never {
  throw new Error(`Unexpected discriminant: ${String(value)}`);
}
