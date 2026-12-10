export {
  ApprovalGate,
  commandNeedsApproval,
  createApprovalGate,
  type ApprovalGateOptions,
  type ApprovalResponse,
} from "./gate.js";
export {
  assertInsideWorkspace,
  createShellToolDefinitions,
  resolveNearestExistingAncestor,
  type ShellToolOptions,
} from "./shell-tools.js";
export { SPILLED_OUTPUT_MAX_AGE_MS, sweepSpilledOutputs } from "./output-cut.js";
export { scrubSecretEnv, touchesSecretFiles } from "./child-env.js";
export {
  createTaskGrant,
  irreversibleWord,
  isPaymentUrl,
  type TaskGrant,
  type TaskGrantAction,
  type TaskGrantGate,
} from "./task-grant.js";
