/** Pages already opened stay mounted (hidden); the active one is always among them. */
export function mountedSettingsPaths(opened: readonly string[], active: string): string[] {
  return opened.includes(active) ? [...opened] : [...opened, active];
}
