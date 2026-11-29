#!/usr/bin/env bash
#
# Consumer smoke test for the packed npm tarball. CI's `package` job and the
# release gate (`verify:release`) both run this, so the two cannot drift.
#
#   bash scripts/verify-tarball.sh               # packs the working tree
#   bash scripts/verify-tarball.sh path/to.tgz   # verifies an existing tarball
#
# Requires dist/ to be built first. The tarball is installed into a clean
# consumer project, then every public entry point in package.json `exports` is
# loaded through both the `import` and `require` conditions. The root entry is
# also checked for the exact symbols downstream code depends on.

set -euo pipefail

REPO_ROOT=$(cd "$(dirname "$0")/.." && pwd)
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

if [ "$#" -ge 1 ]; then
  TARBALL_DIR=$(cd "$(dirname "$1")" && pwd)
  TARBALL="$TARBALL_DIR/$(basename "$1")"
else
  # npm pack still runs `prepare` (a build) despite --ignore-scripts; the
  # foreground flag keeps its log off stdout so the filename is the last line.
  NAME=$(cd "$REPO_ROOT" && npm pack --ignore-scripts --foreground-scripts=false --pack-destination "$WORK" 2>/dev/null | tail -n 1)
  TARBALL="$WORK/$NAME"
fi

if [ ! -f "$TARBALL" ]; then
  echo "::error::tarball not found: $TARBALL" >&2
  exit 1
fi
echo "tarball: $TARBALL"

CONSUMER="$WORK/consumer"
mkdir -p "$CONSUMER"
cd "$CONSUMER"
echo '{"name":"consumer","version":"1.0.0","private":true}' > package.json
npm install --no-audit --no-fund --loglevel=error "$TARBALL"

node -e "const { OllamaClient } = require('@nemesis-oss/ollama-sdk'); if (typeof OllamaClient !== 'function') throw new Error('CJS entry broken');"
node --input-type=module -e "import { OllamaClient } from '@nemesis-oss/ollama-sdk'; if (typeof OllamaClient !== 'function') throw new Error('ESM entry broken');"
node --input-type=module -e "import { connectStdioMcpClient } from '@nemesis-oss/ollama-sdk/mcp/stdio'; if (typeof connectStdioMcpClient !== 'function') throw new Error('MCP stdio entry broken');"
node --input-type=module -e "import { connectMcpHttpClient, connectStreamableHttpMcpClient } from '@nemesis-oss/ollama-sdk/mcp/http'; if (typeof connectMcpHttpClient !== 'function' || typeof connectStreamableHttpMcpClient !== 'function') throw new Error('MCP HTTP entry broken');"
node --input-type=module -e "import { OllamaRuntime } from '@nemesis-oss/ollama-sdk/generated/runtime'; if (typeof OllamaRuntime !== 'function') throw new Error('generated/runtime entry broken');"
node --input-type=module -e "import { NativeApi } from '@nemesis-oss/ollama-sdk/generated/api'; if (typeof NativeApi !== 'function') throw new Error('generated/api entry broken');"
node --input-type=module -e "import { ChatRequestSchema } from '@nemesis-oss/ollama-sdk/generated/models/schemas'; if (typeof ChatRequestSchema !== 'object') throw new Error('generated/models/schemas entry broken');"
node --input-type=module -e "import { listGeneratedOllamaTools } from '@nemesis-oss/ollama-sdk/mcp/generated'; if (typeof listGeneratedOllamaTools !== 'function') throw new Error('mcp/generated entry broken');"

# Every declared subpath, through both conditions. A new export added to
# package.json is covered without editing this script.
cat > "$CONSUMER/check-entries.mjs" <<'EOF'
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const pkg = require('@nemesis-oss/ollama-sdk/package.json');
const subpaths = Object.keys(pkg.exports).filter(
  (key) => key !== './package.json' && !key.includes('*'),
);

const failures = [];
for (const subpath of subpaths) {
  const specifier = '@nemesis-oss/ollama-sdk' + subpath.slice(1);
  const loaders = {
    import: () => import(specifier),
    require: async () => require(specifier),
  };
  for (const [mode, load] of Object.entries(loaders)) {
    try {
      const mod = await load();
      if (Object.keys(mod).length === 0) {
        failures.push(`${mode} ${specifier}: loaded with no exports`);
      }
    } catch (error) {
      failures.push(`${mode} ${specifier}: ${error.message}`);
    }
  }
}

if (failures.length > 0) {
  console.error(failures.join('\n'));
  process.exit(1);
}
console.log(`all ${subpaths.length} export entries load via import and require`);
EOF
node "$CONSUMER/check-entries.mjs"

echo "tarball verification passed"
