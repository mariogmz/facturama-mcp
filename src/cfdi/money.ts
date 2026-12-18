/** Round half away from zero to `dp` decimals, tolerant of binary float noise. */
export function round(value: number, dp = 2): number {
  const f = 10 ** dp;
  const scaled = Math.abs(value) * f;
  const rounded = Math.round(scaled + Number.EPSILON * scaled);
  return (Math.sign(value) * rounded) / f;
}
