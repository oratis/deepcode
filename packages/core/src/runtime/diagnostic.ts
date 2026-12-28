/** Something that is missing or wrong, though the runtime works without it. */
export interface RuntimeDiagnostic {
  source: 'config' | 'mcp' | 'plugin';
  code: string;
  severity: 'warning' | 'error';
  message: string;
}
