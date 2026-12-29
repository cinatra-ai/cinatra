// Git hands a hook, and all that the hook starts, variables that name the caller's
// repository (GIT_DIR, GIT_INDEX_FILE, ...). They win over the working folder, so a
// test that makes a repository of its own would write into the caller's. A vitest
// config imports this file, so its tests start without them. A test that needs one
// sets it itself.
for (const name of Object.keys(process.env)) {
  if (name.startsWith("GIT_")) delete process.env[name];
}
