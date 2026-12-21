#include "hex.h"
#include <string.h>

namespace {
constexpr int8_t kHexDigits[256] = {
  -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
  -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
  0,  1,  2,  3,  4,  5,  6,  7,  8,  9,  -1, -1, -1, -1, -1, -1, -1, 10, 11, 12, 13, 14, 15, -1,
  -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
  -1, 10, 11, 12, 13, 14, 15, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
  -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
  -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
  -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
  -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
  -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
  -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
};

inline int8_t HexToInt(char c) { return kHexDigits[uint8_t(c)]; }

} // namespace

bool HexToBinary(const char* hex, size_t hex_len, uint8_t* buffer, size_t buffer_size) {
  memset(buffer, 0, buffer_size);

  if (hex_len > buffer_size * 2) {
    return false;
  }

  int64_t hex_size = int64_t(hex_len);
  int64_t buffer_pos = int64_t(buffer_size) - (hex_size + 1) / 2;
  int64_t last_hex_pos = hex_size - 1;

  // A non-hex digit maps to 0xff. Track it while decoding in one pass.
  uint8_t digits = 0;
  int64_t i = 0;
  for (; i < last_hex_pos; i += 2) {
    const uint8_t high = HexToInt(hex[i]);
    const uint8_t low = HexToInt(hex[i + 1]);
    digits |= high | low;
    buffer[buffer_pos++] = static_cast<uint8_t>((high << 4) | low);
  }

  if (i == last_hex_pos) {
    const uint8_t last = HexToInt(hex[i]);
    digits |= last;
    buffer[buffer_pos] = last;
  }

  return digits != UINT8_MAX;
}
