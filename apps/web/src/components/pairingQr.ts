// The pairing URI is a bearer credential. Encode it locally, with no network
// requests. Version 6-L holds 134 UTF-8 bytes in two equal data blocks.
const size = 41;
const blockSize = 68;
const paritySize = 18;

function product(a: number, b: number) {
  let value = 0;
  for (let bit = 7; bit >= 0; bit--) {
    value = (value << 1) ^ (value & 128 ? 0x11d : 0);
    if ((b >> bit) & 1) value ^= a;
  }
  return value;
}

function parity(data: number[]) {
  // Reed-Solomon generator over GF(256), roots alpha^0 through alpha^17.
  const divisor = Array<number>(paritySize).fill(0);
  divisor[paritySize - 1] = 1;
  let root = 1;
  for (let i = 0; i < paritySize; i++) {
    for (let j = 0; j < paritySize; j++)
      divisor[j] = product(divisor[j]!, root) ^ (divisor[j + 1] ?? 0);
    root = product(root, 2);
  }
  const rem = Array<number>(paritySize).fill(0);
  for (const byte of data) {
    const factor = byte ^ rem.shift()!;
    rem.push(0);
    for (let j = 0; j < paritySize; j++) rem[j] = rem[j]! ^ product(divisor[j]!, factor);
  }
  return rem;
}

export function pairingQr(uri: string) {
  const bytes = new TextEncoder().encode(uri);
  if (bytes.length > blockSize * 2 - 2) return null;
  // Byte mode, eight-bit length, data and four-bit terminator.
  const data = [0x40 | (bytes.length >> 4)];
  let carry = bytes.length << 4;
  for (const byte of bytes) {
    data.push((carry & 0xf0) | (byte >> 4));
    carry = byte << 4;
  }
  data.push(carry & 0xf0);
  for (let pad = 0; data.length < blockSize * 2; pad++) data.push(pad % 2 ? 0x11 : 0xec);
  const blocks = [data.slice(0, blockSize), data.slice(blockSize)];
  const codewords: number[] = [];
  for (const [left, right] of [blocks, blocks.map(parity)]) {
    left!.forEach((byte, i) => codewords.push(byte, right![i]!));
  }

  const cells = Array<number>(size * size).fill(-1);
  const set = (x: number, y: number, bit: number) => {
    cells[y * size + x] = bit;
  };
  for (let i = 0; i < size; i++) {
    set(i, 6, 1 - (i % 2));
    set(6, i, 1 - (i % 2));
  }
  for (const [cx, cy] of [
    [3, 3],
    [size - 4, 3],
    [3, size - 4],
  ] as const) {
    for (let y = -4; y <= 4; y++)
      for (let x = -4; x <= 4; x++) {
        const radius = Math.max(Math.abs(x), Math.abs(y));
        if (cx + x >= 0 && cx + x < size && cy + y >= 0 && cy + y < size)
          set(cx + x, cy + y, Number(radius !== 2 && radius !== 4));
      }
  }
  for (let y = -2; y <= 2; y++)
    for (let x = -2; x <= 2; x++) {
      set(34 + x, 34 + y, Number(Math.max(Math.abs(x), Math.abs(y)) !== 1));
    }
  // Precomputed format bits for error correction L and mask pattern 0.
  for (let i = 0; i < 15; i++) {
    const bit = (0x77c4 >> i) & 1;
    if (i < 8) set(8, i < 6 ? i : i + 1, bit);
    else set(i === 8 ? 7 : 14 - i, 8, bit);
    if (i < 8) set(size - i - 1, 8, bit);
    else set(8, size - 15 + i, bit);
  }
  set(8, size - 8, 1);
  let index = 0;
  for (let right = size - 1; right > 0; right -= 2) {
    if (right === 6) right--;
    for (let row = 0; row < size; row++) {
      const y = ((right + 1) & 2) === 0 ? size - 1 - row : row;
      for (let x = right; x >= right - 1; x--) {
        if (cells[y * size + x] !== -1) continue;
        const bit = ((codewords[index >> 3] ?? 0) >> (7 - (index % 8))) & 1;
        set(x, y, bit ^ Number((x + y) % 2 === 0));
        index++;
      }
    }
  }
  const path = cells
    .map((bit, i) => (bit === 1 ? `M${i % size} ${Math.floor(i / size)}h1v1h-1z` : ""))
    .join("");
  return { path, viewBox: `-4 -4 ${size + 8} ${size + 8}` };
}
