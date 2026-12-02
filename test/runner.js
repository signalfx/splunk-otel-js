const { execFileSync, spawn } = require('node:child_process');
const fs = require('fs');
const path = require('path');

// Function to recursively find files
function findTestFiles(dir, fileList = []) {
  const files = fs.readdirSync(dir);

  files.forEach((file) => {
    const filePath = path.join(dir, file);
    const stat = fs.statSync(filePath);

    if (stat.isDirectory()) {
      findTestFiles(filePath, fileList);
    } else if (filePath.endsWith('.test.ts')) {
      fileList.push(filePath);
    }
  });

  return fileList;
}

let testDir;
if (process.env.TEST_DIR) {
  testDir = path.resolve(__dirname, process.env.TEST_DIR);
} else {
  testDir = __dirname;
}
// Find all test files in the ./test directory (or custom path if TEST_DIR is set)
let testFiles = findTestFiles(testDir);
let extraArgs = [];

if (process.argv.length > 2) {
  const patterns = process.argv.slice(2);
  let filePatterns = [];

  for (const p of patterns) {
    if (p.startsWith('--')) {
      extraArgs.push(p);
    } else {
      filePatterns.push(p);
    }
  }

  testFiles = testFiles.filter((path) => {
    for (const pattern of filePatterns) {
      if (path.includes(pattern)) {
        return true;
      }
    }

    return false;
  });
}

const args = [
  '--require',
  'ts-node/register/transpile-only',
  '--test',
  '--test-reporter',
  'spec',
  ...extraArgs,
  ...testFiles,
];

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

console.log(args);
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
