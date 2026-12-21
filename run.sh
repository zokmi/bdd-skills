#!/usr/bin/env bash
# 在一次性專案重跑證明。外層 Git 工作區不會被加入檔案或改寫。
set -euo pipefail
[[ $(pdd-kit --version) = "pdd-kit 0.0.14" ]]
base=$(cd "$(dirname "$0")" && pwd)
run=$(mktemp -d)
echo "Evidence: $run"
mkdir -p "$run"/{trial/{src,tests,probes},logs}
cp "$base"/{check-domain.mjs,.gitignore} "$run/trial/"
cp "$base"/src/*.{cs,csproj} "$run/trial/src/"
cp "$base"/tests/*.{cs,csproj} "$run/trial/tests/"
cp "$base"/probes/*.cs "$run/trial/probes/"
cd "$run/trial"
git init -q
export DOTNET_NOLOGO=1 DOTNET_CLI_TELEMETRY_OPTOUT=1
pdd-kit tool pulse-csharp install
export DOTNET_ROOT="${PDD_KIT_TOOLS_HOME:-$HOME/.pdd-kit/tools}/dotnet-sdk/10.0.405"
export PATH="$DOTNET_ROOT:$PATH"
[[ $(dotnet --version) = 10.0.405 ]]
pdd-kit tool pulse-csharp ready
pdd-kit tool pulse-csharp trust-gate
echo '950260bb598cb14ffda6e2d59f821e6f6d37e580f4a63c9b819ef5b10af7e99f  .github/pdd-kit/trust-gate.mjs' | sha256sum -c -
git add src tests probes check-domain.mjs .gitignore .github/pdd-kit/trust-gate.mjs
git -c user.name=Pilot -c user.email=pilot@example.invalid commit -qm Fixture
pdd-kit tool pulse-csharp trust-gate --check
pdd-kit tool backend src/Schedule.cs::HasConflict | tee ../logs/backend.log
dotnet run --project tests/Checks.csproj -c Release | tee ../logs/runtime.log
pdd-kit tool pulse-csharp report src/Schedule.cs src/ScheduleSpots.cs src/CommonMinute.cs > ../logs/report.log 2>&1
grep -Fxq 'palcs reports no diagnostic.' ../logs/report.log
for module in Func_Schedule_HasConflict Func_ScheduleSpots_Examples Func_CommonMinute_Check TranslationErrors; do
    grep -Fx "F* says: Verified module: $module" ../logs/report.log
done
pdd-kit tool pulse-csharp il src/Schedule.cs src/ScheduleSpots.cs src/CommonMinute.cs | tee ../logs/il.log

# 僅執行已審查的固定版上游 CI 片段，內容或行數變更時停止。
pdd-kit tool pulse-csharp knowledge src/Schedule.cs > ../logs/knowledge.txt
sed -n '744,1089p' ../logs/knowledge.txt | sed '1s/^[^`]*`//;$s/`$//' > ../logs/ci.sh
echo '6a5ff6c678604314b7cd22499f9b3b90ba6b5fe83644b4a7525b87a9ab254c80  ../logs/ci.sh' | sha256sum -c -
sh ../logs/ci.sh > ../logs/ci.log 2>&1
grep -Fx 'trust account: justified' ../logs/ci.log
grep -F 'Verified module: Func_Schedule_HasConflict' ../logs/ci.log
grep -F 'Verified module: Func_ScheduleSpots_Examples' ../logs/ci.log

grep -F 'Verified module: Func_CommonMinute_Check' ../logs/ci.log
bash "$base/controls.sh" "$run/controls" | tee ../logs/controls.log
node check-domain.mjs > ../logs/domain.log

# 保留內建規格檢查未攔截的變體。另跑補強版，兩份結果不可相互覆蓋。
for name in spec code domain; do
    kind=spec
    phase=plan
    inputs=(--input src/ScheduleSpots.cs)
    spots=(--spot src/ScheduleSpots.cs)
    if [[ $name = code ]]; then
        kind=code
        phase=prove
        inputs=(--input src/Schedule.cs)
    elif [[ $name = domain ]]; then
        inputs+=(--check 'node check-domain.mjs' --input probes/OutsideDomain.cs --input check-domain.mjs)
        spots+=(--spot probes/OutsideDomain.cs)
    fi
    report="$run/logs/$name.json"
    pdd-kit tool pulse-csharp mutate --kind "$kind" "${inputs[@]}" --work "$run/work-$name" \
        --out "$report" --jobs 4 --timeout 180 src/Schedule.cs |& tee "../logs/mutate-$name.log"
    rc=0
    pdd-kit tool pulse-csharp spec-quality --unit HasConflict --phase "$phase" --relation in-place \
        --source src/Schedule.cs --spec src/Schedule.cs "${spots[@]}" --tests 4 --report "$report" \
        --out "$run/logs/gate-$name.json" > "../logs/gate-$name.log" 2>&1 || rc=$?
    cat "../logs/gate-$name.log"
    if [[ $name = spec ]]; then
        [[ $rc = 1 ]]
        grep -Fq 'spec mutants: 6 of 9 killed, 3 survived' ../logs/gate-spec.log
    else
        [[ $rc = 0 ]]
    fi
done
node "$base/verify-mutations.mjs" "$run/logs"
echo "Reproduced the pilot, including the expected native spec gate failure. Evidence: $run"
