#!/usr/bin/env bash
set -euo pipefail

# `pnpm check` compares shared files with foundation.json. Only here is that file itself compared
# with foundation, which takes a network connection.
node scripts/foundation.ts check --remote

case "$1" in
    full|docs|merged|web|site)
        python3 branding/preview/derive-preview-icons.py --check
        python3 branding/dev/derive-dev-icons.py --check
        python3 branding/wordmark/compose-catch-lockups.py --icons-json branding/wordmark/wordmark-icon-inputs.json --output-dir apps/web/public/wordmark --check
        ;;
    server|specs) ;;
    *) exit 1 ;;
esac

if [[ "$1" == full || "$1" == docs || "$1" == merged ]]; then
    exec pnpm check
fi

# Lint and typecheck cover the whole workspace, including the public site.
pnpm lint
pnpm typecheck
node --test scripts/*.test.ts
if [[ "$1" != specs ]]; then
    pnpm --filter "@catch/$1" test
    pnpm --filter "@catch/$1" build
fi
