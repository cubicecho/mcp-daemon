/**
 * Tells whether any process has a pid.
 *
 * @param pid - The process id.
 * @returns True when one has.
 */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
