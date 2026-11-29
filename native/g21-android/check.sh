#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# mgu-deploy "check" (offline on purpose): the adb manifest reads and names Google's address, scrcpy's server
# is the file the manifest names, the picture decoder is in place. Nothing is fetched or run here.
set -eu
d=$(cd "$(dirname "$0")" && pwd)
exec /var/opt/jap-node22/current/bin/node "$d/g21-androidd.js" --check
