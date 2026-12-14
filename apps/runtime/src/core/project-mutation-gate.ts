/** Prevent two Steward workflows in one runtime from writing the same project at once. */
import { resolve } from "node:path";

const activeProjects = new Set<string>();

export function tryAcquireProjectMutation(projectRoot: string): (() => void) | null {
  const key = resolve(projectRoot);
  if (activeProjects.has(key)) return null;
  activeProjects.add(key);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeProjects.delete(key);
  };
}
