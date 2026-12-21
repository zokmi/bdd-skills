#!/usr/bin/env bash
# 將錯誤版本放在獨立目錄，以同一組 C# 測試及契約範例驗證反例。
set -euo pipefail
out=${1:?pass a new absolute directory outside the project}
[[ $out = /* && ! -e $out && $out != "$PWD"/* ]]
mkdir "$out"
for name in start-only closed other-venue weak; do
    root="$out/$name"
    mkdir -p "$root/src" "$root/tests"
    cp src/*.cs src/*.csproj "$root/src/"
    cp tests/*.cs tests/*.csproj "$root/tests/"
    mkdir -p "$root/.pdd-kit/vendor"
    cp -r .pdd-kit/vendor/pal-csharp "$root/.pdd-kit/vendor/"
    (
        cd "$root"
        case $name in
            start-only) sed -i 's/return same .*/return same \&\& a <= c \&\& c < b;/' src/Schedule.cs ;;
            closed) sed -i 's/return same .*/return same \&\& a <= d \&\& c <= b;/' src/Schedule.cs ;;
            other-venue) sed -i 's/return same .*/return a < d \&\& c < b;/' src/Schedule.cs ;;
            weak) sed -i 's/Result == (same .*)"/!Result || same"/' src/Schedule.cs ;;
        esac
        dotnet build tests/Checks.csproj -c Release > build.log 2>&1
        rc=0
        dotnet run -c Release --no-build --project tests/Checks.csproj > runtime.log 2>&1 || rc=$?
        echo "$name runtime=$rc"
        case $name in
            start-only) diff=50; row=SC-01-encloses ;;
            closed) diff=40; row=SC-02-touch ;;
            other-venue) diff=155; row=SC-02-other ;;
            weak) diff=0 ;;
        esac
        if [[ $name = weak ]]; then
            [[ $rc = 0 ]]
            grep -Fxq 'cases=450 differences=0 rowErrors=0' runtime.log
            target=Func_ScheduleSpots_Examples
            other=Func_Schedule_HasConflict
        else
            [[ $rc = 1 ]]
            grep -Fxq "cases=450 differences=$diff rowErrors=1" runtime.log
            grep -Eq "^$row expected=(True actual=False|False actual=True)$" runtime.log
            target=Func_Schedule_HasConflict
            other=Func_ScheduleSpots_Examples
        fi
        cat runtime.log
        status=0
        pdd-kit tool pulse-csharp report src/Schedule.cs src/ScheduleSpots.cs > report.log 2>&1 || status=$?
        echo "$name report=$status"
        [[ $status = 0 ]]
        grep -Fxq 'palcs reports no diagnostic.' report.log
        grep -Fxq "F* says: Verified module: $other" report.log
        grep -Fxq 'F* says: Verified module: TranslationErrors' report.log
        [[ $(grep -c '^ERROR ' report.log) = 1 ]]
        grep -Eq "^ERROR 19 .*/$target[.]fst:.*Failed to prove pure property" report.log
        echo "F* rejected $target as expected"
    )
done
