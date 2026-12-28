// Harness layer entry — tool dispatcher (mode × permission × hooks gating).
// Spec: docs/DEVELOPMENT_PLAN.md §3.15

export { dispatchToolCall, type DispatchRequest, type DispatchVerdict } from './tool-dispatcher.js';

export { runStatusLine, type StatusLinePayload } from './statusline.js';
