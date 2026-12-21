#!/usr/bin/env bash
# 在隔離容器內從預審輸入產生原生報告，任何部分失敗立即停止。
set -euo pipefail
export DOTNET_ROOT="$HOME/.pdd-kit/tools/dotnet-sdk/10.0.405"
export PATH="$DOTNET_ROOT:$HOME/bin:$PATH" DOTNET_NOLOGO=1 DOTNET_CLI_TELEMETRY_OPTOUT=1
[[ $(pdd-kit --version) == 'pdd-kit 0.0.14' && $(dotnet --version) == 10.0.405 ]]
mkdir -p ../logs
pdd-kit tool pulse-csharp ready
pdd-kit tool pulse-csharp trust-gate
echo '950260bb598cb14ffda6e2d59f821e6f6d37e580f4a63c9b819ef5b10af7e99f  .github/pdd-kit/trust-gate.mjs' | sha256sum -c -
git add src/*.cs src/Mask.csproj .github/pdd-kit/trust-gate.mjs
pdd-kit tool pulse-csharp trust-gate --check
dotnet build src/Mask.csproj -c Release > ../logs/build.log
inputs=(src/MaskRectangles.cs src/AreaSpots.cs src/AreaDomain.cs)
pdd-kit tool pulse-csharp report "${inputs[@]}" > ../logs/report.log 2>&1
grep -Fx 'palcs reports no diagnostic.' ../logs/report.log
for module in Func_MaskRectangles_HasArea Func_AreaSpots_Examples Func_AreaDomain_Check TranslationErrors; do
    grep -Fx "F* says: Verified module: $module" ../logs/report.log
done
pdd-kit tool pulse-csharp il "${inputs[@]}" | tee ../logs/il.log
pdd-kit tool pulse-csharp knowledge src/MaskRectangles.cs > ../knowledge.txt
sed -n '744,1089p' ../knowledge.txt | sed '1s/^[^`]*`//;$s/`$//' > ../ci.sh
echo '6a5ff6c678604314b7cd22499f9b3b90ba6b5fe83644b4a7525b87a9ab254c80  ../ci.sh' | sha256sum -c -
sh ../ci.sh > ../logs/ci.log 2>&1
grep -Fx 'trust account: justified' ../logs/ci.log
grep -F 'Verified module: Func_MaskRectangles_HasArea' ../logs/ci.log
for name in spec code domain; do
    kind=spec
    phase=plan
    inputs=(--input src/AreaSpots.cs)
    spots=(--spot src/AreaSpots.cs)
    if [[ $name = code ]]; then
        kind=code
        phase=prove
        inputs=(--input src/MaskRectangles.cs)
    elif [[ $name = domain ]]; then
        inputs+=(--input src/AreaDomain.cs)
        spots+=(--spot src/AreaDomain.cs)
    fi
    pdd-kit tool pulse-csharp mutate --kind "$kind" "${inputs[@]}" --work "$PWD/../work-$name" \
        --out "../logs/$name.json" --jobs 4 --timeout 180 src/MaskRectangles.cs
    pdd-kit tool pulse-csharp spec-quality --unit HasArea --phase "$phase" --relation in-place \
        --source src/MaskRectangles.cs --spec src/MaskRectangles.cs "${spots[@]}" --tests 4 \
        --report "../logs/$name.json" --out "../logs/gate-$name.json"
done
