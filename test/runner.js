const { execFileSync, spawn } = require('node:child_process');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');

function findTestFiles(dir, fileList = []) {
  for (const file of fs.readdirSync(dir, { withFileTypes: true })) {
    if (file.name === 'node_modules' || file.name === 'build') continue;
    const filePath = path.join(dir, file.name);
    if (file.isDirectory()) {
      findTestFiles(filePath, fileList);
    } else if (file.isFile() && file.name.endsWith('.test.ts')) {
      fileList.push(filePath);
    }
  }
  return fileList;
}

function buildTests(outputDir) {
  const compilerPackage = require('typescript/package.json');
  const compilerDir = path.dirname(require.resolve('typescript/package.json'));
  const compiler = path.resolve(compilerDir, compilerPackage.bin.tsc);
  execFileSync(
    process.execPath,
    [compiler, '-p', 'tsconfig.test.json', '--outDir', outputDir],
    { cwd: root, stdio: 'inherit' }
  );

  for (const fixture of [
    'package.json',
    'instrument.js',
    'test/configuration/example-config.yaml',
    'test/configuration/example-env-config.yaml',
    'test/instrumentation/httpdc/fixtures/server-cert.pem',
    'test/instrumentation/httpdc/fixtures/server-key.pem',
    'test/profiling/fixtures/signal_reader_ownership.cpp',
    'test/profiling/profile.json',
  ]) {
    fs.copyFileSync(path.join(root, fixture), path.join(outputDir, fixture));
  }
  fs.cpSync(
    path.join(root, 'src/native_ext'),
    path.join(outputDir, 'src/native_ext'),
    {
      recursive: true,
      filter: (file) => !file.endsWith('.ts'),
    }
  );

  // The staged package resolves the same dependencies and native build as the checkout.
  for (const dir of [
    'node_modules',
    'prebuilds',
    'build/Release',
    'build/Debug',
  ]) {
    const source = path.join(root, dir);
    if (!fs.existsSync(source)) continue;
    const destination = path.join(outputDir, dir);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.symlinkSync(source, destination, 'junction');
  }
  fs.symlinkSync(
    path.join(outputDir, 'src'),
    path.join(outputDir, 'lib'),
    'junction'
  );
}

const testDir = path.resolve(__dirname, process.env.TEST_DIR ?? '.');
const extraArgs = [];
const filePatterns = [];
for (const arg of process.argv.slice(2)) {
  if (arg.startsWith('--')) extraArgs.push(arg);
  else filePatterns.push(arg.replaceAll('\\', '/'));
}
const testFiles = findTestFiles(testDir).filter(
  (file) =>
    filePatterns.length === 0 ||
    filePatterns.some((pattern) => file.replaceAll('\\', '/').includes(pattern))
);
if (testFiles.length === 0) throw new Error('No test files matched');

const timeoutMs = Number(process.env.TEST_RUNNER_TIMEOUT_MS ?? 10 * 60_000);
if (
  !Number.isInteger(timeoutMs) ||
  timeoutMs < 1 ||
  timeoutMs > 2_147_483_647
) {
  throw new RangeError(
    'TEST_RUNNER_TIMEOUT_MS must be an integer between 1 and 2147483647'
  );
}

const buildDir = path.join(root, 'build');
fs.mkdirSync(buildDir, { recursive: true });
const outputDir = fs.mkdtempSync(path.join(buildDir, 'test-runtime-'));
process.once('exit', () =>
  fs.rmSync(outputDir, { recursive: true, force: true })
);
buildTests(outputDir);

const compiledTests = testFiles.map((file) =>
  path.join(outputDir, path.relative(root, file).replace(/\.ts$/, '.js'))
);
const args = [
  '--enable-source-maps',
  '--test',
  '--test-reporter',
  'spec',
  ...extraArgs,
  ...compiledTests,
];
const isWindows = process.platform === 'win32';
const testProcess = spawn(process.execPath, args, {
  // A separate POSIX process group lets the deadline reach blocked workers.
  detached: !isWindows,
  stdio: ['ignore', 'inherit', 'inherit'],
  windowsHide: true,
});

let stopping = false;
function stopRun(message, exitCode = 1) {
  if (stopping) return;
  stopping = true;
  process.exitCode = exitCode;
  console.error(message);

  const pid = testProcess.pid;
  if (!pid) return;
  try {
    if (!isWindows) {
      process.kill(-pid, 'SIGKILL');
    } else if (
      testProcess.exitCode === null &&
      testProcess.signalCode === null
    ) {
      execFileSync('taskkill.exe', ['/pid', String(pid), '/t', '/f'], {
        timeout: 5_000,
        windowsHide: true,
      });
    }
  } catch (error) {
    if (error.code !== 'ESRCH') {
      console.error(
        `Could not terminate the test process tree: ${error.message}`
      );
      if (!testProcess.kill('SIGKILL')) testProcess.unref();
    }
  }
}

const deadline = setTimeout(
  () => stopRun(`Test run timed out after ${timeoutMs} ms`),
  timeoutMs
).unref();
function onSignal(signal) {
  stopRun(`Test run interrupted by ${signal}`, signal === 'SIGINT' ? 130 : 143);
}
process.on('SIGINT', onSignal);
process.on('SIGTERM', onSignal);
testProcess.once('error', (error) =>
  stopRun(`Failed to run node --test: ${error.message}`)
);
testProcess.once('close', (code, signal) => {
  clearTimeout(deadline);
  process.off('SIGINT', onSignal);
  process.off('SIGTERM', onSignal);
  if (signal) stopRun(`node --test terminated by ${signal}`);
  else if (!stopping) process.exitCode = code ?? 1;
});
