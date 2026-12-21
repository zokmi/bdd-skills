#!/usr/bin/env bash
# 僅接收固定的證明輸入與工具包，無 GitHub 權杖。
set -euo pipefail
cd "$HOME"
tar -xzf /input/kit.tgz
npm --prefix pdd-kit ci --omit=dev --ignore-scripts --no-audit --no-fund
npm --prefix pdd-kit run ensure --workspace @githubnext/pdd-kit-natives
mkdir bin trial
ln -s "$HOME/pdd-kit/bin/pdd-kit.mjs" bin/pdd-kit
export PATH="$HOME/bin:$PATH"
cd trial
git init -q
cp -r /input/src /input/.gitignore .
pdd-kit tool pulse-csharp install
bash /input/prove.sh
