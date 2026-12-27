// Version numbers of plugins, as far as they need to be compared.

/** Below, at or above zero, by the numbers from left to right. */
export function compareVersions(a: string, b: string): number {
  const [left, right] = [a, b].map((version) =>
    version
      .split(/[-+]/)[0]!
      .split('.')
      .map((part) => Number(part) || 0),
  ) as [number[], number[]];
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/**
 * Whether `version` is in `range`: comparisons that all have to be true, such as
 * `>=0.6.0 <1.0.0`, `^0.6.0`, `~0.6.1`, `0.6.1` or `*`. Throws for anything else.
 */
export function inVersionRange(version: string, range: string): boolean {
  return range
    .trim()
    .replace(/([<>=^~])\s+/g, '$1')
    .split(/\s+/)
    .every((part) => {
      if (part === '*' || part === '') return true;
      const [, operator, wanted] = /^(>=|<=|>|<|=|\^|~)?v?(\d+(?:\.\d+){0,2})$/.exec(part) ?? [];
      if (!wanted) throw new Error(`"${range}" is not a range of versions`);
      const order = compareVersions(version, wanted);
      switch (operator) {
        case '>=':
          return order >= 0;
        case '<=':
          return order <= 0;
        case '>':
          return order > 0;
        case '<':
          return order < 0;
        case '^':
        case '~':
          return order >= 0 && compareVersions(version, nextBreaking(wanted, operator)) < 0;
        default:
          return order === 0;
      }
    });
}

function nextBreaking(version: string, operator: '^' | '~'): string {
  const [major = 0, minor = 0, patch = 0] = version.split('.').map(Number);
  if (operator === '~') return `${major}.${minor + 1}.0`;
  if (major > 0) return `${major + 1}.0.0`;
  return minor > 0 ? `0.${minor + 1}.0` : `0.0.${patch + 1}`;
}
