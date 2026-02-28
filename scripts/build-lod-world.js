#!/usr/bin/env node

import fs from "node:fs/promises";
import path from "node:path";
import { PlyReader, SpzReader, transcodeSpz } from "../dist/spark.module.js";

function printHelp() {
  console.log(`Usage: node scripts/build-lod-world.js <input.ply> [outputDir] [--base-url /path]

Builds a multi-file streaming LoD package from a single PLY file.

Output structure:
  <outputDir>/
    manifest.json
    l0/*.spz   (near, high detail)
    l1/*.spz   (mid distance)
    l2/*.spz   (far, low detail)

Options:
  --base-url <path>  Base URL prefix used in manifest tile URLs (default: .)
`);
}

function parseArgs(argv) {
  if (argv.length === 0 || argv.includes("-h") || argv.includes("--help")) {
    printHelp();
    process.exit(0);
  }

  const positional = [];
  let baseUrl = ".";
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--base-url") {
      baseUrl = argv[++i] ?? ".";
      continue;
    }
    positional.push(arg);
  }

  if (positional.length < 1) {
    throw new Error("Missing input .ply path");
  }

  return {
    inputPath: positional[0],
    outputDir: positional[1] ?? "lod-world",
    baseUrl,
  };
}

function makeTileBounds(min, max, divisions) {
  const tiles = [];
  const size = [
    (max[0] - min[0]) / divisions,
    (max[1] - min[1]) / divisions,
    (max[2] - min[2]) / divisions,
  ];

  for (let z = 0; z < divisions; z++) {
    for (let y = 0; y < divisions; y++) {
      for (let x = 0; x < divisions; x++) {
        const tileMin = [
          min[0] + size[0] * x,
          min[1] + size[1] * y,
          min[2] + size[2] * z,
        ];
        const tileMax = [
          x === divisions - 1 ? max[0] : min[0] + size[0] * (x + 1),
          y === divisions - 1 ? max[1] : min[1] + size[1] * (y + 1),
          z === divisions - 1 ? max[2] : min[2] + size[2] * (z + 1),
        ];
        tiles.push({
          id: `${x}_${y}_${z}`,
          min: tileMin,
          max: tileMax,
        });
      }
    }
  }
  return tiles;
}

async function getSpzSplatCount(fileBytes) {
  const reader = new SpzReader({ fileBytes });
  await reader.parseHeader();
  return reader.numSplats;
}

async function computePlyBounds(fileBytes) {
  const ply = new PlyReader({ fileBytes });
  await ply.parseHeader();

  const min = [
    Number.POSITIVE_INFINITY,
    Number.POSITIVE_INFINITY,
    Number.POSITIVE_INFINITY,
  ];
  const max = [
    Number.NEGATIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ];

  ply.parseSplats((_, x, y, z) => {
    if (x < min[0]) min[0] = x;
    if (y < min[1]) min[1] = y;
    if (z < min[2]) min[2] = z;
    if (x > max[0]) max[0] = x;
    if (y > max[1]) max[1] = y;
    if (z > max[2]) max[2] = z;
  });

  return { min, max };
}

async function main() {
  const { inputPath, outputDir, baseUrl } = parseArgs(process.argv.slice(2));

  if (!inputPath.toLowerCase().endsWith(".ply")) {
    throw new Error(`Input must be a .ply file, got: ${inputPath}`);
  }

  const absoluteOutputDir = path.resolve(outputDir);
  await fs.mkdir(absoluteOutputDir, { recursive: true });

  console.log(`Reading ${inputPath} ...`);
  const inputBytes = new Uint8Array(await fs.readFile(inputPath));

  console.log("Computing source bounds...");
  const bounds = await computePlyBounds(inputBytes);

  const levels = [
    {
      name: "l0",
      divisions: 4,
      near: 0,
      far: 5,
      maxSh: 3,
      fractionalBits: 12,
      opacityThreshold: undefined,
    },
    {
      name: "l1",
      divisions: 2,
      near: 4,
      far: 18,
      maxSh: 2,
      fractionalBits: 10,
      opacityThreshold: 0.01,
    },
    {
      name: "l2",
      divisions: 1,
      near: 14,
      far: 1e9,
      maxSh: 1,
      fractionalBits: 8,
      opacityThreshold: 0.04,
    },
  ];

  const manifest = {
    version: 1,
    kind: "spark-lod-world",
    source: path.basename(inputPath),
    generatedAt: new Date().toISOString(),
    bounds,
    levels: [],
  };

  for (const level of levels) {
    const levelDir = path.join(absoluteOutputDir, level.name);
    await fs.mkdir(levelDir, { recursive: true });

    console.log(`Building ${level.name} (divisions=${level.divisions}) ...`);
    const tiles = makeTileBounds(bounds.min, bounds.max, level.divisions);
    const levelTiles = [];

    for (const tile of tiles) {
      const transcode = await transcodeSpz({
        inputs: [
          {
            fileBytes: inputBytes.slice(),
            pathOrUrl: inputPath,
            transform: {
              translate: [0, 0, 0],
              quaternion: [0, 0, 0, 1],
              scale: 1,
            },
          },
        ],
        clipXyz: { min: tile.min, max: tile.max },
        maxSh: level.maxSh,
        fractionalBits: level.fractionalBits,
        opacityThreshold: level.opacityThreshold,
      });

      const numSplats = await getSpzSplatCount(transcode.fileBytes);
      if (numSplats === 0) continue;

      const fileName = `${tile.id}.spz`;
      const tilePath = path.join(levelDir, fileName);
      await fs.writeFile(tilePath, transcode.fileBytes);

      levelTiles.push({
        id: `${level.name}_${tile.id}`,
        url: `${baseUrl}/${level.name}/${fileName}`.replace(/\/+/g, "/"),
        min: tile.min,
        max: tile.max,
        numSplats,
      });

      console.log(`  ${level.name}/${fileName} -> ${numSplats} splats`);
    }

    manifest.levels.push({
      name: level.name,
      near: level.near,
      far: level.far,
      maxSh: level.maxSh,
      fractionalBits: level.fractionalBits,
      opacityThreshold: level.opacityThreshold ?? null,
      tiles: levelTiles,
    });
  }

  const manifestPath = path.join(absoluteOutputDir, "manifest.json");
  await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2));

  console.log(`\nDone. Manifest: ${manifestPath}`);
  console.log(
    `Use in browser: /examples/streaming-lod-preview/?manifest=${path.posix.join(baseUrl, "manifest.json")}`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
