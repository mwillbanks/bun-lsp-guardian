export interface Usage {
  input: number;
  cachedInput: number;
  cacheWriteInput: number | null;
  output: number;
  reasoning: number | null;
}
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function valid(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
export function readUsage(value: unknown): Usage | null {
  if (!isRecord(value)) return null;
  const {
    input_tokens: input,
    cached_input_tokens: cachedInput,
    cache_write_input_tokens: cacheWriteInput = null,
    output_tokens: output,
    reasoning_output_tokens: reasoning = null,
  } = value;
  if (
    !valid(input) ||
    !valid(cachedInput) ||
    (cacheWriteInput !== null && !valid(cacheWriteInput)) ||
    !valid(output) ||
    cachedInput > input ||
    (reasoning !== null && (!valid(reasoning) || reasoning > output))
  )
    return null;
  return { input, cachedInput, cacheWriteInput, output, reasoning };
}
