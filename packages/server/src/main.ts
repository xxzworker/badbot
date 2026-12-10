import { nodeVersionProblem, quietSqliteWarning } from "./node-version.js";

// Checked before anything else loads: on an older Node a dependency fails while it is being linked,
// with an error that does not name the version.
const problem = nodeVersionProblem(process.versions.node);
if (problem !== undefined) {
  process.stderr.write(problem);
  process.exit(1);
}
quietSqliteWarning();

const { startServer } = await import("./runtime/startup.js");
const { startupProblem } = await import("./startup-problem.js");
try {
  await startServer();
} catch (error) {
  const message = startupProblem(error);
  if (message === undefined) throw error;
  process.stderr.write(message);
  process.exit(1);
}
