#!/usr/bin/env bash
#
# Downloads free per-country IP range lists (CIDR) from ipdeny.com and builds the
# nginx `geo` include that blocks them. No account / license key needed.
#
# Run as root:   sudo bash update-blocked-cidrs.sh
# Schedule weekly (cron) so the ranges stay fresh — see README.md.
#
# Blocked: Pakistan Iran Iraq North-Korea Myanmar Syria Cuba

set -euo pipefail

# ISO 3166-1 alpha-2, lowercase (ipdeny file names). Change this list to adjust.
COUNTRIES="pk ir iq kp mm sy cu"

DIR="/etc/nginx/geoblock"
OUT="$DIR/blocked-cidrs.conf"
BASE="https://www.ipdeny.com/ipblocks/data/aggregated"

if [ "$(id -u)" -ne 0 ]; then
    echo "Please run as root:  sudo bash $0" >&2
    exit 1
fi

mkdir -p "$DIR"
TMP="$(mktemp)"

for cc in $COUNTRIES; do
    echo "Fetching $cc ..."
    # Each line is a CIDR; append ' 1;' so nginx `geo` marks it blocked.
    if ! curl -fsS --retry 3 "$BASE/${cc}-aggregated.zone" | sed 's/$/ 1;/' >> "$TMP"; then
        echo "ERROR: could not download $cc list — aborting, nginx left unchanged." >&2
        rm -f "$TMP"
        exit 1
    fi
done

if [ ! -s "$TMP" ]; then
    echo "ERROR: downloaded list is empty — aborting." >&2
    rm -f "$TMP"
    exit 1
fi

mv "$TMP" "$OUT"
chmod 644 "$OUT"

# Validate config, then reload with zero downtime. If the test fails, nginx keeps
# running on its current config.
if nginx -t; then
    systemctl reload nginx
    echo "Done: $(grep -c . "$OUT") IP ranges blocked, nginx reloaded."
else
    echo "nginx -t FAILED — not reloaded. Check the config." >&2
    exit 1
fi
