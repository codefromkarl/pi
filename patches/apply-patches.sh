#!/bin/bash
# Apply custom patches after pi upgrade

set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR/.."

echo "Applying pi custom patches..."

for patch in "$SCRIPT_DIR"/*.patch; do
    if [ -f "$patch" ]; then
        echo "  Applying: $(basename "$patch")"
        if git apply --check "$patch" 2>/dev/null; then
            git apply "$patch"
            echo "  ✅ Success"
        else
            echo "  ⚠️  Failed (may already be applied or conflicts)"
        fi
    fi
done

echo "Rebuilding coding-agent..."
cd packages/coding-agent && npm run build

echo "Done."
