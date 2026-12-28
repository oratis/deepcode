// A QR code of a link, for the camera of a phone: bytes, error correction level
// L, versions 1 to 10 (up to 271 bytes). ISO/IEC 18004.

const ECC_PER_BLOCK = [0, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18];
const BLOCKS = [0, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4];

/** True is dark. Undefined if the text is too long for it. */
export function qrCode(text: string): boolean[][] | undefined {
  const bytes = new TextEncoder().encode(text);
  const version = BLOCKS.findIndex((_, v) => v > 0 && bytes.length <= dataSize(v) - headSize(v));
  if (version < 0) return undefined;
  const symbol = new Symbol(version, codewords(bytes, version));
  const masked = MASKS.map((_, mask) => symbol.drawn(mask));
  // Any mask can be read; this one has the fewest plain areas.
  return masked.reduce((best, one) => (plainness(one) < plainness(best) ? one : best));
}

/** For a terminal: two rows of the code in each line, dark on light whatever its colors. */
export function qrText(code: readonly boolean[][]): string {
  const quiet = 4;
  const size = code.length + 2 * quiet;
  const dark = (y: number, x: number): boolean => code[y - quiet]?.[x - quiet] ?? false;
  const lines: string[] = [];
  for (let y = 0; y < size; y += 2) {
    const line = Array.from(
      { length: size },
      (_, x) => ' ▄▀█'[(dark(y, x) ? 2 : 0) + (dark(y + 1, x) ? 1 : 0)],
    );
    lines.push(`\x1b[30;107m${line.join('')}\x1b[0m`);
  }
  return lines.join('\n');
}

const sizeOf = (version: number): number => 17 + 4 * version;

function rawBits(version: number): number {
  const aligned = version < 2 ? 0 : 2;
  const between = Math.floor(version / 7) + aligned;
  return (
    (16 * version + 128) * version +
    64 -
    (version < 2 ? 0 : (25 * between - 10) * between - 55) -
    (version < 7 ? 0 : 36)
  );
}

/** Bytes for the text and its head. */
const dataSize = (version: number): number =>
  Math.floor(rawBits(version) / 8) - ECC_PER_BLOCK[version]! * BLOCKS[version]!;

/** Four bits of mode, and the length in 8 or 16 bits. */
const headSize = (version: number): number => (version < 10 ? 2 : 3);

function codewords(bytes: Uint8Array, version: number): number[] {
  const bits: number[] = [];
  const add = (value: number, length: number): void => {
    for (let at = length - 1; at >= 0; at--) bits.push((value >>> at) & 1);
  };
  add(0b0100, 4);
  add(bytes.length, version < 10 ? 8 : 16);
  for (const byte of bytes) add(byte, 8);
  const room = dataSize(version) * 8;
  add(0, Math.min(4, room - bits.length));
  add(0, -bits.length & 7);
  for (let pad = 0xec; bits.length < room; pad ^= 0xec ^ 0x11) add(pad, 8);
  const data = Array.from({ length: bits.length / 8 }, (_, at) =>
    bits.slice(at * 8, at * 8 + 8).reduce((byte, bit) => byte * 2 + bit, 0),
  );

  // Blocks of nearly the same length, the longer ones last, and then byte by byte in turn.
  const count = BLOCKS[version]!;
  const short = count - (data.length % count);
  const length = Math.floor(data.length / count);
  const blocks = Array.from({ length: count }, (_, at) => {
    const from = at * length + Math.max(0, at - short);
    return data.slice(from, from + length + (at < short ? 0 : 1));
  });
  const divisor = generator(ECC_PER_BLOCK[version]!);
  const checks = blocks.map((block) => remainder(block, divisor));
  const inTurn = (all: number[][]): number[] =>
    Array.from({ length: Math.max(...all.map((one) => one.length)) }, (_, at) =>
      all.flatMap((one) => (at < one.length ? [one[at]!] : [])),
    ).flat();
  return [...inTurn(blocks), ...inTurn(checks)];
}

/** In the field with 256 elements that these codes use. */
function times(x: number, y: number): number {
  let product = 0;
  for (let at = 7; at >= 0; at--) {
    product = (product << 1) ^ ((product >>> 7) * 0x11d);
    product ^= ((y >>> at) & 1) * x;
  }
  return product;
}

function generator(degree: number): number[] {
  const result = [...Array<number>(degree - 1).fill(0), 1];
  let root = 1;
  for (let n = 0; n < degree; n++) {
    for (let at = 0; at < degree; at++)
      result[at] = times(result[at]!, root) ^ (at + 1 < degree ? result[at + 1]! : 0);
    root = times(root, 2);
  }
  return result;
}

function remainder(data: readonly number[], divisor: readonly number[]): number[] {
  const result = divisor.map(() => 0);
  for (const byte of data) {
    const factor = byte ^ result.shift()!;
    result.push(0);
    divisor.forEach((coefficient, at) => (result[at]! ^= times(coefficient, factor)));
  }
  return result;
}

const MASKS: Array<(x: number, y: number) => boolean> = [
  (x, y) => (x + y) % 2 === 0,
  (_x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

class Symbol {
  private readonly size: number;
  /** What is the same in every code of this version. The rest is undefined. */
  private readonly fixed: Array<Array<boolean | undefined>>;

  constructor(
    private readonly version: number,
    private readonly data: readonly number[],
  ) {
    const size = (this.size = sizeOf(version));
    this.fixed = Array.from({ length: size }, () =>
      Array<boolean | undefined>(size).fill(undefined),
    );
    for (let at = 0; at < size; at++) {
      this.set(6, at, at % 2 === 0);
      this.set(at, 6, at % 2 === 0);
    }
    for (const [x, y] of [
      [3, 3],
      [size - 4, 3],
      [3, size - 4],
    ] as const)
      this.square(x, y, 4, (ring) => ring !== 2 && ring !== 4);
    const centers = this.centers();
    const last = centers.length - 1;
    centers.forEach((x, i) =>
      centers.forEach((y, j) => {
        const corner = (i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0);
        if (!corner) this.square(x, y, 2, (ring) => ring !== 1);
      }),
    );
    this.format(this.fixed, 0);
    if (version >= 7) this.versionBits();
  }

  drawn(mask: number): boolean[][] {
    const modules = this.fixed.map((row) => [...row]);
    this.format(modules, mask);
    let next = 0;
    // Two columns at a time from the right, up and down in turn, around the timing column.
    for (let right = this.size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let step = 0; step < this.size; step++)
        for (const x of [right, right - 1]) {
          const up = ((right + 1) & 2) === 0;
          const y = up ? this.size - 1 - step : step;
          if (this.fixed[y]![x] !== undefined) continue;
          const byte = this.data[next >>> 3] ?? 0;
          modules[y]![x] = (((byte >>> (7 - (next++ & 7))) & 1) === 1) !== MASKS[mask]!(x, y);
        }
    }
    return modules as boolean[][];
  }

  private set(x: number, y: number, dark: boolean, into = this.fixed): void {
    if (into[y] && x >= 0 && x < this.size) into[y][x] = dark;
  }

  private square(x: number, y: number, reach: number, dark: (ring: number) => boolean): void {
    for (let dy = -reach; dy <= reach; dy++)
      for (let dx = -reach; dx <= reach; dx++)
        this.set(x + dx, y + dy, dark(Math.max(Math.abs(dx), Math.abs(dy))));
  }

  private centers(): number[] {
    if (this.version === 1) return [];
    const count = Math.floor(this.version / 7) + 2;
    const step = Math.ceil((this.version * 4 + 4) / (count * 2 - 2)) * 2;
    const result = [6];
    for (let at = this.size - 7; result.length < count; at -= step) result.splice(1, 0, at);
    return result;
  }

  /** The level and the mask, twice. */
  private format(into: Array<Array<boolean | undefined>>, mask: number): void {
    const data = (0b01 << 3) | mask;
    let rest = data;
    for (let n = 0; n < 10; n++) rest = (rest << 1) ^ ((rest >>> 9) * 0x537);
    const bits = ((data << 10) | rest) ^ 0x5412;
    const bit = (at: number): boolean => ((bits >>> at) & 1) === 1;
    const { size } = this;
    for (let at = 0; at <= 5; at++) this.set(8, at, bit(at), into);
    this.set(8, 7, bit(6), into);
    this.set(8, 8, bit(7), into);
    this.set(7, 8, bit(8), into);
    for (let at = 9; at < 15; at++) this.set(14 - at, 8, bit(at), into);
    for (let at = 0; at < 8; at++) this.set(size - 1 - at, 8, bit(at), into);
    for (let at = 8; at < 15; at++) this.set(8, size - 15 + at, bit(at), into);
    this.set(8, size - 8, true, into);
  }

  private versionBits(): void {
    let rest = this.version;
    for (let n = 0; n < 12; n++) rest = (rest << 1) ^ ((rest >>> 11) * 0x1f25);
    const bits = (this.version << 12) | rest;
    for (let at = 0; at < 18; at++) {
      const dark = ((bits >>> at) & 1) === 1;
      const [a, b] = [this.size - 11 + (at % 3), Math.floor(at / 3)];
      this.set(a, b, dark);
      this.set(b, a, dark);
    }
  }
}

/** The more of the same next to each other, the harder it is to read. */
function plainness(code: readonly boolean[][]): number {
  let points = 0;
  const size = code.length;
  for (let a = 0; a < size; a++)
    for (const at of [(b: number) => code[a]![b]!, (b: number) => code[b]![a]!]) {
      let run = 1;
      for (let b = 1; b <= size; b++) {
        if (b < size && at(b) === at(b - 1)) run++;
        else {
          if (run >= 5) points += run - 2;
          run = 1;
        }
      }
    }
  for (let y = 1; y < size; y++)
    for (let x = 1; x < size; x++)
      if (
        code[y]![x] === code[y - 1]![x] &&
        code[y]![x] === code[y]![x - 1] &&
        code[y]![x] === code[y - 1]![x - 1]
      )
        points += 3;
  return points;
}
