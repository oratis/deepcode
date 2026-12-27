/** Colors, and whatever else a terminal would act on. */
const TERMINAL =
  // eslint-disable-next-line no-control-regex
  /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|[\0-\x08\x0b\x0c\x0e-\x1f\x7f\ufeff]/g;

/** What a program wrote for a terminal, as text that is safe to show in one. */
export const plainText = (output: string): string => output.replace(TERMINAL, '');
