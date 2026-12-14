// For @Transform: @Type(() => Boolean) would coerce any non-empty string, including "false", to true.
export function toBoolean({ value }: { value: unknown }): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'boolean') return value;
  return value === 'true' || value === '1';
}
