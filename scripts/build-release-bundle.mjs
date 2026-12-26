import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  collectRuntimeBundleFiles,
  decodeAndValidateReleaseBundle,
  encodeReleaseBundle,
} from '../sidecars/panel/backend/plugin-updater.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');

function parseArgs(argv) {
  let version = null;
  let outDir = path.join(REPO_ROOT, 'dist');
  let sourceDir = REPO_ROOT;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--version' && argv[i + 1]) {
      version = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--version=')) {
      version = arg.slice('--version='.length);
    } else if (arg === '--out' && argv[i + 1]) {
      outDir = path.resolve(argv[i + 1]);
      i += 1;
    } else if (arg.startsWith('--out=')) {
      outDir = path.resolve(arg.slice('--out='.length));
    } else if (arg === '--source' && argv[i + 1]) {
      sourceDir = path.resolve(argv[i + 1]);
      i += 1;
    } else if (arg.startsWith('--source=')) {
      sourceDir = path.resolve(arg.slice('--source='.length));
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/build-release-bundle.mjs [--version <x.y.z>] [--out <dir>] [--source <dir>]');
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { version, outDir, sourceDir };
}

function main() {
  const { version: cliVersion, outDir, sourceDir } = parseArgs(process.argv.slice(2));
  const manifest = JSON.parse(fs.readFileSync(path.join(sourceDir, 'plugin.json'), 'utf8'));
  const targetVersion = (cliVersion ?? manifest.version ?? '').replace(/^v/, '').trim();
  if (!targetVersion) {
    throw new Error('Could not determine release bundle version.');
  }

  const files = collectRuntimeBundleFiles(sourceDir, {
    versionOverride: cliVersion ? targetVersion : undefined,
  });
  const encoded = encodeReleaseBundle({
    version: targetVersion,
    files,
  });

  // 打包完成后立即自检解压与全文件 SHA-256 校验，确保产物可直接被插件自更新器消费
  decodeAndValidateReleaseBundle(encoded.bundleBuffer, {
    expectedVersion: encoded.version,
    expectedSha256: encoded.sha256,
  });

  fs.mkdirSync(outDir, { recursive: true });
  const bundlePath = path.join(outDir, encoded.fileName);
  const checksumPath = `${bundlePath}.sha256`;
  fs.writeFileSync(bundlePath, encoded.bundleBuffer);
  fs.writeFileSync(checksumPath, `${encoded.sha256}  ${encoded.fileName}\n`, 'utf8');

  console.log(`Built ${bundlePath} (${encoded.bundleBuffer.length} bytes, ${files.length} files, sha256=${encoded.sha256})`);
}

main();
