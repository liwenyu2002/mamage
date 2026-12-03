// Keep requests attached to the workspace displayed in this tab, including the legacy workspace.
export function workspaceHeaders(unitId) {
  return { 'x-mamage-unit-id': String(unitId || 'legacy') };
}
