// Raw calibration previews retain only structure. Keys can contain paths too.
export function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.values(value).map((entry, index) => [
        "field" + index,
        redact(entry),
      ]),
    );
  return value === null ? null : "[redacted]";
}
