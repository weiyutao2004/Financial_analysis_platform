#!/bin/sh
set -eu
cd "$(dirname "$0")"
for python_bin in python3.12 python3 python3.13 python3.11 python; do
    if "$python_bin" -c 'import sys; sys.exit(sys.version_info < (3, 11))' 2>/dev/null; then
        exec "$python_bin" start.py "$@"
    fi
done
echo "请先安装 Python 3.11 或更高版本，推荐 Python 3.12。https://www.python.org/downloads/" >&2
exit 1
