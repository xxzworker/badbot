import { StringEnum } from "@earendil-works/pi-ai";
import { Type, type TUnsafe } from "typebox";

/** Keep pi's provider-compatible string enum schema and TypeBox's parameter inference. */
export function stringEnum<const T extends readonly string[]>(values: T, options?: { description: string }): TUnsafe<T[number]> {
  return Type.Unsafe<T[number]>(StringEnum(values, options));
}
