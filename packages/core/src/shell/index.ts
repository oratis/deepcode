// Shells that survive between tool calls.
// Spec: docs/DSH_ADOPTION_PLAN.md §1.4

export { type BackgroundCommandOptions, type JobOutput } from './command.js';
export { PersistentShell, type ShellRunResult, type ShellSessionOptions } from './session.js';
export {
  ShellRegistry,
  type CommandInfo,
  type ShellInfo,
  type ShellPolicy,
  type ShellRegistryOptions,
} from './registry.js';
