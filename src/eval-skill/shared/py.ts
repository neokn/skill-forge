/** Shared kernel: Python-repr/type-name emulation used to build error
 * messages that byte-for-byte match the ported Python scripts. Moved
 * verbatim from `utils.ts` (behavior-pinned; do not "improve"). */

/** Python's `repr()` for the value shapes that flow through this module's
 * error messages: None, strings, numbers, booleans, and lists thereof.
 * Not a general-purpose repr — only as complete as the call sites need. */
export function pyRepr(value: unknown): string {
  if (value === null || value === undefined) {
    return "None";
  }
  if (typeof value === "boolean") {
    return value ? "True" : "False";
  }
  if (typeof value === "number") {
    return String(value);
  }
  if (typeof value === "string") {
    return pyReprString(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(pyRepr).join(", ")}]`;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).map(
      ([key, val]) => `${pyReprString(key)}: ${pyRepr(val)}`,
    );
    return `{${entries.join(", ")}}`;
  }
  return String(value);
}

function pyReprString(value: string): string {
  const hasSingle = value.includes("'");
  const hasDouble = value.includes('"');
  const quote = hasSingle && !hasDouble ? '"' : "'";
  let escaped = value.replace(/\\/g, "\\\\");
  escaped = quote === "'" ? escaped.replace(/'/g, "\\'") : escaped.replace(/"/g, '\\"');
  escaped = escaped.replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t");
  return `${quote}${escaped}${quote}`;
}

/** Python's `type(x).__name__` for the value shapes that flow through this
 * module's error messages. */
export function pyTypeName(value: unknown): string {
  if (value === null || value === undefined) {
    return "NoneType";
  }
  if (typeof value === "boolean") {
    return "bool";
  }
  if (typeof value === "number") {
    return Number.isInteger(value) ? "int" : "float";
  }
  if (typeof value === "string") {
    return "str";
  }
  if (Array.isArray(value)) {
    return "list";
  }
  if (typeof value === "object") {
    return "dict";
  }
  return typeof value;
}
