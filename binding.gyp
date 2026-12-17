{
  "targets": [{
    "target_name": "metrics",
    "variables": {
      "cppstd_ver": "<!(node -pe \"(() => {let v = parseInt(process.versions.node.split('.')[0]); if (v >= 23) return 20; else if (v >= 20) return 17; else return 11;})()\")"
    },
    "sources": [
      "src/native_ext/util/arena.cpp",
      "src/native_ext/util/hex.cpp",
      "src/native_ext/module.cpp",
      "src/native_ext/metrics.cpp",
      "src/native_ext/memory_profiling.cpp",
      "src/native_ext/profiling.cpp",
      "src/native_ext/context_sampling.cpp",
      "src/native_ext/signal_context_reader.cpp",
      "src/native_ext/signal_sampling.cpp",
      "src/native_ext/util/modp_numtoa.cpp",
      "src/native_ext/util/platform.cpp",
      "src/native_ext/xxhash/xxhash.cpp"
    ],
    "include_dirs": [
      "<!(node -e \"require('nan')\")"
    ],
    "conditions": [
      ["OS == 'linux'", {
        "cflags": [
          "-std=c++<(cppstd_ver)",
          "-Wall",
          "-Werror"
        ],
        "cflags_cc": [
          "-Wno-attributes",
          "-Wno-deprecated-declarations"
        ],
        "ldflags": [
          "-Wl,--as-needed",
          # Avoid lazy symbol resolution in the SIGPROF handler.
          "-Wl,-z,now"
        ]
      }],
      ["OS == 'win'", {
        "cflags": [
          "/WX"
        ],
        "defines": [
          "NOMINMAX",
          "_WIN32_WINNT=0x0602"
        ],
        "msvs_settings": {
          "VCCLCompilerTool": {
            "AdditionalOptions": [
              "-std:c++<(cppstd_ver)"
            ]
          }
        }
      }],
      ["OS == 'mac'", {
        "xcode_settings": {
          # Xcode 27's libc++ requires macOS 11 or later.
          "MACOSX_DEPLOYMENT_TARGET": "11.0",
          "OTHER_LDFLAGS": [
            # Resolve addon symbols before any SIGPROF handler can call them.
            "-Wl,-bind_at_load",
            "-nostdlib++"
          ],
          "OTHER_CFLAGS": [
            "-std=c++20",
            "-Wall",
            "-Werror",
            "-Wno-deprecated-declarations"
          ]
        },
      }],
    ]
  }]
}
