// What the program of a plugin with tools exports, and what its tools are given.
// For authors, as `@oratis/deepcode/plugin`: types only, so nothing is imported
// here and a plugin needs no package to run. Guide: docs/plugins.md

/** `export default { tools: { … } }` in `index.js`. */
export interface Plugin {
  /** One function for each tool that `plugin.json` lists, under the same name. */
  tools: Record<string, PluginToolFunction>;
}

/**
 * Runs one call. The input is what the model sent. It was told your
 * `inputSchema`, but nobody checked that it kept to it.
 *
 * An error that is thrown reaches the model as the result, with its message.
 */
export type PluginToolFunction = {
  // As a method, so that you can say more about the input than `any`.
  call(
    input: Record<string, any>,
    context: PluginToolContext,
  ): string | PluginToolResult | Promise<string | PluginToolResult>;
}['call'];

export interface PluginToolResult {
  /** For the model. */
  content: string;
  isError?: boolean;
  /**
   * For people: shown in place of the text in the desktop app and the web page.
   * The model does not get it, so say everything in `content` as well.
   */
  card?: PluginCard;
}

/** A small table. Plain text, up to 200 characters each and 40 rows. */
export interface PluginCard {
  title: string;
  status?: 'ok' | 'warn' | 'bad';
  rows?: Array<{ label: string; value?: string | number; status?: 'ok' | 'warn' | 'bad' }>;
}

/**
 * Everything goes through the rules of the user, like a tool call of the model:
 * it can be refused, and it can take as long as the user needs to answer. Each
 * function needs its permission in `plugin.json`, and works only until your tool
 * has returned.
 */
export interface PluginToolContext {
  /** The folder of the session. Relative paths start here. */
  readonly cwd: string;
  /** Aborted when the user stops the turn. The program ends shortly after. */
  readonly signal: AbortSignal;
  /** The text of a file. Needs `read`. */
  read(path: string): Promise<string>;
  /** Create a file or replace what is in it. Needs `write`. */
  write(path: string, content: string): Promise<void>;
  /** Run a shell command in the sandbox of the session. Needs `run`. */
  run(command: string): Promise<PluginCommandResult>;
  /** The text of a web page, or of an API that answers to GET. Needs `fetch`. */
  fetch(url: string): Promise<string>;
}

export interface PluginCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  /** Whether there was more output than this. */
  truncated?: boolean;
}
