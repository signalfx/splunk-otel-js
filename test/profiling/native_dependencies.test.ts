/*
 * Copyright Splunk Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { basename, resolve } from 'node:path';
import { it } from 'node:test';

it(
  'the Linux native addon avoids unsupported runtime dependencies',
  { skip: process.platform !== 'linux' },
  (t) => {
    // Inspect the exact build/prebuild selected by the production loader,
    // without loading it: a GLIBCXX mismatch can itself prevent loading.
    const binary: string = require('node-gyp-build').path(
      resolve(__dirname, '../..')
    );
    const result = spawnSync(
      'readelf',
      ['--dynamic', '--dyn-syms', '--syms', '--wide', '--demangle', binary],
      {
        encoding: 'utf8',
        env: { ...process.env, LC_ALL: 'C' },
        timeout: 10_000,
        maxBuffer: 4 * 1024 * 1024,
      }
    );
    if (
      (result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
    ) {
      t.skip(
        'readelf is unavailable; install binutils to check native dependencies'
      );
      return;
    }
    assert.ifError(result.error);
    assert.equal(
      result.status,
      0,
      `readelf failed for ${binary}: ${result.stderr}`
    );
    assert.match(result.stdout, /Dynamic section/);
    // Linkers can express eager binding as DT_BIND_NOW, DF_BIND_NOW, or DF_1_NOW.
    assert.ok(
      /^\s*0x[\da-f]+\s+(?:\(BIND_NOW\)|\(FLAGS\)[^\n]*\bBIND_NOW\b|\(FLAGS_1\)[^\n]*\bNOW\b)/m.test(
        result.stdout
      ),
      `Linux addon ${binary} must resolve symbols at load time before SIGPROF can run`
    );
    assert.match(result.stdout, /Symbol table '\.dynsym'/);

    const dependencies = [
      ...result.stdout.matchAll(/\(NEEDED\).*\[([^\]]+)\]/g),
    ].map((match) => match[1]);
    const forbiddenDependencies = dependencies.filter((dependency) =>
      /^lib(?:stdc\+\+|c\+\+(?:abi)?)\.so(?:\.|$)/.test(basename(dependency))
    );
    const undefinedSymbols = [
      ...result.stdout.matchAll(/\bUND[ \t]+(.+)$/gm),
    ].map((match) => match[1]);
    const forbiddenSymbols = undefinedSymbols.filter(
      (symbol) =>
        // Demangling also catches substitutions such as _ZNSa... (allocator)
        // in unversioned imports on musl or imports relying on Node's runtime.
        // Only inspect the declared name: Node/V8 parameter types can contain
        // std:: without making the imported function a standard-library API.
        /@(?:GLIBCXX_|CXXABI_)/.test(symbol) ||
        symbol.startsWith('std::') ||
        symbol.startsWith('operator new') ||
        symbol.startsWith('operator delete') ||
        symbol.startsWith('__gxx_personality_') ||
        /^__cxa_(?:allocate_exception|free_exception|begin_catch|end_catch|throw|rethrow|guard_acquire|guard_release|guard_abort|pure_virtual|deleted_virtual)(?:@|$)/.test(
          symbol
        )
    );

    // Unresolved Node/V8 symbols are expected for an addon. In particular,
    // do not reject ordinary libc imports such as __cxa_atexit/finalize.
    assert.deepEqual(
      [...forbiddenDependencies, ...forbiddenSymbols],
      [],
      `${binary} introduces a C++ runtime dependency; remove STL/runtime imports instead of depending on the host's libstdc++ version`
    );
    // V8's private clock functions are not guaranteed exports of Node builds.
    // Keep the local clock implementation independent of those symbols,
    // without constraining which libc clock implementation the linker uses.
    assert.deepEqual(
      undefinedSymbols.filter((symbol) =>
        symbol.startsWith('v8::base::TimeTicks::')
      ),
      [],
      `${binary} imports V8's private TimeTicks clock; use the local clock implementation instead of requiring an internal Node/V8 export`
    );
    if (process.arch === 'arm64') {
      // GCC can link outlined atomic helpers into the addon itself. Checking
      // only undefined imports would miss those helpers, so inspect .symtab
      // too when present, as it is in native correctness CI's source builds.
      if (!/Symbol table '\.symtab'/.test(result.stdout)) {
        t.diagnostic(
          'The addon is stripped; statically linked ARM64 atomic helpers hidden from .dynsym cannot be audited without an unstripped build'
        );
      }
      const symbols = [
        ...result.stdout.matchAll(/^[ \t]*\d+:[ \t]+(?:\S+[ \t]+){6}(\S+)/gm),
      ].map((match) => match[1]);
      const atomicHelpers = symbols.filter((symbol) =>
        /^__(?:aarch64_(?:cas|swp|ldadd|ldclr|ldeor|ldset)|atomic_)/.test(
          symbol
        )
      );
      assert.deepEqual(
        [...new Set(atomicHelpers)],
        [],
        `${binary} contains out-of-line atomic helpers; keep ARM64 sampling atomics inline without compiler runtime calls`
      );
    }
    t.diagnostic(`Inspected ${binary}`);
  }
);

it(
  'the macOS SIGPROF addon resolves symbols when loaded',
  { skip: process.platform !== 'darwin' },
  (t) => {
    if (!require('../../src/native_ext').signalSampling.isSupported()) return;
    const binary: string = require('node-gyp-build').path(
      resolve(__dirname, '../..')
    );
    const result = spawnSync('otool', ['-hvl', binary], { encoding: 'utf8' });
    if (
      (result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
    ) {
      t.skip('Requires otool to inspect Mach-O bindings');
      return;
    }
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    const lazySize = /^\s*lazy_bind_size\s+(\d+)$/m.exec(result.stdout);
    assert.ok(
      /\b(BINDATLOAD|LC_DYLD_CHAINED_FIXUPS)\b/.test(result.stdout) ||
        lazySize?.[1] === '0',
      `macOS addon ${binary} must resolve symbols at load time before SIGPROF can run`
    );
  }
);
