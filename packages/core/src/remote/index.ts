export {
  SshManager,
  buildSshArgs,
  controlPathFor,
  mapSshError,
  quotePosix,
  quoteRemotePath,
  remotePathInside,
  type RemoteExit,
  type RemoteHostLike,
  type RemoteProcess,
  type SshCommandOptions,
  type SshCommandResult,
  type SshManagerOptions,
} from "./ssh.js";
export {
  SSH_READ_HEAD_BYTES,
  SSH_TOOL_NAME,
  createSshTool,
  describeHosts,
  findHost,
  type SshHostInfo,
  type SshToolOptions,
} from "./tool.js";
export {
  DESKTOP_TOOL_NAME,
  coordinateSpace,
  createDesktopTool,
  type DesktopToolOptions,
} from "./desktop.js";
