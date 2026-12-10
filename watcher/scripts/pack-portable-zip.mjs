import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';

// Usage: node scripts/pack-portable-zip.mjs [YYYYMMDD[-ego|-edge]]
// Add new runtime files here explicitly. Never walk the project's source trees.
const requiredFiles = [
  'package.json',
  'package-lock.json',
  'README.md',
  '启动监测台.cmd',
  '连接已登录的Edge或Chrome.cmd',
  'start-watcher.ps1',
  'scripts-check.mjs',
  'docs/使用说明.md',
  '安装与使用说明.md',
  'docs/ROLLBACK.md',
  'examples/clone-observe.json',
  'examples/create-observe.json',
  'examples/gpu-5090-4090-auto-once.example.json',
  'examples/gpu-24g-observe.example.json',
  'examples/warm-instance-power-on.example.json',
  'public/account.js',
  'public/ai.js',
  'public/app.js',
  'public/background.js',
  'public/backgrounds/blossom.webp',
  'public/backgrounds/forest.webp',
  'public/backgrounds/maple.webp',
  'public/backgrounds/sky.webp',
  'public/backgrounds/violet.webp',
  'public/favicon.svg',
  'public/images.js',
  'public/index.html',
  'public/plan.js',
  'public/project-files.js',
  'public/style.css',
  'public/support-image.js',
  'public/support.js',
  'scripts/network-check.mjs',
  'scripts/pack-portable-zip.mjs',
  'scripts/stop-server.mjs',
  'scripts/start-ego.mjs',
  'scripts/start-windows.mjs',
  'scripts/approve-edge-connection.ps1',
  'src/adapters/browser-connection.mjs',
  'src/adapters/owned-cdp.mjs',
  'src/adapters/windows-edge.mjs',
  'src/adapters/ego-page.mjs',
  'src/adapters/autodl-api.mjs',
  'src/adapters/autodl-images.mjs',
  'src/adapters/autodl-session.mjs',
  'src/adapters/autodl-unit-prices.mjs',
  'src/adapters/autodl.mjs',
  'src/adapters/dom.mjs',
  'src/ai.mjs',
  'src/config.mjs',
  'src/credentials.mjs',
  'src/engine.mjs',
  'src/env-plan.mjs',
  'src/errors.mjs',
  'src/gpu-advisor.mjs',
  'src/gpu-catalog.mjs',
  'src/gpu-knowledge.mjs',
  'src/gpu-unit-prices.mjs',
  'src/host-cooldown.mjs',
  'src/images.mjs',
  'src/instances.mjs',
  'src/local-access.mjs',
  'src/matching.mjs',
  'src/notifications.mjs',
  'src/pricing.mjs',
  'src/receipt.mjs',
  'src/server.mjs',
  'src/store.mjs',
  'src/support-knowledge.mjs',
  'src/support-navigation.mjs',
  'src/support.mjs',
  'src/task-conflicts.mjs',
  'src/wallet.mjs',
  'tests/p0-safe-watcher.test.mjs',
  'tests/browser-connection.test.mjs',
  'tests/windows-edge.test.mjs',
  'tests/owned-cdp.test.mjs',
];
const optionalFiles = ['LICENSE', 'docs/SECURITY.md'];
const runtimeMarkers = ['browser-profile', 'server.lock', 'state.json'];
const blockedNames = new Set([
  '.runtime', '.runtime-macos', '.git', 'node_modules', 'dist', '.env', '.cache', ...runtimeMarkers,
]);
const personalPath = /(?:c:[\\/]+users|d:[\\/]+(?:01_projects|04_output))\\|(?:c:\/+users|d:\/+(?:01_projects|04_output))\//i;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

const root = fs.realpathSync.native(fileURLToPath(new URL('..', import.meta.url)));
const runtimeOverride = process.env.AUTODL_RUNTIME_DIR;
const runtimeDirectories = runtimeOverride
  ? [path.resolve(runtimeOverride), path.resolve(root, runtimeOverride)]
  : [];

function assertOutsideRuntime(target) {
  for (const runtime of runtimeDirectories) {
    const relative = path.relative(runtime, target);
    if (!relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))) {
      throw new Error('The configured runtime directory overlaps the packaging paths.');
    }
  }
}

function assertAllowedName(name) {
  for (const part of name.toLowerCase().split('/')) {
    if (!part || /[. ]$|[\\:<>"|?*\x00-\x1f]/.test(part) || blockedNames.has(part) || /\.(?:log|bak)$/.test(part)) {
      throw new Error('A ZIP entry or source path is blocked.');
    }
  }
  assertOutsideRuntime(path.resolve(root, name));
}

function checkDirectory(directory) {
  assertOutsideRuntime(directory);
  if (!fs.lstatSync(directory).isDirectory() || fs.realpathSync.native(directory) !== directory) {
    throw new Error(`Expected an ordinary directory at ${path.relative(root, directory) || '.'}`);
  }
  // Probe marker metadata only. Never list a runtime folder or read a marker file.
  if (runtimeMarkers.some(marker => fs.lstatSync(path.join(directory, marker), { throwIfNoEntry: false }))) {
    throw new Error(`Runtime markers found at ${path.relative(root, directory) || '.'}`);
  }
}

function preflight() {
  const names = [...requiredFiles, ...optionalFiles];
  if (new Set(names.map(name => name.toLowerCase())).size !== names.length) {
    throw new Error('The allowlist has duplicate paths.');
  }
  names.forEach(assertAllowedName);

  const directories = new Set([root]);
  for (const name of names) {
    let directory = root;
    for (const part of name.split('/').slice(0, -1)) {
      directory = path.join(directory, part);
      directories.add(directory);
    }
  }
  directories.forEach(checkDirectory);

  const files = new Map();
  for (const name of names) {
    const metadata = fs.lstatSync(path.join(root, name), { bigint: true, throwIfNoEntry: false });
    if (!metadata && optionalFiles.includes(name)) continue;
    if (!metadata?.isFile() || metadata.nlink !== 1n) throw new Error(`Expected an ordinary file at ${name}`);
    files.set(name, metadata);
  }
  return files;
}

function readSource(name, expected) {
  const fd = fs.openSync(path.join(root, name), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const checkMetadata = () => {
      const actual = fs.fstatSync(fd, { bigint: true });
      if (!actual.isFile() || ['dev', 'ino', 'nlink', 'size', 'mtimeNs', 'ctimeNs'].some(key => actual[key] !== expected[key])) {
        throw new Error(`Source changed during packaging: ${name}`);
      }
    };
    checkMetadata();
    const bytes = fs.readFileSync(fd);
    checkMetadata();
    return bytes;
  } finally {
    fs.closeSync(fd);
  }
}

function assertNoPersonalPaths(name, bytes) {
  // The prefixes are ASCII. Removing NULs also checks UTF-16 path spellings.
  if (personalPath.test(bytes.toString('latin1').replaceAll('\0', ''))) {
    throw new Error(`Hard-coded personal path found in ${name}`);
  }
}

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', windowsHide: true });
  if (result.error || result.status !== 0) {
    throw new Error(`${path.basename(command)} failed (exit ${result.status ?? 'unavailable'}): ${result.error?.message ?? result.stderr}`);
  }
  return result.stdout.trim();
}

function readZipEntries(zip) {
  // Read the central directory directly so the Windows tar console code page
  // cannot hide mangled Chinese filenames. This package uses plain, comment-free ZIP.
  const end = zip.length - 22;
  if (end < 0 || zip.readUInt32LE(end) !== 0x06054b50 || zip.readUInt32LE(end + 4) !== 0 || zip.readUInt16LE(end + 20) !== 0) {
    throw new Error('Invalid ZIP end record.');
  }
  const count = zip.readUInt16LE(end + 10);
  let offset = zip.readUInt32LE(end + 16);
  if (count !== zip.readUInt16LE(end + 8) || offset + zip.readUInt32LE(end + 12) !== end) {
    throw new Error('Invalid ZIP directory bounds.');
  }
  const entries = [];
  for (let index = 0; index < count; index++) {
    if (offset + 46 > end || zip.readUInt32LE(offset) !== 0x02014b50) throw new Error('Invalid ZIP directory entry.');
    const nameEnd = offset + 46 + zip.readUInt16LE(offset + 28);
    const next = nameEnd + zip.readUInt16LE(offset + 30) + zip.readUInt16LE(offset + 32);
    if (next > end) throw new Error('Truncated ZIP directory entry.');
    const bytes = zip.subarray(offset + 46, nameEnd);
    if (bytes.some(byte => byte > 0x7f) && !(zip.readUInt16LE(offset + 8) & 0x800)) {
      throw new Error('ZIP filename is missing the UTF-8 flag.');
    }
    entries.push(utf8.decode(bytes));
    offset = next;
  }
  if (offset !== end) throw new Error('Unexpected data in the ZIP directory.');
  return entries;
}

function assertWindowsLauncher(name, bytes, expectedBom) {
  const hasBom = bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]));
  const content = utf8.decode(bytes);
  if (hasBom !== expectedBom || !content.endsWith('\r\n') || /[\r\n]/.test(content.replaceAll('\r\n', ''))) {
    throw new Error(`Incorrect UTF-8 BOM or CRLF bytes in ${name}`);
  }
}

function pack(date) {
  if (!/^\d{8}(?:-(?:ego|edge))?$/.test(date)) throw new Error('Expected YYYYMMDD, YYYYMMDD-ego or YYYYMMDD-edge.');
  const files = preflight();
  const dist = path.join(root, 'dist');
  const output = path.join(dist, `autodl-gpu-watcher-portable-${date}.zip`);
  assertOutsideRuntime(dist);
  assertOutsideRuntime(output);
  if (fs.lstatSync(dist, { throwIfNoEntry: false })) checkDirectory(dist);
  if (fs.lstatSync(output, { throwIfNoEntry: false })) throw new Error('The output ZIP already exists. Use a different date.');

  const temp = fs.mkdtempSync(path.join(root, '.portable-'));
  try {
    const snapshot = path.join(temp, 'snapshot');
    const extracted = path.join(temp, 'extracted');
    const archive = path.join(temp, 'portable.zip');
    for (const [name, metadata] of files) {
      const bytes = readSource(name, metadata);
      assertNoPersonalPaths(name, bytes);
      const target = path.join(snapshot, name);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, bytes, { flag: 'wx' });
    }

    const tar = process.platform === 'win32' ? 'tar.exe' : 'bsdtar';
    run(tar, ['-a', '-cf', archive, '--options', 'zip:hdrcharset=UTF-8', '-C', snapshot, '--', ...files.keys()], temp);
    const zip = fs.readFileSync(archive);
    const entries = readZipEntries(zip);
    entries.forEach(assertAllowedName);
    if (new Set(entries).size !== files.size || entries.length !== files.size || entries.some(name => !files.has(name))) {
      throw new Error('ZIP entries do not match the allowlist preflight.');
    }

    fs.mkdirSync(extracted);
    run(tar, ['-xf', archive, '-C', extracted], temp);
    for (const name of entries) {
      const bytes = fs.readFileSync(path.join(extracted, name));
      if (!bytes.equals(fs.readFileSync(path.join(snapshot, name)))) throw new Error(`Extracted bytes changed: ${name}`);
      assertNoPersonalPaths(name, bytes);
      if (name.endsWith('.cmd')) assertWindowsLauncher(name, bytes, false);
      if (name === 'start-watcher.ps1') assertWindowsLauncher(name, bytes, true);
    }
    const syntax = run(process.execPath, ['scripts-check.mjs'], extracted);

    fs.mkdirSync(dist, { recursive: true });
    checkDirectory(dist);
    // Publish the verified bytes atomically without replacing an existing ZIP.
    fs.linkSync(archive, output);
    return { output, entries, byteSize: zip.length, sha256: createHash('sha256').update(zip).digest('hex'), syntax };
  } finally {
    if (path.dirname(temp) !== root || !path.basename(temp).startsWith('.portable-')) {
      throw new Error('Refusing to remove a path outside the packaging temporary directory.');
    }
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

try {
  if (process.argv.length > 3) throw new Error('Usage: node scripts/pack-portable-zip.mjs [YYYYMMDD[-ego|-edge]]');
  const date = process.argv[2] ?? new Date().toISOString().slice(0, 10).replaceAll('-', '');
  const { output, entries, byteSize, sha256, syntax } = pack(date);
  console.log(entries.sort().join('\n'));
  console.log(`ZIP=${output}\nFILES=${entries.length}\nBYTES=${byteSize}\nSHA256=${sha256}`);
  console.log('ALLOWLIST_VIOLATIONS=0\nDENYLIST_HITS=0\nPERSONAL_PATH_HITS=0');
  console.log('EXTRACT_EXIT_CODE=0\nLAUNCHER_BYTES=PASS\nSYNTAX_EXIT_CODE=0\nTEMP_CLEANUP=PASS');
  console.log(syntax);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
