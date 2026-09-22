/**
 * Root-oriented tests exercise the root extension directly. A Pi child Agent
 * inherits runtime binding variables, which intentionally change the production
 * extension's behavior, so clear them only in the test runner before test
 * workers and fixture Pi processes are spawned. Keep the command override.
 */
for (const key of Object.keys(process.env)) {
  if (key.startsWith("PI_SUBAGENT_") && key !== "PI_SUBAGENT_PI_COMMAND") delete process.env[key];
}
