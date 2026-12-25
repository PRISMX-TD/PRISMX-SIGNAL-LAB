#!/usr/bin/env bash
# 安装 / 更新 PRISMX 后端看门狗。先把代码推到 main，再在 SG 服务器上执行（一整行）：
#   sudo sh -c 'd=$(mktemp -d) && git clone -q --depth 1 https://github.com/PRISMX-TD/PRISMX-SIGNAL-LAB.git "$d" && bash "$d/ops/watchdog/sg/install.sh"; rm -rf "$d"'
# 不要用 sudo 直接跑 ~/PRISMX-SIGNAL-LAB 里的这一份：那个目录 ubuntu 可写，以 root 执行它等于让
# 能登录 ubuntu 的人拿到 root。上面这行让 root 自己从 GitHub 取一份干净的代码。
# Don't sudo the copy in ubuntu's repo: ubuntu can edit it, so running it as root is a
# privilege escalation. The line above makes root fetch its own clean copy from GitHub.
# 可以反复执行：会覆盖脚本和服务文件，但不会覆盖已有的 /etc/prismx-watchdog.env。
#
# 卸载：
#   sudo systemctl disable --now prismx-watchdog
#   sudo rm /etc/systemd/system/prismx-watchdog.service && sudo systemctl daemon-reload
#   sudo rm -r /opt/prismx-watchdog      （配置 /etc/prismx-watchdog.env、口令 /etc/prismx-watchdog.operators 按需删除）
#   nginx 里 include snippets/prismx-ops.conf 那一行删掉并 reload
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "请用 sudo 运行：sudo bash $0" >&2
  exit 1
fi

HERE="$(cd "$(dirname "$0")" && pwd -P)"

# 只装「只有 root 能改」的代码：这个目录、里面的文件、每一级上级目录都查。
# （带粘滞位的 /tmp 可以：别人动不了 root 在里面建的目录。）
# Install only code that nobody but root can modify: this dir, its files and every parent.
untrusted="$(find "$HERE" \( ! -user root -o -perm /022 \) -print -quit)"
dir="$HERE"
while [ -z "$untrusted" ] && [ "$dir" != / ]; do
  dir="$(dirname "$dir")"
  untrusted="$(find "$dir" -maxdepth 0 \( ! -user root -o -perm /022 ! -perm -1000 \) -print)"
done
if [ -n "$untrusted" ]; then
  echo "拒绝安装：$untrusted 不是只有 root 能改。请照本脚本开头那一行，让 root 从 GitHub 取代码来装。" >&2
  exit 1
fi
echo ">> 代码版本：$(git -C "$HERE" log -1 --format='%h %s' 2>/dev/null || echo 未知)"

echo ">> 自检：跑一遍单元测试"
(cd "$HERE" && PYTHONDONTWRITEBYTECODE=1 python3 -m unittest test_prismx_watchdog test_prismx_ops 2>&1 | tail -3)

echo ">> 安装脚本到 /opt/prismx-watchdog（属主 root）"
install -d -m 755 -o root -g root /opt/prismx-watchdog
install -m 755 -o root -g root "$HERE/prismx_watchdog.py" /opt/prismx-watchdog/prismx_watchdog.py
install -m 644 -o root -g root "$HERE/prismx_ops.py" /opt/prismx-watchdog/prismx_ops.py

# 服务是 ProtectSystem=strict，只有这两个目录可写，必须先建好。
# The unit is ProtectSystem=strict; only these dirs are writable, create them first.
install -d -m 700 -o root -g root /var/log/prismx-watchdog /var/lib/prismx-watchdog

if [ -f /etc/prismx-watchdog.env ]; then
  echo ">> /etc/prismx-watchdog.env 已存在，保留不动"
else
  echo ">> 生成 /etc/prismx-watchdog.env（通知默认关闭）"
  install -m 600 -o root -g root "$HERE/prismx-watchdog.env.example" /etc/prismx-watchdog.env
fi

# 老配置文件里没有运维接口的共享密钥：补一把（与 VPS 看门狗的 OpsSharedSecret 必须一致）。
if ! grep -q '^OPS_SHARED_SECRET=.\+' /etc/prismx-watchdog.env; then
  SECRET="$(python3 -c 'import secrets; print(secrets.token_hex(32))')"
  sed -i '/^OPS_SHARED_SECRET=/d' /etc/prismx-watchdog.env
  printf '\n# 运维接口：与 VPS 看门狗 watchdog.ini 的 OpsSharedSecret 必须一样\nOPS_SHARED_SECRET=%s\n' "$SECRET" >> /etc/prismx-watchdog.env
  echo ">> 已生成 SG/VPS 共用签名密钥（写进了 /etc/prismx-watchdog.env 的 OPS_SHARED_SECRET）"
fi

echo ">> 安装 nginx 转发片段到 /etc/nginx/snippets/prismx-ops.conf"
# 仓库是公开的，片段里香港边缘节点的 IP 写成 __HK_IP__，这里填回去：
# 取环境变量 HK_IP（sudo HK_IP=x.x.x.x sh -c ...），没给就沿用服务器上已装片段里的值。
# The repo is public, so the HK edge IP is __HK_IP__ in the snippet: filled from $HK_IP,
# else from the snippet already installed on this server.
HK_IP="${HK_IP:-$(sed -n 's/^[[:space:]]*set_real_ip_from[[:space:]]*\([0-9.]*\);.*/\1/p' \
  /etc/nginx/snippets/prismx-ops.conf 2>/dev/null | head -n1)}"
if ! printf '%s' "$HK_IP" | grep -Eq '^([0-9]{1,3}\.){3}[0-9]{1,3}$'; then
  echo "缺香港边缘节点 IP：把开头那行命令里的 sudo 换成 sudo HK_IP=x.x.x.x 再跑一次" >&2
  exit 1
fi
install -d -m 755 /etc/nginx/snippets
OPS_SNIPPET="$(mktemp)"
sed "s/__HK_IP__/$HK_IP/g" "$HERE/nginx-ops.conf" > "$OPS_SNIPPET"
install -m 644 -o root -g root "$OPS_SNIPPET" /etc/nginx/snippets/prismx-ops.conf
rm -f "$OPS_SNIPPET"
if ! grep -rqs 'snippets/prismx-ops.conf' /etc/nginx/sites-enabled /etc/nginx/conf.d; then
  echo "   !! nginx 还没引用它：在 api 域名的 server { } 里加一行"
  echo "        include snippets/prismx-ops.conf;"
  echo "      然后 sudo nginx -t && sudo systemctl reload nginx"
fi

echo ">> 安装 systemd 服务"
install -m 644 -o root -g root "$HERE/prismx-watchdog.service" /etc/systemd/system/prismx-watchdog.service
systemctl daemon-reload

echo ">> 试查一轮（只打印，不重启、不发通知）"
python3 /opt/prismx-watchdog/prismx_watchdog.py --config /etc/prismx-watchdog.env --once

echo ">> 启动并设为开机自启"
systemctl enable --now prismx-watchdog
systemctl restart prismx-watchdog
sleep 2
systemctl --no-pager status prismx-watchdog | head -5
echo
echo "完成。实时日志：journalctl -u prismx-watchdog -f"
echo "给人发运维口令：sudo python3 /opt/prismx-watchdog/prismx_watchdog.py --config /etc/prismx-watchdog.env --add-operator 名字"
