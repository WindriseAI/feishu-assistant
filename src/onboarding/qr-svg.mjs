// Zero-dependency ISO/IEC 18004 QR Code (Byte Mode, Versions 1-12, ECC L/M) + inline SVG renderer.

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);

{
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) {
      x ^= 0x11d;
    }
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
}

const ALIGNMENT_POSITIONS = Object.freeze({
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34],
  7: [6, 22, 38],
  8: [6, 24, 42],
  9: [6, 26, 46],
  10: [6, 28, 50],
  11: [6, 30, 54],
  12: [6, 32, 58],
});

// ISO/IEC 18004 Table 9: [ecCodewordsPerBlock, group1Blocks, group1Data, group2Blocks, group2Data]
const VERSION_SPEC = Object.freeze({
  L: Object.freeze({
    formatBits: 0b01,
    versions: Object.freeze({
      1: [7, 1, 19, 0, 0],
      2: [10, 1, 34, 0, 0],
      3: [15, 1, 55, 0, 0],
      4: [20, 1, 80, 0, 0],
      5: [26, 1, 108, 0, 0],
      6: [18, 2, 68, 0, 0],
      7: [20, 2, 78, 0, 0],
      8: [24, 2, 97, 0, 0],
      9: [30, 2, 116, 0, 0],
      10: [18, 2, 68, 2, 69],
      11: [20, 4, 81, 0, 0],
      12: [24, 2, 92, 2, 93],
    }),
  }),
  M: Object.freeze({
    formatBits: 0b00,
    versions: Object.freeze({
      1: [10, 1, 16, 0, 0],
      2: [16, 1, 28, 0, 0],
      3: [26, 1, 44, 0, 0],
      4: [18, 2, 32, 0, 0],
      5: [24, 2, 43, 0, 0],
      6: [16, 4, 27, 0, 0],
      7: [18, 4, 31, 0, 0],
      8: [22, 2, 38, 2, 39],
      9: [22, 3, 36, 2, 37],
      10: [26, 4, 43, 1, 44],
      11: [30, 1, 50, 4, 51],
      12: [22, 6, 36, 2, 37],
    }),
  }),
});

const MASK_FUNCTIONS = Object.freeze([
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
]);

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(ecCount) {
  let poly = [1];
  for (let i = 0; i < ecCount; i += 1) {
    const next = new Array(poly.length + 1).fill(0);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEc(data, ecCount) {
  const gen = rsGeneratorPoly(ecCount);
  const buffer = new Uint8Array(data.length + ecCount);
  buffer.set(data, 0);
  for (let i = 0; i < data.length; i += 1) {
    const coef = buffer[i];
    if (coef === 0) continue;
    for (let j = 1; j < gen.length; j += 1) {
      buffer[i + j] ^= gfMul(gen[j], coef);
    }
  }
  return Array.from(buffer.slice(data.length));
}

function totalDataCodewords(specTuple) {
  const [, g1Blocks, g1Data, g2Blocks, g2Data] = specTuple;
  return g1Blocks * g1Data + g2Blocks * g2Data;
}

function selectVersionAndEcc(byteLength, requestedEcc = 'M') {
  const normalized = String(requestedEcc || 'M').trim().toUpperCase();
  if (normalized !== 'L' && normalized !== 'M') {
    throw new Error(`Unsupported QR ECC level: ${requestedEcc}. Use "M" or "L".`);
  }

  const levelsToTry = normalized === 'M' ? ['M', 'L'] : ['L'];
  for (const level of levelsToTry) {
    const table = VERSION_SPEC[level].versions;
    for (let version = 1; version <= 12; version += 1) {
      const dataCapacityBytes = totalDataCodewords(table[version]);
      const charCountBits = version <= 9 ? 8 : 16;
      const neededBits = 4 + charCountBits + byteLength * 8;
      if (neededBits <= dataCapacityBytes * 8) {
        return { version, eccLevel: level, spec: table[version] };
      }
    }
  }

  throw new Error(
    `QR payload is too long (${byteLength} UTF-8 bytes; max supported is 367 bytes).`,
  );
}

function appendBits(bitArray, value, length) {
  for (let i = length - 1; i >= 0; i -= 1) {
    bitArray.push((value >>> i) & 1);
  }
}

function encodeDataCodewords(bytes, version, dataCapacityBytes) {
  const bits = [];
  // Byte mode indicator = 0100
  appendBits(bits, 0b0100, 4);
  appendBits(bits, bytes.length, version <= 9 ? 8 : 16);
  for (const byte of bytes) {
    appendBits(bits, byte, 8);
  }

  const totalCapacityBits = dataCapacityBytes * 8;
  const terminatorLen = Math.min(4, totalCapacityBits - bits.length);
  appendBits(bits, 0, terminatorLen);

  while (bits.length % 8 !== 0) {
    bits.push(0);
  }

  const codewords = [];
  for (let i = 0; i < bits.length; i += 8) {
    let val = 0;
    for (let b = 0; b < 8; b += 1) {
      val = (val << 1) | bits[i + b];
    }
    codewords.push(val);
  }

  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (codewords.length < dataCapacityBytes) {
    codewords.push(padBytes[padIdx % 2]);
    padIdx += 1;
  }

  return codewords;
}

function buildInterleavedCodewords(dataCodewords, specTuple) {
  const [ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data] = specTuple;
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;

  for (let i = 0; i < g1Blocks; i += 1) {
    const slice = dataCodewords.slice(offset, offset + g1Data);
    offset += g1Data;
    dataBlocks.push(slice);
    ecBlocks.push(rsComputeEc(slice, ecPerBlock));
  }

  for (let i = 0; i < g2Blocks; i += 1) {
    const slice = dataCodewords.slice(offset, offset + g2Data);
    offset += g2Data;
    dataBlocks.push(slice);
    ecBlocks.push(rsComputeEc(slice, ecPerBlock));
  }

  const maxDataLen = Math.max(g1Data, g2Data);
  const interleaved = [];
  for (let col = 0; col < maxDataLen; col += 1) {
    for (const block of dataBlocks) {
      if (col < block.length) {
        interleaved.push(block[col]);
      }
    }
  }
  for (let col = 0; col < ecPerBlock; col += 1) {
    for (const block of ecBlocks) {
      interleaved.push(block[col]);
    }
  }

  return { interleaved, dataBlocks, ecBlocks };
}

function computeFormatBits(eccLevel, maskPattern) {
  const data = (VERSION_SPEC[eccLevel].formatBits << 3) | (maskPattern & 0x7);
  let rem = data;
  for (let i = 0; i < 10; i += 1) {
    rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function computeVersionBits(version) {
  let rem = version;
  for (let i = 0; i < 12; i += 1) {
    rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  }
  return (version << 12) | rem;
}

function createEmptyGrid(size) {
  return Array.from({ length: size }, () => new Array(size).fill(false));
}

function drawFinderPattern(modules, isFunction, topRow, leftCol) {
  const size = modules.length;
  for (let dr = -1; dr <= 7; dr += 1) {
    for (let dc = -1; dc <= 7; dc += 1) {
      const r = topRow + dr;
      const c = leftCol + dc;
      if (r < 0 || r >= size || c < 0 || c >= size) continue;
      const inOuterBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
      const inInnerSquare = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
      const inPattern = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
      modules[r][c] = inPattern && (inOuterBorder || inInnerSquare);
      isFunction[r][c] = true;
    }
  }
}

function drawAlignmentPattern(modules, isFunction, centerRow, centerCol) {
  for (let dr = -2; dr <= 2; dr += 1) {
    for (let dc = -2; dc <= 2; dc += 1) {
      const dist = Math.max(Math.abs(dr), Math.abs(dc));
      modules[centerRow + dr][centerCol + dc] = dist !== 1;
      isFunction[centerRow + dr][centerCol + dc] = true;
    }
  }
}

function drawFormatBits(modules, isFunction, eccLevel, maskPattern) {
  const size = modules.length;
  const bits = computeFormatBits(eccLevel, maskPattern);

  // Copy 1: around top-left finder
  for (let i = 0; i <= 5; i += 1) {
    modules[i][8] = ((bits >>> i) & 1) !== 0;
    isFunction[i][8] = true;
  }
  modules[7][8] = ((bits >>> 6) & 1) !== 0;
  isFunction[7][8] = true;
  modules[8][8] = ((bits >>> 7) & 1) !== 0;
  isFunction[8][8] = true;
  modules[8][7] = ((bits >>> 8) & 1) !== 0;
  isFunction[8][7] = true;
  for (let i = 9; i < 15; i += 1) {
    modules[8][14 - i] = ((bits >>> i) & 1) !== 0;
    isFunction[8][14 - i] = true;
  }

  // Copy 2: top-right & bottom-left
  for (let i = 0; i < 8; i += 1) {
    modules[8][size - 1 - i] = ((bits >>> i) & 1) !== 0;
    isFunction[8][size - 1 - i] = true;
  }
  for (let i = 8; i < 15; i += 1) {
    modules[size - 15 + i][8] = ((bits >>> i) & 1) !== 0;
    isFunction[size - 15 + i][8] = true;
  }

  // Fixed dark module
  modules[size - 8][8] = true;
  isFunction[size - 8][8] = true;
}

function drawVersionBits(modules, isFunction, version) {
  if (version < 7) return;
  const size = modules.length;
  const bits = computeVersionBits(version);
  for (let i = 0; i < 18; i += 1) {
    const bit = ((bits >>> i) & 1) !== 0;
    const a = size - 11 + (i % 3);
    const b = Math.floor(i / 3);
    modules[b][a] = bit;
    isFunction[b][a] = true;
    modules[a][b] = bit;
    isFunction[a][b] = true;
  }
}

function setupFunctionPatterns(version, eccLevel) {
  const size = version * 4 + 17;
  const modules = createEmptyGrid(size);
  const isFunction = createEmptyGrid(size);

  // Timing patterns
  for (let i = 0; i < size; i += 1) {
    const dark = i % 2 === 0;
    modules[6][i] = dark;
    isFunction[6][i] = true;
    modules[i][6] = dark;
    isFunction[i][6] = true;
  }

  // Three finder patterns + white separators
  drawFinderPattern(modules, isFunction, 0, 0);
  drawFinderPattern(modules, isFunction, 0, size - 7);
  drawFinderPattern(modules, isFunction, size - 7, 0);

  // Alignment patterns
  const centers = ALIGNMENT_POSITIONS[version] || [];
  const lastIdx = centers.length - 1;
  for (let i = 0; i < centers.length; i += 1) {
    for (let j = 0; j < centers.length; j += 1) {
      const overlapsFinder =
        (i === 0 && j === 0) ||
        (i === 0 && j === lastIdx) ||
        (i === lastIdx && j === 0);
      if (overlapsFinder) continue;
      drawAlignmentPattern(modules, isFunction, centers[i], centers[j]);
    }
  }

  // Reserve format & version info regions
  drawFormatBits(modules, isFunction, eccLevel, 0);
  drawVersionBits(modules, isFunction, version);

  return { size, modules, isFunction };
}

function placeCodewords(modules, isFunction, codewords) {
  const size = modules.length;
  const totalBits = codewords.length * 8;
  let bitIndex = 0;

  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert += 1) {
      const upward = ((right + 1) & 2) === 0;
      const row = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j += 1) {
        const col = right - j;
        if (isFunction[row][col]) continue;
        let dark = false;
        if (bitIndex < totalBits) {
          const byteVal = codewords[bitIndex >>> 3];
          dark = ((byteVal >>> (7 - (bitIndex & 7))) & 1) !== 0;
          bitIndex += 1;
        }
        modules[row][col] = dark;
      }
    }
  }
}

function applyMask(baseModules, isFunction, maskPattern) {
  const size = baseModules.length;
  const maskFn = MASK_FUNCTIONS[maskPattern];
  const masked = createEmptyGrid(size);
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      const flip = !isFunction[r][c] && maskFn(r, c);
      masked[r][c] = flip ? !baseModules[r][c] : baseModules[r][c];
    }
  }
  return masked;
}

function countFinderLikePatterns(line) {
  let penalty = 0;
  const n = line.length;
  for (let i = 0; i <= n - 11; i += 1) {
    const matchA =
      line[i] &&
      !line[i + 1] &&
      line[i + 2] &&
      line[i + 3] &&
      line[i + 4] &&
      !line[i + 5] &&
      line[i + 6] &&
      !line[i + 7] &&
      !line[i + 8] &&
      !line[i + 9] &&
      !line[i + 10];
    const matchB =
      !line[i] &&
      !line[i + 1] &&
      !line[i + 2] &&
      !line[i + 3] &&
      line[i + 4] &&
      !line[i + 5] &&
      line[i + 6] &&
      line[i + 7] &&
      line[i + 8] &&
      !line[i + 9] &&
      line[i + 10];
    if (matchA || matchB) {
      penalty += 40;
    }
  }
  return penalty;
}

function computePenaltyScore(modules) {
  const size = modules.length;
  let penalty = 0;

  // Rule 1 (adjacent same-color runs >= 5) + Rule 3 (finder-like patterns)
  for (let r = 0; r < size; r += 1) {
    let runColor = modules[r][0];
    let runLen = 1;
    for (let c = 1; c < size; c += 1) {
      if (modules[r][c] === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
    penalty += countFinderLikePatterns(modules[r]);
  }

  for (let c = 0; c < size; c += 1) {
    const colLine = new Array(size);
    colLine[0] = modules[0][c];
    let runColor = colLine[0];
    let runLen = 1;
    for (let r = 1; r < size; r += 1) {
      colLine[r] = modules[r][c];
      if (colLine[r] === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = colLine[r];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
    penalty += countFinderLikePatterns(colLine);
  }

  // Rule 2: 2x2 same-color blocks
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const color = modules[r][c];
      if (
        color === modules[r][c + 1] &&
        color === modules[r + 1][c] &&
        color === modules[r + 1][c + 1]
      ) {
        penalty += 3;
      }
    }
  }

  // Rule 4: dark/light ratio balance
  let darkCount = 0;
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (modules[r][c]) darkCount += 1;
    }
  }
  const total = size * size;
  const k = Math.floor(Math.abs(darkCount * 20 - total * 10) / total);
  penalty += k * 10;

  return penalty;
}

export function encodeQrMatrix(text, { eccLevel = 'M' } = {}) {
  const input = String(text ?? '');
  if (!input) {
    throw new Error('QR code input text must be a non-empty string.');
  }

  const bytes = Buffer.from(input, 'utf8');
  const chosen = selectVersionAndEcc(bytes.length, eccLevel);
  const dataCapacity = totalDataCodewords(chosen.spec);
  const dataCodewords = encodeDataCodewords(bytes, chosen.version, dataCapacity);
  const { interleaved, dataBlocks, ecBlocks } = buildInterleavedCodewords(dataCodewords, chosen.spec);

  const { size, modules: baseModules, isFunction } = setupFunctionPatterns(
    chosen.version,
    chosen.eccLevel,
  );
  placeCodewords(baseModules, isFunction, interleaved);

  let bestMask = 0;
  let bestPenalty = Number.POSITIVE_INFINITY;
  let bestModules = null;

  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = applyMask(baseModules, isFunction, mask);
    drawFormatBits(candidate, isFunction, chosen.eccLevel, mask);
    const penalty = computePenaltyScore(candidate);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMask = mask;
      bestModules = candidate;
    }
  }

  return {
    version: chosen.version,
    size,
    eccLevel: chosen.eccLevel,
    mask: bestMask,
    modules: bestModules,
    dataBlocks,
    ecBlocks,
  };
}

function escapeXmlAttr(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function renderQrSvg(
  text,
  {
    size = 240,
    margin = 4,
    eccLevel = 'M',
    darkColor = '#111111',
    lightColor = '#ffffff',
    title = '飞书扫码授权二维码',
  } = {},
) {
  const qr = encodeQrMatrix(text, { eccLevel });
  const quietZone = Number.isInteger(margin) && margin >= 0 ? margin : 4;
  const pixelSize = Number.isFinite(Number(size)) && Number(size) > 0 ? Math.round(Number(size)) : 240;
  const viewBoxSize = qr.size + quietZone * 2;

  const pathParts = [];
  for (let r = 0; r < qr.size; r += 1) {
    let c = 0;
    while (c < qr.size) {
      if (!qr.modules[r][c]) {
        c += 1;
        continue;
      }
      const startCol = c;
      while (c < qr.size && qr.modules[r][c]) {
        c += 1;
      }
      const runWidth = c - startCol;
      pathParts.push(`M${startCol + quietZone} ${r + quietZone}h${runWidth}v1h-${runWidth}z`);
    }
  }

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewBoxSize} ${viewBoxSize}" width="${pixelSize}" height="${pixelSize}" role="img" aria-label="${escapeXmlAttr(title)}" shape-rendering="crispEdges">`,
    `<rect width="${viewBoxSize}" height="${viewBoxSize}" fill="${escapeXmlAttr(lightColor)}"/>`,
    `<path d="${pathParts.join('')}" fill="${escapeXmlAttr(darkColor)}"/>`,
    '</svg>',
  ].join('');
}
