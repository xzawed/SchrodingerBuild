// Spike-only: generate a Go module with many files for the performance measurement.
// Usage: node gen-files.mjs <outDir> [fileCount=3000] [totalBytes=31457280]
// One file (pkg00/broken.go) has a deliberate type error so gopls publishes a diagnostic.
import { mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

const outDir = resolve(process.argv[2] ?? '');
if (!process.argv[2]) {
  console.error('usage: node gen-files.mjs <outDir> [fileCount] [totalBytes]');
  process.exit(2);
}
const fileCount = Number(process.argv[3] ?? 3000);
const totalBytes = Number(process.argv[4] ?? 30 * 1024 * 1024);
const filesPerPkg = 100;
const perFile = Math.floor(totalBytes / fileCount);

if (existsSync(outDir)) rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'go.mod'), 'module example.com/big\n\ngo 1.24\n');
writeFileSync(
  join(outDir, 'main.go'),
  'package main\n\nimport (\n\t"fmt"\n\n\t"example.com/big/pkg00"\n)\n\nfunc main() {\n\tfmt.Println(pkg00.F0000_00(1, 2))\n}\n',
);

function funcBody(fileIdx, j) {
  const name = `F${String(fileIdx).padStart(4, '0')}_${String(j).padStart(2, '0')}`;
  return (
    `// ${name} is generated filler used to give gopls realistic work.\n` +
    `func ${name}(a, b int) int {\n` +
    `\tx := a*${j + 1} + b\n` +
    `\tfor i := 0; i < ${(j % 7) + 1}; i++ {\n` +
    `\t\tif x%2 == 0 {\n\t\t\tx = x/2 + i\n\t\t} else {\n\t\t\tx = 3*x + 1 - i\n\t\t}\n` +
    `\t}\n` +
    `\tvalues := []int{a, b, x, ${fileIdx}, ${j}}\n` +
    `\tsum := 0\n\tfor _, v := range values {\n\t\tsum += v\n\t}\n` +
    `\treturn sum\n}\n\n`
  );
}

let written = 2;
let bytes = 0;
const goFiles = fileCount - 1; // main.go counts as one .go file
for (let i = 0; i < goFiles; i++) {
  const pkg = `pkg${String(Math.floor(i / filesPerPkg)).padStart(2, '0')}`;
  const dir = join(outDir, pkg);
  if (i % filesPerPkg === 0) mkdirSync(dir, { recursive: true });
  let src;
  let fileName;
  if (i === 1) {
    fileName = 'broken.go';
    src = `package ${pkg}\n\n// brokenValue is a deliberate type error.\nvar brokenValue int = "not an int"\n`;
  } else {
    fileName = `file${String(i).padStart(4, '0')}.go`;
    src = `package ${pkg}\n\n`;
    let j = 0;
    while (src.length < perFile) src += funcBody(i, j++);
  }
  writeFileSync(join(dir, fileName), src);
  bytes += src.length;
  written++;
}
console.log(JSON.stringify({ outDir, goFiles: goFiles + 1, filesWritten: written, approxBytes: bytes }));
