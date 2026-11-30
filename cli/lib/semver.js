// SemVer precedence: build metadata is ignored and numeric
// identifiers are compared without coercing them to imprecise JS numbers.
export function parseSemver(version) {
  if (typeof version !== 'string') return null;
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(version);
  if (!match || match[0] !== version) return null;
  return { core: match.slice(1, 4).map(BigInt), pre: match[4]?.split('.') };
}

export function compareSemver(target, current) {
  for (let i = 0; i < 3; i++) {
    if (target.core[i] !== current.core[i]) return target.core[i] > current.core[i] ? 1 : -1;
  }
  if (!target.pre || !current.pre) return target.pre ? -1 : current.pre ? 1 : 0;
  for (let i = 0; i < Math.max(target.pre.length, current.pre.length); i++) {
    const a = target.pre[i], b = current.pre[i];
    if (a === b) continue;
    if (a === undefined || b === undefined) return a === undefined ? -1 : 1;
    const aNumeric = /^\d+$/.test(a), bNumeric = /^\d+$/.test(b);
    if (aNumeric && bNumeric) return BigInt(a) > BigInt(b) ? 1 : -1;
    if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
    return a > b ? 1 : -1;
  }
  return 0;
}
