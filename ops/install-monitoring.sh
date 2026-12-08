#!/usr/bin/env bash
# Idempotent installer of the SERVEROS monitoring stack on vytvorit-web.
#
#   Grafana Alloy                 apt.grafana.com (signed-by keyring, pinned version)
#   Prometheus, Alertmanager      official GitHub release archives, pinned, sha256 verified
#
# Grafana and Loki were removed in December 2026 (the dashboards were not used, and the
# server needed the memory and disk). --apply uninstalls them where they are still
# present, after the new Alloy config and alert rules are live, so no alert fires.
#
# Run ON THE SERVER as root from a copy of the ops/ directory
# (ops/deploy.sh --apply syncs it to /opt/servero-ops):
#
#   /opt/servero-ops/install-monitoring.sh            # = --dry-run, changes nothing
#   /opt/servero-ops/install-monitoring.sh --apply
#
# Dry run only reads system state and prints every action and config diff.
# Apply never overwrites existing secrets; it creates placeholders once.
set -euo pipefail

# ---------------------------------------------------------------- pinned versions
PROMETHEUS_VERSION=3.15.0
PROMETHEUS_SHA256=2a542df32eac02ee17b9d844fb2aa1de00dafa5476579ba8a3ba862e9d572ea0
ALERTMANAGER_VERSION=0.34.1
ALERTMANAGER_SHA256=265b9d1e55ef0d5306a436018af6d2b686c2ce051f03d968f7464ecb1372a7e8
ALLOY_VERSION=1.20.1-1
GRAFANA_APT_KEY_FPR=B53AE77BADB630A683046005963FA27710458545

OPS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MON="$OPS_DIR/monitoring"
SYSD="$OPS_DIR/systemd"
CACHE=/var/cache/servero-monitoring
MODE=dry-run

usage() {
    awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "$0"
    exit "${1:-0}"
}

for arg in "$@"; do
    case "$arg" in
        --dry-run) MODE=dry-run ;;
        --apply) MODE=apply ;;
        -h | --help) usage 0 ;;
        *) echo "Unknown argument: $arg" >&2; usage 2 ;;
    esac
done

# ---------------------------------------------------------------- helpers
declare -A CHANGED=()
WARNINGS=()

say() { printf '\033[1m==>\033[0m %s\n' "$*"; }
note() { printf '    %s\n' "$*"; }
warn() { printf '\033[33mWARN\033[0m %s\n' "$*" >&2; WARNINGS+=("$*"); }
die() { printf '\033[31mERROR\033[0m %s\n' "$*" >&2; exit 1; }
dry() { [[ "$MODE" == dry-run ]]; }

# run CMD...: execute in apply mode, print in dry-run mode.
run() {
    if dry; then
        printf '    [dry-run] %s\n' "$*"
    else
        printf '    + %s\n' "$*"
        "$@"
    fi
}

# install_file SRC DST MODE OWNER GROUP [UNIT]: copy when content or
# metadata differs and flag UNIT as changed. Dry run prints a unified diff.
install_file() {
    local src=$1 dst=$2 mode=$3 owner=$4 group=$5 unit=${6:-}
    [[ -f "$src" ]] || die "missing source file $src"
    if [[ -f "$dst" ]] && cmp -s "$src" "$dst"; then
        local cur
        cur="$(stat -c '%a %U %G' "$dst" 2>/dev/null || true)"
        if [[ "$cur" == "${mode#0} $owner $group" ]]; then
            return 0
        fi
        note "metadata of $dst: '$cur' -> '${mode#0} $owner $group'"
    elif [[ -f "$dst" ]]; then
        note "update $dst"
        diff -u "$dst" "$src" | sed 's/^/      /' || true
    else
        note "new file $dst"
    fi
    run install -D -m "$mode" -o "$owner" -g "$group" "$src" "$dst"
    if [[ -n "$unit" ]]; then CHANGED[$unit]=1; fi
}

ensure_dir() {
    local dir=$1 mode=$2 owner=$3 group=$4
    if [[ -d "$dir" ]]; then
        local cur
        cur="$(stat -c '%a %U %G' "$dir")"
        [[ "$cur" == "${mode#0} $owner $group" ]] && return 0
        note "fix $dir: '$cur' -> '${mode#0} $owner $group'"
    fi
    run install -d -m "$mode" -o "$owner" -g "$group" "$dir"
}

ensure_system_user() {
    local name=$1 home=$2
    if id -u "$name" >/dev/null 2>&1; then
        return 0
    fi
    run useradd --system --user-group --no-create-home --home-dir "$home" \
        --shell /usr/sbin/nologin "$name"
}

# write_secret_once DST MODE OWNER GROUP CONTENT: create only when missing.
write_secret_once() {
    local dst=$1 mode=$2 owner=$3 group=$4 content=$5
    if [[ -e "$dst" ]]; then
        note "keep existing secret $dst"
        return 0
    fi
    if dry; then
        note "[dry-run] create placeholder secret $dst ($mode $owner:$group)"
        return 0
    fi
    install -d -m 0750 -o root -g "$group" "$(dirname "$dst")"
    # Single-value secrets (DSN, tokens, passwords) are read verbatim by Alloy and Alertmanager,
    # so they must not end with a newline; multi-line env files keep theirs.
    if [[ "$content" == *$'\n'* ]]; then
        (umask 077 && printf '%s\n' "$content" > "$dst")
    else
        (umask 077 && printf '%s' "$content" > "$dst")
    fi
    chown "$owner:$group" "$dst"
    chmod "$mode" "$dst"
    note "created $dst"
}

random_secret() { openssl rand -hex 24; }

# fetch_release NAME VERSION URL SHA256 ARCHIVE_TYPE
fetch_release() {
    local name=$1 version=$2 url=$3 sha=$4 kind=$5
    local target="/opt/$name/$version"
    local file="$CACHE/${url##*/}"
    if [[ -x "$target/$name" ]]; then
        note "$name $version already installed in $target"
    else
        note "download $url"
        note "verify sha256 $sha"
        if ! dry; then
            install -d -m 0755 "$CACHE" "$target"
            curl -fsSL --retry 3 -o "$file.part" "$url"
            echo "$sha  $file.part" | sha256sum -c --quiet - || die "sha256 mismatch for $url"
            mv "$file.part" "$file"
            case "$kind" in
                tar) tar -xzf "$file" -C "$target" --strip-components=1 --no-same-owner ;;
                *) die "unknown archive type $kind" ;;
            esac
            chown -R root:root "$target"
            chmod 0755 "$target/$name"
        else
            note "[dry-run] extract to $target"
        fi
        CHANGED[$name]=1
    fi
    local link="/opt/$name/current"
    if [[ "$(readlink "$link" 2>/dev/null || true)" != "$target" ]]; then
        run ln -sfn "$target" "$link"
        CHANGED[$name]=1
    fi
}

# ---------------------------------------------------------------- preflight
say "Mode: $MODE (ops dir $OPS_DIR)"
if ! dry && [[ $EUID -ne 0 ]]; then
    die "--apply must run as root"
fi
[[ -d "$MON" && -d "$SYSD" ]] || die "run from the ops/ directory (missing monitoring/ or systemd/)"

ARCH="$(dpkg --print-architecture 2>/dev/null || uname -m)"
if [[ "$ARCH" != amd64 && "$ARCH" != x86_64 ]]; then
    if dry; then warn "architecture $ARCH is not amd64; archives are pinned for linux-amd64"; else die "architecture $ARCH is not amd64"; fi
fi
for tool in curl gpg sha256sum tar openssl systemctl; do
    command -v "$tool" >/dev/null 2>&1 || warn "missing tool: $tool"
done
if [[ -r /proc/meminfo ]]; then
    avail_mb=$(( $(awk '/MemAvailable/ {print $2}' /proc/meminfo) / 1024 ))
    note "MemAvailable: ${avail_mb} MiB (stack budget: MemoryMax sum 550 MiB, typical use ~250 MiB)"
    if (( avail_mb < 500 )); then
        warn "less than 500 MiB available; free memory first (see README, RAM budget)"
    fi
fi

# ---------------------------------------------------------------- apt: Alloy
say "Grafana apt repository for Alloy (signed-by /etc/apt/keyrings/grafana.gpg)"
KEYRING=/etc/apt/keyrings/grafana.gpg
if [[ -s "$KEYRING" ]] && gpg --show-keys --with-colons "$KEYRING" 2>/dev/null | grep -q "^fpr:::::::::$GRAFANA_APT_KEY_FPR:"; then
    note "keyring present with fingerprint $GRAFANA_APT_KEY_FPR"
else
    note "fetch https://apt.grafana.com/gpg.key, expect fingerprint $GRAFANA_APT_KEY_FPR"
    if ! dry; then
        tmpkey="$(mktemp)"
        curl -fsSL https://apt.grafana.com/gpg.key -o "$tmpkey"
        gpg --show-keys --with-colons "$tmpkey" | grep -q "^fpr:::::::::$GRAFANA_APT_KEY_FPR:" \
            || { rm -f "$tmpkey"; die "Grafana apt key fingerprint mismatch"; }
        install -d -m 0755 /etc/apt/keyrings
        gpg --dearmor --yes -o "$KEYRING" "$tmpkey"
        chmod 0644 "$KEYRING"
        rm -f "$tmpkey"
    fi
fi

APT_TMP="$(mktemp -d)"
trap 'rm -rf "$APT_TMP"' EXIT
cat > "$APT_TMP/grafana.sources" <<EOF
Types: deb
URIs: https://apt.grafana.com
Suites: stable
Components: main
Architectures: amd64
Signed-By: $KEYRING
EOF
cat > "$APT_TMP/servero-monitoring.pref" <<EOF
# Managed by ops/install-monitoring.sh: keep Alloy on a tested version.
Package: alloy
Pin: version $ALLOY_VERSION
Pin-Priority: 1001
EOF
install_file "$APT_TMP/grafana.sources" /etc/apt/sources.list.d/grafana.sources 0644 root root apt
install_file "$APT_TMP/servero-monitoring.pref" /etc/apt/preferences.d/servero-monitoring.pref 0644 root root apt

have_pkg() { [[ "$(dpkg-query -W -f='${Version}' "$1" 2>/dev/null || true)" == "$2" ]]; }
if have_pkg alloy "$ALLOY_VERSION"; then
    note "alloy $ALLOY_VERSION already installed"
else
    if [[ -n "${CHANGED[apt]:-}" ]] || dry; then run apt-get update; fi
    run env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        "alloy=$ALLOY_VERSION"
    CHANGED[alloy]=1
fi

# ---------------------------------------------------------------- release archives
say "Prometheus, Alertmanager (GitHub releases, sha256 verified)"
fetch_release prometheus "$PROMETHEUS_VERSION" \
    "https://github.com/prometheus/prometheus/releases/download/v$PROMETHEUS_VERSION/prometheus-$PROMETHEUS_VERSION.linux-amd64.tar.gz" \
    "$PROMETHEUS_SHA256" tar
fetch_release alertmanager "$ALERTMANAGER_VERSION" \
    "https://github.com/prometheus/alertmanager/releases/download/v$ALERTMANAGER_VERSION/alertmanager-$ALERTMANAGER_VERSION.linux-amd64.tar.gz" \
    "$ALERTMANAGER_SHA256" tar

# ---------------------------------------------------------------- users and directories
say "System users and directories"
ensure_system_user prometheus /var/lib/prometheus
ensure_system_user alertmanager /var/lib/alertmanager

# Groups of users created by apt or not yet existing in dry-run fall back to root.
grp() { getent group "$1" >/dev/null 2>&1 && echo "$1" || echo root; }

ensure_dir /etc/prometheus 0755 root root
ensure_dir /etc/prometheus/rules 0755 root root
ensure_dir /var/lib/prometheus 0750 "$(id -un prometheus 2>/dev/null || echo root)" "$(grp prometheus)"
ensure_dir /etc/alertmanager 0755 root root
ensure_dir /var/lib/alertmanager 0750 "$(id -un alertmanager 2>/dev/null || echo root)" "$(grp alertmanager)"
ensure_dir /var/lib/node_exporter 0755 root root
ensure_dir /var/lib/node_exporter/textfile 0755 root root
ensure_dir /etc/servero-monitoring 0750 root root
ensure_dir /var/www/acme 0755 root root

# ---------------------------------------------------------------- configs
say "Configuration files"
install_file "$MON/prometheus/prometheus.yml" /etc/prometheus/prometheus.yml 0644 root root prometheus
for rule in "$MON"/prometheus/rules/*.yml; do
    install_file "$rule" "/etc/prometheus/rules/${rule##*/}" 0644 root root prometheus
done
install_file "$MON/alertmanager/alertmanager.yml" /etc/alertmanager/alertmanager.yml 0640 root "$(grp alertmanager)" alertmanager
install_file "$MON/alloy/config.alloy" /etc/alloy/config.alloy 0644 root root alloy
install_file "$MON/backup-metrics.py" /usr/local/sbin/servero-backup-metrics 0755 root root
install_file "$MON/site-usage-metrics.py" /usr/local/sbin/servero-site-usage 0755 root root

# ---------------------------------------------------------------- secrets (created once)
say "Secrets (placeholders are created once and never overwritten)"
write_secret_once /etc/alertmanager/secrets/smtp_password 0640 root "$(grp alertmanager)" "CHANGE_ME"
write_secret_once /etc/alertmanager/secrets/telegram_bot_token 0640 root "$(grp alertmanager)" "CHANGE_ME"

if [[ -e /etc/servero-monitoring/mysql-users.sql ]]; then
    note "keep existing /etc/servero-monitoring/mysql-users.sql"
elif [[ -e /etc/alloy/secrets/mysql_dsn ]]; then
    # The password in the SQL file must match the DSN, so never regenerate one alone.
    warn "mysql-users.sql is missing but mysql_dsn exists; remove both to regenerate"
elif dry; then
    note "[dry-run] generate a password for MySQL user exporter"
    note "[dry-run] write /etc/alloy/secrets/mysql_dsn and"
    note "[dry-run]       /etc/servero-monitoring/mysql-users.sql (to be run by an admin)"
else
    exporter_pw="$(random_secret)"
    write_secret_once /etc/alloy/secrets/mysql_dsn 0640 root "$(grp alloy)" \
        "exporter:${exporter_pw}@(127.0.0.1:3306)/"
    (umask 077 && cat > /etc/servero-monitoring/mysql-users.sql <<EOF
-- Read-only MySQL user for monitoring. Run once as a MySQL admin, e.g.:
--   clpctl db:show:master-credentials
--   mysql -h 127.0.0.1 -u root -p < /etc/servero-monitoring/mysql-users.sql
CREATE USER IF NOT EXISTS 'exporter'@'localhost' IDENTIFIED BY '${exporter_pw}' WITH MAX_USER_CONNECTIONS 3;
CREATE USER IF NOT EXISTS 'exporter'@'127.0.0.1' IDENTIFIED BY '${exporter_pw}' WITH MAX_USER_CONNECTIONS 3;
GRANT PROCESS, REPLICATION CLIENT ON *.* TO 'exporter'@'localhost', 'exporter'@'127.0.0.1';
GRANT SELECT ON performance_schema.* TO 'exporter'@'localhost', 'exporter'@'127.0.0.1';
EOF
    )
    chmod 0600 /etc/servero-monitoring/mysql-users.sql
    note "created /etc/servero-monitoring/mysql-users.sql (run it as MySQL admin, see README)"
    unset exporter_pw
fi

# ---------------------------------------------------------------- systemd units
say "systemd units"
for unit in prometheus.service alertmanager.service \
    servero-backup-metrics.service servero-backup-metrics.timer \
    servero-site-usage.service servero-site-usage.timer; do
    install_file "$SYSD/$unit" "/etc/systemd/system/$unit" 0644 root root "${unit%.service}"
done
install_file "$SYSD/alloy.service.d/override.conf" /etc/systemd/system/alloy.service.d/override.conf 0644 root root alloy
install_file "$SYSD/journald.conf.d/servero.conf" /etc/systemd/journald.conf.d/servero.conf 0644 root root journald
run systemctl daemon-reload
# journald applies SystemMaxUse on restart and deletes the oldest files above it.
if [[ -n "${CHANGED[journald]:-}" ]]; then run systemctl restart systemd-journald; fi

# ---------------------------------------------------------------- validate before (re)start
say "Validate configs with the installed binaries"
if dry; then
    note "[dry-run] promtool check config /etc/prometheus/prometheus.yml"
    note "[dry-run] amtool check-config /etc/alertmanager/alertmanager.yml"
    note "[dry-run] alloy validate /etc/alloy/config.alloy"
else
    /opt/prometheus/current/promtool check config /etc/prometheus/prometheus.yml
    /opt/alertmanager/current/amtool check-config /etc/alertmanager/alertmanager.yml
    /usr/bin/alloy validate /etc/alloy/config.alloy
fi

# ---------------------------------------------------------------- enable and (re)start
say "Enable and start services"
# Start order: storage first, then the agent.
for svc in prometheus alertmanager alloy; do
    if dry; then
        state="$(systemctl is-active "$svc" 2>/dev/null || true)"
        note "[dry-run] systemctl enable $svc (now: ${state:-unknown})${CHANGED[$svc]:+, restart because config changed}"
        continue
    fi
    systemctl enable --quiet "$svc"
    if [[ -n "${CHANGED[$svc]:-}" ]] || ! systemctl is-active --quiet "$svc"; then
        note "restart $svc"
        systemctl restart "$svc"
    fi
done
run systemctl enable --now servero-backup-metrics.timer
if ! dry; then systemctl start servero-backup-metrics.service; fi
# Measured once a day; on the first install the first run starts now in the background (it may take minutes).
run systemctl enable --now servero-site-usage.timer
if ! dry && [ ! -e /var/lib/node_exporter/textfile/servero_site_usage.prom ]; then
    systemctl start --no-block servero-site-usage.service
fi

# ---------------------------------------------------------------- retired: Grafana and Loki
# Runs after Alloy and Prometheus restarted above, so nothing still probes
# monitor.serveros.cz, scrapes Loki or Grafana, or alerts on their units when they stop.
say "Remove Grafana and Loki (retired)"
retired=0
for svc in grafana-server loki; do
    if [[ -n "$(systemctl list-unit-files "$svc.service" --no-legend 2>/dev/null)" ]]; then
        run systemctl disable --now "$svc"
        retired=1
    fi
done
if dpkg-query -W -f='${Status}' grafana 2>/dev/null | grep -q 'ok installed'; then
    run env DEBIAN_FRONTEND=noninteractive apt-get purge -y grafana
    retired=1
fi
# The monitor.serveros.cz vhost only proxied Grafana. Its certificate is no longer issued.
if [[ -e /etc/nginx/sites-enabled/monitor.serveros.cz.conf ]]; then
    run rm -f /etc/nginx/sites-enabled/monitor.serveros.cz.conf
    if ! dry; then
        if nginx -t -q; then
            systemctl reload nginx
        else
            warn "nginx -t failed after removing the monitor vhost; fix and reload by hand"
        fi
    fi
    retired=1
fi
if [[ -d /etc/letsencrypt/live/monitor.serveros.cz ]]; then
    run certbot delete --non-interactive --cert-name monitor.serveros.cz
fi
for path in /etc/systemd/system/loki.service /etc/systemd/system/grafana-server.service.d \
    /opt/loki /etc/loki /var/lib/loki /etc/grafana /var/lib/grafana /var/log/grafana /usr/share/grafana \
    /etc/servero-monitoring/grafana.env \
    /etc/nginx/ssl-certificates/monitor.serveros.cz.crt /etc/nginx/ssl-certificates/monitor.serveros.cz.key \
    "$CACHE"/loki-linux-amd64.zip; do
    if [[ -e "$path" ]]; then
        run rm -rf "$path"
        retired=1
    fi
done
if id -u loki >/dev/null 2>&1; then
    run userdel loki
fi
# Alloy stays in the CloudPanel site groups it was added to for Loki: ZUBZI's textfile
# metrics are symlinks into /home/zubzi (0750), readable only through the zubzi group.
if ((retired)); then
    run systemctl daemon-reload
    note "MySQL user grafana_ro is unused now; as MySQL admin: DROP USER IF EXISTS 'grafana_ro'@'localhost', 'grafana_ro'@'127.0.0.1';"
else
    note "nothing left to remove"
fi

# ---------------------------------------------------------------- health
say "Health checks"
if dry; then
    note "[dry-run] curl 127.0.0.1:9090/-/ready, 9093/-/ready, 12345/-/ready"
else
    sleep 5
    for url in http://127.0.0.1:9090/-/ready http://127.0.0.1:9093/-/ready http://127.0.0.1:12345/-/ready; do
        code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$url" || true)"
        if [[ "$code" == 200 ]]; then note "OK   $url"; else warn "$code $url (re-check in ~30 s)"; fi
    done
    systemctl --no-pager --lines=0 status prometheus alertmanager alloy | grep -E '^\S|Memory:' || true
fi

say "Next steps"
note "1. Run /etc/servero-monitoring/mysql-users.sql as MySQL admin, then: systemctl restart alloy"
note "2. Fill SMTP and Telegram secrets in /etc/alertmanager/secrets/, then: systemctl restart alertmanager"
if ((${#WARNINGS[@]})); then
    say "Warnings"
    for w in "${WARNINGS[@]}"; do note "- $w"; done
fi
if dry; then say "Dry run finished; nothing was changed. Re-run with --apply."; fi
