// Comparing versions by semver precedence (https://semver.org, section 11).

/** A version, build metadata aside. */
const VERSION =
  /^(?<major>0|[1-9]\d*)\.(?<minor>0|[1-9]\d*)\.(?<patch>0|[1-9]\d*)(?:-(?<prerelease>[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
/** A prerelease identifier that is compared as a number. */
const NUMBER = /^\d+$/;
/** A number semver does not allow. */
const LEADING_ZERO = /^0\d+$/;

/** What an order is told by: negative, zero or positive, as `sort` takes it. */
type Order = -1 | 0 | 1;

/** A version's parts, as compared. */
interface Version {
  /** Major, minor and patch. */
  release: string[];
  /** The prerelease identifiers; none for a release. */
  prerelease: string[];
}

/**
 * Reads a version.
 *
 * @param text - The version.
 * @returns Its parts, or null when it is not semver.
 */
function parseVersion(text: string): Version | null {
  const groups = VERSION.exec(text)?.groups;
  if (!groups) {
    return null;
  }
  const { major = '', minor = '', patch = '', prerelease } = groups;
  const identifiers = prerelease?.split('.') ?? [];
  const isInvalid = identifiers.some((identifier) => LEADING_ZERO.test(identifier));
  return isInvalid ? null : { release: [major, minor, patch], prerelease: identifiers };
}

/**
 * Orders two values of one type.
 *
 * @param a - One.
 * @param b - The other.
 * @returns Their order.
 */
function orderOf<T extends string | bigint>(a: T, b: T): Order {
  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
}

/**
 * Orders two identifiers: numbers by value and before words, words by ASCII order.
 *
 * @param a - One.
 * @param b - The other.
 * @returns Their order.
 */
function compareIdentifiers(a: string, b: string): Order {
  const isNumberA = NUMBER.test(a);
  const isNumberB = NUMBER.test(b);
  if (isNumberA && isNumberB) {
    return orderOf(BigInt(a), BigInt(b));
  }
  if (isNumberA || isNumberB) {
    return isNumberA ? -1 : 1;
  }
  return orderOf(a, b);
}

/**
 * Orders two lists of identifiers: by the first that differs, else the shorter one first.
 *
 * @param a - One.
 * @param b - The other.
 * @returns Their order.
 */
function compareLists(a: readonly string[], b: readonly string[]): Order {
  for (const [index, identifier] of a.entries()) {
    const other = b[index];
    if (other === undefined) {
      return 1;
    }
    const order = compareIdentifiers(identifier, other);
    if (order !== 0) {
      return order;
    }
  }
  return a.length < b.length ? -1 : 0;
}

/**
 * Orders two versions by semver precedence, which leaves build metadata out.
 *
 * @param a - One.
 * @param b - The other.
 * @returns -1 when `a` is older, 1 when it is newer, 0 when neither, or null when one of them is not semver.
 */
export function compareVersions(a: string, b: string): Order | null {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) {
    return null;
  }
  const releaseOrder = compareLists(left.release, right.release);
  if (releaseOrder !== 0) {
    return releaseOrder;
  }
  const isReleaseLeft = left.prerelease.length === 0;
  const isReleaseRight = right.prerelease.length === 0;
  if (isReleaseLeft === isReleaseRight) {
    return compareLists(left.prerelease, right.prerelease);
  }
  // A release comes after its prereleases.
  return isReleaseLeft ? 1 : -1;
}
