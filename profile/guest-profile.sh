#!/usr/bin/env bash
# Run one workload and record best-effort, per-scope cgroup v2 accounting.
# A scope probe can select the fallback before the workload is submitted.

number_or_null() {
    case $1 in ''|*[!0-9]*) printf null;; *)
        # Keep JSON and shell arithmetic bounded to signed 64-bit values.
        if ((${#1} > 18)); then printf null; else printf '%s' "$((10#$1))"; fi;; esac
}
read_counter() {
    local file=$1 key=$2 value
    value=$(awk -v key="$key" '$1 == key { print $2; exit }' "$file" 2>/dev/null)
    number_or_null "$value"
}
pressure() {
    local value
    value=$(awk '$1 == "some" { for (i=2; i<=NF; i++) if ($i ~ /^total=/) { sub(/^total=/, "", $i); print $i; exit } }' "$1" 2>/dev/null)
    number_or_null "$value"
}
delta() {
    if [[ $1 != null && $2 != null ]] && (( $2 >= $1 )); then printf '%s' "$(( $2 - $1 ))"; else printf null; fi
}
now_ms() {
    # /proc/uptime is monotonic and available on Linux with centisecond precision.
    awk '{ split($1,a,"."); printf "%.0f\n", a[1]*1000 + substr((a[2] "00"),1,2)*10 }' /proc/uptime 2>/dev/null
}
elapsed_ms() {
    if [[ $1 =~ ^[0-9]+$ && $2 =~ ^[0-9]+$ ]] && (( $2 >= $1 )); then printf '%s' "$(( $2 - $1 ))"; else printf 0; fi
}

if [[ ${1-} == --profile-inner ]]; then
    result=$2 workload=$3
    cg=$(awk -F: '$1 == "0" && $2 == "" { print $3; exit }' /proc/self/cgroup 2>/dev/null)
    dir=/sys/fs/cgroup$cg
    cpu0=null oom0=null cp0=null mp0=null ip0=null
    if [[ -n $cg && -f /sys/fs/cgroup/cgroup.controllers && -d $dir ]]; then
        cpu0=$(read_counter "$dir/cpu.stat" usage_usec)
        oom0=$(read_counter "$dir/memory.events" oom_kill)
        cp0=$(pressure "$dir/cpu.pressure")
        mp0=$(pressure "$dir/memory.pressure")
        ip0=$(pressure "$dir/io.pressure")
    fi
    start=$(now_ms)
    bash "$workload"
    status=$?
    elapsed=$(elapsed_ms "$start" "$(now_ms)")
    cpu=null peak=null oom=null cp=null mp=null ip=null source=elapsed-only
    if [[ -n $cg && -f /sys/fs/cgroup/cgroup.controllers && -d $dir ]]; then
        cpu=$(delta "$cpu0" "$(read_counter "$dir/cpu.stat" usage_usec)")
        peak=$(number_or_null "$(cat "$dir/memory.peak" 2>/dev/null)")
        oom=$(delta "$oom0" "$(read_counter "$dir/memory.events" oom_kill)")
        cp=$(delta "$cp0" "$(pressure "$dir/cpu.pressure")")
        mp=$(delta "$mp0" "$(pressure "$dir/memory.pressure")")
        ip=$(delta "$ip0" "$(pressure "$dir/io.pressure")")
        if [[ $cpu != null || $peak != null || $oom != null || $cp != null || $mp != null || $ip != null ]]; then source=cgroup-v2; fi
    fi
    printf '%s %s %s %s %s %s %s %s %s\n' "$status" "$elapsed" "$cpu" "$peak" "$oom" "$cp" "$mp" "$ip" "$source" > "$result"
    exit "$status"
fi

if [[ $# != 2 ]]; then
    printf 'Usage: %s WORKLOAD OUTPUT.json\n' "$0" >&2
    exit 2
fi
workload=$1 output=$2
# A sibling temporary directory makes the final rename atomic on the same filesystem.
outdir=$(dirname -- "$output")
tmp=$(mktemp -d "$outdir/.guest-profile.XXXXXXXX") || exit 1
trap 'rm -rf -- "$tmp"' EXIT
script=$(cd -- "$(dirname -- "$0")" && pwd -P)/$(basename -- "$0")
status=null elapsed=0 cpu=null peak=null oom=null cp=null mp=null ip=null source=elapsed-only
scope=()
use_scope=false
if command -v systemd-run >/dev/null 2>&1; then
    if [[ $(id -u) == 0 ]]; then scope=(--system); else scope=(--user); fi
    if systemd-run "${scope[@]}" --scope --quiet true >/dev/null 2>&1; then
        use_scope=true
    fi
fi
if [[ $use_scope == true ]]; then
    start=$(now_ms)
    systemd-run "${scope[@]}" --scope --quiet bash "$script" --profile-inner "$tmp/result" "$workload"
    scope_status=$?
    if [[ -s $tmp/result ]]; then
        read -r status elapsed cpu peak oom cp mp ip source < "$tmp/result"
    else
        elapsed=$(elapsed_ms "$start" "$(now_ms)")
    fi
else
    start=$(now_ms)
    bash "$workload"
    status=$?
    elapsed=$(elapsed_ms "$start" "$(now_ms)")
fi
online=$(number_or_null "$(getconf _NPROCESSORS_ONLN 2>/dev/null)")
[[ $online != 0 ]] || online=null
mem_kib=$(read_counter /proc/meminfo MemTotal:)
memory_total=null
if [[ $mem_kib != null ]] && (( mem_kib > 0 && mem_kib <= 9000000000000000 )); then memory_total=$((mem_kib * 1024)); fi
if ! printf '{"version":1,"elapsedMs":%s,"exitCode":%s,"cpuUsageUs":%s,"memoryPeakBytes":%s,"oomKills":%s,"cpuPressureUs":%s,"memoryPressureUs":%s,"ioPressureUs":%s,"onlineCpus":%s,"memoryTotalBytes":%s,"source":"%s"}\n' "$elapsed" "$status" "$cpu" "$peak" "$oom" "$cp" "$mp" "$ip" "$online" "$memory_total" "$source" > "$tmp/profile.json" ||
    ! mv -Tf -- "$tmp/profile.json" "$output"; then
    printf 'Could not save the workload profile.\n' >&2
fi
if [[ $status == null ]]; then exit "${scope_status:-1}"; else exit "$status"; fi
