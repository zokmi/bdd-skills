#!/usr/bin/env bash
# 以 3A 同版命令重建試算樣本，僅置換受測檔案，另存 Git 索引樹，沒有產品提交。
set -euo pipefail
base=$(cd "$(dirname "$0")/.." && pwd)
cd "$base"
echo '9939f2f314d262b86e7e1d52acfd4cc2a6b709a5fa3c8170ab4ced50b8e93aaa  run.sh' | sha256sum -c -
[[ $(pdd-kit --version) == 'pdd-kit 0.0.14' ]]
run=$(mktemp -d)
echo "$run"
mkdir -p "$run"/{trial,logs,run1/sample}
cp -r src tests probes check-domain.mjs .gitignore "$run/trial/"
cp 3c/Schedule.cs "$run/trial/src/"
# 固定雜湊的 3A 腳本只取安裝、驗證與品質命令，略過暫存提交和舊樣本專屬的 6/9 斷言。
sed -n '/^export DOTNET_NOLOGO=/,/^git add /p; /^pdd-kit tool pulse-csharp trust-gate --check$/,/^    cat .*gate-.*log"/p' run.sh > "$run/steps.sh"
cat >> "$run/steps.sh" <<'END'
    [[ $rc == 0 ]]
done
END
cd "$run/trial"
git init -q
{
    echo "Evidence: $run"
    source "$run/steps.sh"
} 2>&1 | tee "$run/final.log"
git diff --exit-code --quiet
{
    uname -m
    node -v
    pdd-kit --version
    git write-tree
    sha256sum /home/node/kit.tgz .github/pdd-kit/trust-gate.mjs ../logs/ci.sh \
        .pdd-kit/vendor/pal-csharp/src/Pal.Annotations/bin/Debug/net10.0/Pal.Annotations.dll
} > "$run/run1/environment.log"
cp --parents src/*.cs src/*.csproj tests/Program.cs tests/Checks.csproj probes/OutsideDomain.cs check-domain.mjs "$run/run1/sample/"
cp "$base"/{run.sh,controls.sh,verify-mutations.mjs,3c/trial.sh} "$run/run1/sample/"
cd "$run"
cp --parents final.log logs/{backend,ci,controls,domain,il,report,runtime}.log \
    logs/{,gate-}{spec,code,domain}.json controls/{start-only,closed,other-venue,weak}/report.log run1/
cd run1
find . -type f ! -name SHA256SUMS -print0 | LC_ALL=C sort -z | xargs -0 sha256sum > SHA256SUMS
sha256sum SHA256SUMS
