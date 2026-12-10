import type { SQLOutputValue } from "node:sqlite";

export type Row = Record<string, SQLOutputValue>;

export function readString(row: Row, column: string): string {
  const value = row[column];
  if (typeof value !== "string") {
    throw new TypeError(`column ${column}: expected string, got ${describe(value)}`);
  }
  return value;
}

export function readNullableString(row: Row, column: string): string | null {
  const value = row[column];
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value !== "string") {
    throw new TypeError(`column ${column}: expected string or NULL, got ${describe(value)}`);
  }
  return value;
}

export function readNumber(row: Row, column: string): number {
  const value = row[column];
  if (typeof value === "number") {
    return value;
  }
  if (typeof value === "bigint") {
    return Number(value);
  }
  throw new TypeError(`column ${column}: expected number, got ${describe(value)}`);
}

export function readNullableNumber(row: Row, column: string): number | null {
  const value = row[column];
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "number") {
    return value;
  }
  if (typeof value === "bigint") {
    return Number(value);
  }
  throw new TypeError(`column ${column}: expected number or NULL, got ${describe(value)}`);
}

function describe(value: SQLOutputValue | undefined): string {
  if (value === undefined) {
    return "missing";
  }
  if (value === null) {
    return "NULL";
  }
  return typeof value;
}
