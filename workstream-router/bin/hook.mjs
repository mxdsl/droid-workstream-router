export function runHook({
  platform = process.platform,
  spawn,
  execPath = process.execPath,
  wsrPath,
  env = process.env,
} = {}) {
  if (platform !== 'win32' && platform !== 'darwin' && platform !== 'linux') return false;
  const child = spawn(execPath, [wsrPath, 'tick'], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env,
  });
  child.on('error', () => {});
  child.unref();
  return true;
}

let invoked = false;
try {
  const [{ fileURLToPath, pathToFileURL }, fs, path] = await Promise.all([
    import('node:url'),
    import('node:fs'),
    import('node:path'),
  ]);
  const argv1 = process.argv[1];
  if (argv1) {
    if (pathToFileURL(argv1).href === import.meta.url) {
      invoked = true;
    } else {
      try {
        invoked = fs.realpathSync(argv1) === fs.realpathSync(fileURLToPath(import.meta.url));
      } catch {}
    }
  }
  if (invoked) {
    const mute = (_chunk, _enc, cb) => {
      if (typeof _enc === 'function') _enc();
      else if (typeof cb === 'function') cb();
      return true;
    };
    try { process.stdout.write = mute; } catch {}
    try { process.stderr.write = mute; } catch {}
    const wsrPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'wsr.mjs');
    if (fs.existsSync(wsrPath)) {
      const { spawn } = await import('node:child_process');
      runHook({
        platform: process.platform,
        spawn,
        execPath: process.execPath,
        wsrPath,
        env: process.env,
      });
    }
  }
} catch {}
if (invoked) process.exit(0);
