#!/usr/bin/env bash
# 把 ops/ 下的配置填上真实服务器 IP，输出到 ops/private/rendered/（不入库），部署时从那里拿文件。
# 仓库是公开的：香港边缘节点 IP 写成 __HK_IP__，新加坡源站 IP 写成 __SG_IP__，真实值只放在
# ops/private/servers.env（不入库，格式见 ops/servers.env.example）。
# 没填就直接传上服务器的话，nginx -t / lego 会因为占位符当场报错，不会悄悄生效。
# 看门狗的 install.sh 在服务器上自己填 __HK_IP__，不需要这一步。
#
# 用法（在仓库根目录，Git Bash 或 Linux）：bash ops/render.sh
#
# Fills the server IPs into ops/ configs (placeholders __HK_IP__ / __SG_IP__, real values in
# the untracked ops/private/servers.env) and writes deployable copies to ops/private/rendered/.
set -euo pipefail

OPS="$(cd "$(dirname "$0")" && pwd)"
ENV_FILE="$OPS/private/servers.env"
OUT="$OPS/private/rendered"

if [ ! -f "$ENV_FILE" ]; then
  echo "缺 $ENV_FILE：照 ops/servers.env.example 建一个，填上真实 IP" >&2
  exit 1
fi
HK_IP="$(sed -n 's/^HK_IP=\([0-9.]*\)[[:space:]]*$/\1/p' "$ENV_FILE" | tr -d '\r')"
SG_IP="$(sed -n 's/^SG_IP=\([0-9.]*\)[[:space:]]*$/\1/p' "$ENV_FILE" | tr -d '\r')"
for pair in "HK_IP=$HK_IP" "SG_IP=$SG_IP"; do
  if ! printf '%s' "${pair#*=}" | grep -Eq '^([0-9]{1,3}\.){3}[0-9]{1,3}$'; then
    echo "$ENV_FILE 里的 ${pair%%=*} 不是合法 IPv4：'${pair#*=}'" >&2
    exit 1
  fi
done

rm -rf "$OUT"
count=0
while IFS= read -r -d '' src; do
  rel="${src#"$OPS"/}"
  dst="$OUT/$rel"
  mkdir -p "$(dirname "$dst")"
  sed "s/__HK_IP__/$HK_IP/g; s/__SG_IP__/$SG_IP/g" "$src" > "$dst"
  count=$((count + 1))
  echo "  $rel"
done < <(grep -rlZ --exclude-dir=private --exclude=render.sh --exclude=servers.env.example --exclude=install.sh \
           -e '__HK_IP__' -e '__SG_IP__' "$OPS")

echo ">> 已填好 $count 个文件 → ops/private/rendered/（目录结构与 ops/ 相同）"
