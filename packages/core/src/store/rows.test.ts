import type { SQLOutputValue } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { readNullableNumber, readNullableString, readNumber, readString, type Row } from "./rows.js";

function row(values: Record<string, SQLOutputValue>): Row {
  return values;
}

describe("store row readers", () => {
  it("reads nullable columns as null when SQLite returns NULL or a missing key", () => {
    // Protects repository upgrades from turning nullable schema columns into undefined values.
    expect(readNullableString(row({ value: null }), "value")).toBeNull();
    expect(readNullableString(row({}), "value")).toBeNull();
    expect(readNullableNumber(row({ value: null }), "value")).toBeNull();
    expect(readNullableNumber(row({}), "value")).toBeNull();
  });

  it("converts SQLite bigint values without losing the numeric contract", () => {
    // Protects large integer primary-key timestamps when SQLite changes its integer return mode.
    expect(readNumber(row({ value: 42n }), "value")).toBe(42);
    expect(readNullableNumber(row({ value: 42n }), "value")).toBe(42);
  });

  it("rejects wrong non-nullable column types with the column name", () => {
    // Protects data corruption from being silently accepted by store repositories.
    expect(() => readString(row({ value: 1 }), "value")).toThrow("column value: expected string");
    expect(() => readNumber(row({ value: "1" }), "value")).toThrow("column value: expected number");
  });

  it("rejects wrong nullable column types instead of coercing them", () => {
    // Protects callers from treating malformed nullable data as a valid empty value.
    expect(() => readNullableString(row({ value: 1 }), "value")).toThrow(
      "column value: expected string or NULL",
    );
    expect(() => readNullableNumber(row({ value: "1" }), "value")).toThrow(
      "column value: expected number or NULL",
    );
  });
});
