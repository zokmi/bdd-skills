#!/usr/bin/env bash
# 僅在固定的 node 容器內執行。此處沒有 Actions 憑證、checkout 紀錄或上傳目錄。
set -euo pipefail
exec 3>&2
trap 'echo "驗證失敗，腳本第 $LINENO 行" >&3' ERR
[[ $(uname -m) == x86_64 && $(node -v) == v24.24.0 && $PDD_BUILD_CONFIGURATION == Release ]]
[[ $TESTED_SHA =~ ^[0-9a-f]{40}$ && $HOME == /home/node && $(id -u) != 0 ]]
run=$(mktemp -d)
mkdir "$run/logs" "$HOME/evidence"
git init -q "$run/trial"
cd "$run/trial"
git fetch -q /input/tested.bundle HEAD
git checkout -q --detach FETCH_HEAD
[[ $(git rev-parse HEAD) == "$TESTED_SHA" && -z $(git status --porcelain --ignored) ]]
base=$PWD

# 先核對工具和原始腳本。保留 3A 的固定命令，略過本機另建 Git 提交的前段。
cp /input/kit.tgz "$HOME/kit.tgz"
echo '6d462302a821f026a0dcdb345d1c297eace6e797ae51c11e7634cc31f365e0ce  /home/node/kit.tgz' | sha256sum -c -
echo '9939f2f314d262b86e7e1d52acfd4cc2a6b709a5fa3c8170ab4ced50b8e93aaa  run.sh' | sha256sum -c -
tar -xzf "$HOME/kit.tgz" -C "$HOME"
npm --prefix "$HOME/pdd-kit" ci --omit=dev --ignore-scripts --no-audit --no-fund
npm --prefix "$HOME/pdd-kit" run ensure --workspace @githubnext/pdd-kit-natives
mkdir "$HOME/bin"
ln -s "$HOME/pdd-kit/bin/pdd-kit.mjs" "$HOME/bin/pdd-kit"
export PATH="$HOME/bin:$PATH"
[[ $(pdd-kit --version) == 'pdd-kit 0.0.14' ]]
# 沿用雜湊固定的命令，排除舊試點預期原生規格失敗的斷言。
sed -n '/^pdd-kit tool pulse-csharp trust-gate --check$/,/^    cat .*gate-.*log"/p' run.sh > "$run/prove.sh"
[[ -s $run/prove.sh ]]
cat >> "$run/prove.sh" <<'END'
    [[ $rc == 0 ]]
done
node "$base/verify-mutations.mjs" "$run/logs"
END

# 在同一份 checkout 建置。取證後才產生 trust gate，執行前驗證固定版本。
export DOTNET_NOLOGO=1 DOTNET_CLI_TELEMETRY_OPTOUT=1
{
    echo "Evidence: $run"
    pdd-kit tool pulse-csharp install
    export DOTNET_ROOT="$HOME/.pdd-kit/tools/dotnet-sdk/10.0.405"
    export PATH="$DOTNET_ROOT:$PATH"
    [[ $(dotnet --version) == 10.0.405 ]]
    pdd-kit tool pulse-csharp ready
    pdd-kit tool pulse-csharp trust-gate
    echo '950260bb598cb14ffda6e2d59f821e6f6d37e580f4a63c9b819ef5b10af7e99f  .github/pdd-kit/trust-gate.mjs' | sha256sum -c -
    dotnet build src/Schedule.csproj -c "$PDD_BUILD_CONFIGURATION" > ../logs/build.log
    source "$run/prove.sh"
} > "$run/final.log" 2>&1

[[ $(git rev-parse HEAD) == "$TESTED_SHA" ]]
git diff --exit-code --quiet HEAD --
{
    uname -m
    node -v
    pdd-kit --version
    git rev-parse HEAD
    sha256sum /home/node/kit.tgz .github/pdd-kit/trust-gate.mjs ../logs/ci.sh \
        .pdd-kit/vendor/pal-csharp/src/Pal.Annotations/bin/Debug/net10.0/Pal.Annotations.dll
} > "$run/environment.log"

# 只匯出旁路核對需要的原生輸出。來源、取證紀錄與清單由容器外的受信任步驟加入。
cd "$run"
cp --parents environment.log final.log logs/{backend,ci,controls,domain,il,report,runtime}.log \
    logs/{,gate-}{spec,code,domain}.json controls/{start-only,closed,other-venue,weak}/report.log "$HOME/evidence/"
