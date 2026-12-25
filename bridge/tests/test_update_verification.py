"""自更新的来源校验：验签通过 / 哈希不符 / 签名不符 / 公钥未配置。

自更新是整条链路上唯一一处「把远端二进制装到用户机器上并执行」的地方，而运行它
的机器上正登录着用户真实的 MT5 账号。这组用例把四条判据钉死：

  1. 签名合法且哈希一致 → 放行；
  2. 下载到的字节与已签名的清单对不上 → 拒绝，且**删掉**那个文件；
  3. 清单被改过 / 用别的私钥签的 → 拒绝；
  4. 公钥还是占位符 → update_signing_ready() 为 False，且任何验签调用直接抛错，
     绝不能因为「没配公钥」而放行。

运行：cd bridge && python -m pytest tests
The self-update path is the only place that installs and runs a remote binary on a
machine signed into the user's real trading account; these four cases pin it down.
"""
import hashlib
import os
import types

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

import bridge_app


# ---------- 工具 / helpers ----------

def _b64(raw: bytes) -> str:
    import base64
    return base64.b64encode(raw).decode("ascii")


def _public_key_b64(private_key: Ed25519PrivateKey) -> str:
    from cryptography.hazmat.primitives import serialization
    raw = private_key.public_key().public_bytes(
        encoding=serialization.Encoding.Raw,
        format=serialization.PublicFormat.Raw,
    )
    return _b64(raw)


@pytest.fixture()
def signer(monkeypatch):
    """造一对发布密钥，并把公钥装进被测模块 / a release keypair pinned into the module."""
    key = Ed25519PrivateKey.generate()
    monkeypatch.setattr(bridge_app, "UPDATE_PUBLIC_KEY_B64", _public_key_b64(key))
    return key


def _installer_bytes(payload: bytes = b"x") -> bytes:
    """一个「看起来像安装包」的字节串：MZ 头 + 超过体积下限。
    Bytes that pass the cheap sanity check so the digest check is what's exercised."""
    return b"MZ" + payload * (bridge_app.UPDATE_MIN_BYTES + 1024)


def _write(tmp_path, name, data: bytes) -> str:
    p = tmp_path / name
    p.write_bytes(data)
    return str(p)


# ---------- 1) 验签通过 / valid signature accepted ----------

def test_signed_manifest_and_matching_digest_are_accepted(signer, tmp_path):
    blob = _installer_bytes()
    digest = hashlib.sha256(blob).hexdigest()
    sums = f"{digest}  {bridge_app.BRIDGE_ASSET_FILENAME}\n".encode()
    sig = _b64(signer.sign(sums))

    bridge_app.verify_sums_signature(sums, sig)                     # 不抛即通过 / no raise
    assert bridge_app.expected_sha256_from_sums(
        sums.decode(), bridge_app.BRIDGE_ASSET_FILENAME
    ) == digest

    dest = _write(tmp_path, "setup.exe", blob)
    bridge_app.verify_downloaded_installer(dest, digest)            # 不抛即通过 / no raise
    assert os.path.exists(dest)


def _newer_version() -> str:
    """比当前 APP_VERSION 新一个补丁号 / one patch above the running version."""
    parts = list(bridge_app._parse_version(bridge_app.APP_VERSION)) + [0, 0, 0]
    return f"{parts[0]}.{parts[1]}.{parts[2] + 1}"


def _stub_release(signer, monkeypatch, sums: bytes, tag: str) -> dict:
    """把清单签好、网络打桩，返回一个指向它们的 release dict。"""
    sig = _b64(signer.sign(sums)).encode()
    fetched = {"https://github.com/sums": sums, "https://github.com/sig": sig}
    monkeypatch.setattr(bridge_app, "_http_get_bytes", lambda url, **kw: fetched[url])
    return {"tag": tag, "sums_url": "https://github.com/sums", "sums_sig_url": "https://github.com/sig"}


def test_fetch_expected_sha256_walks_the_whole_path(signer, monkeypatch):
    """清单与签名都从 Release 资产取回，验签、核对已签名的版本号后吐出应有的哈希。
    End-to-end over the two release assets, with the network stubbed out."""
    digest = "a" * 64
    ver = _newer_version()
    sums = f"version={ver}\n{digest} *{bridge_app.BRIDGE_ASSET_FILENAME}\n".encode()   # "*" 前缀
    release = _stub_release(signer, monkeypatch, sums, f"v{ver}")
    assert bridge_app.fetch_expected_sha256(release) == digest


# ---------- 防降级：已签名的版本号 / anti-downgrade: signed version ----------

def test_manifest_without_signed_version_is_refused(signer, monkeypatch):
    """旧格式清单（没有 version= 行）签名再合法也要拒绝：否则旧包可以被当成新版重放。
    An old-format manifest is refused even with a valid signature (replay of old builds)."""
    sums = f"{'a' * 64}  {bridge_app.BRIDGE_ASSET_FILENAME}\n".encode()
    release = _stub_release(signer, monkeypatch, sums, f"v{_newer_version()}")
    with pytest.raises(bridge_app.UpdateVerificationError):
        bridge_app.fetch_expected_sha256(release)


def test_signed_version_not_matching_tag_is_refused(signer, monkeypatch):
    """tag 来自未签名的 API：tag 说是新版、签名清单说是旧版 → 拒绝。
    The unsigned tag claims a newer version than the signed one: refuse."""
    old = bridge_app.APP_VERSION
    sums = f"version={old}\n{'a' * 64}  {bridge_app.BRIDGE_ASSET_FILENAME}\n".encode()
    release = _stub_release(signer, monkeypatch, sums, f"v{_newer_version()}")
    with pytest.raises(bridge_app.UpdateVerificationError):
        bridge_app.fetch_expected_sha256(release)


@pytest.mark.parametrize("delta", ["same", "older"])
def test_signed_version_not_newer_is_refused(signer, monkeypatch, delta):
    """签名合法、tag 也对得上，但版本不比当前新 → 拒绝（降级 / 原地重装）。
    Signed and consistent but not strictly newer: refuse (downgrade / reinstall)."""
    cur = bridge_app._parse_version(bridge_app.APP_VERSION)
    ver = bridge_app.APP_VERSION if delta == "same" else "0.0.1"
    assert bridge_app._parse_version(ver) <= cur
    sums = f"version={ver}\n{'a' * 64}  {bridge_app.BRIDGE_ASSET_FILENAME}\n".encode()
    release = _stub_release(signer, monkeypatch, sums, f"v{ver}")
    with pytest.raises(bridge_app.UpdateVerificationError):
        bridge_app.fetch_expected_sha256(release)


def test_malformed_or_conflicting_signed_version_is_refused():
    name = bridge_app.BRIDGE_ASSET_FILENAME
    for text in (
        f"version=1.x.9\n{'a' * 64}  {name}\n",
        f"version=\n{'a' * 64}  {name}\n",
        f"version=9.9.9\nversion=9.9.8\n{'a' * 64}  {name}\n",
    ):
        with pytest.raises(bridge_app.UpdateVerificationError):
            bridge_app.signed_version_from_sums(text)


def test_check_signed_version_accepts_valid():
    ver = _newer_version()
    text = f"version={ver}\n{'a' * 64}  {bridge_app.BRIDGE_ASSET_FILENAME}\n"
    assert bridge_app.check_signed_version(text, f"v{ver}", bridge_app.APP_VERSION) == ver
    assert bridge_app.check_signed_version(text, ver, bridge_app.APP_VERSION) == ver   # 无 v 前缀


def test_release_sign_manifest_round_trips_and_stays_backward_parseable(signer):
    """release_sign.build_manifest 出的字节：新桥接能读出版本与哈希；version= 行不会干扰
    旧版桥接的「哈希  文件名」解析（expected_sha256_from_sums 至今没改过，即旧逻辑）。
    The manifest release_sign.py writes parses in new bridges, and the version line is
    skipped by the (unchanged) digest parser that older bridges also use."""
    import release_sign
    ver = _newer_version()
    digest = "e" * 64
    sums = release_sign.build_manifest(ver, digest)
    assert release_sign.ASSET == bridge_app.BRIDGE_ASSET_FILENAME
    bridge_app.verify_sums_signature(sums, _b64(signer.sign(sums)))
    text = sums.decode()
    assert bridge_app.check_signed_version(text, f"v{ver}", bridge_app.APP_VERSION) == ver
    assert bridge_app.expected_sha256_from_sums(text, bridge_app.BRIDGE_ASSET_FILENAME) == digest


# ---------- 手动下载的回退地址 / manual-download fallback URL ----------

def test_safe_update_page_url_only_allows_pinned_https_hosts():
    ok = f"https://github.com/owner/repo/releases/download/v1/{bridge_app.BRIDGE_ASSET_FILENAME}"
    assert bridge_app.safe_update_page_url(ok) == ok
    for bad in (
        "https://evil.example.com/PRISMX-Bridge-Setup.exe",
        "http://github.com/owner/repo/releases",            # 非 https
        "https://github.com.evil.example/x",
        "file:///C:/Windows/System32/calc.exe",
        "",
        None,
    ):
        assert bridge_app.safe_update_page_url(bad) == bridge_app.RELEASES_PAGE


def test_open_update_page_never_opens_unpinned_hosts(monkeypatch):
    opened = []
    monkeypatch.setattr(bridge_app.webbrowser, "open", lambda url: opened.append(url))

    class _Fake:
        _update_url = "https://evil.example.com/PRISMX-Bridge-Setup.exe"

    bridge_app.BridgeGUI._open_update_page(_Fake())
    assert opened == [bridge_app.RELEASES_PAGE]


def _banner_after_update_error(monkeypatch, error):
    """跑一遍自更新、让取清单那步抛 error，再点一次提示条；返回 (假界面, 打开过的网址)。
    Run the self-update with the manifest step raising `error`, then click the banner."""
    direct = f"https://github.com/owner/repo/releases/download/v9/{bridge_app.BRIDGE_ASSET_FILENAME}"
    opened = []
    monkeypatch.setattr(bridge_app.webbrowser, "open", lambda url: opened.append(url))
    monkeypatch.setattr(bridge_app, "frozen_exe_path", lambda: r"C:\nowhere\PRISMX-Bridge-Setup.exe")

    def _boom(release, filename=bridge_app.BRIDGE_ASSET_FILENAME):
        raise error
    monkeypatch.setattr(bridge_app, "fetch_expected_sha256", _boom)

    class _Var:
        def set(self, v):
            self.v = v

    class _Root:
        def after(self, _ms, fn):
            fn()

    class _Fake:
        root = _Root()
        update_var = _Var()
        _update_url = direct
        _updating = True
        _update_failed = False
        _update_release = {"tag": "v9.9.9", "download_url": direct}
        _open_update_page = bridge_app.BridgeGUI._open_update_page
        _on_update_click = bridge_app.BridgeGUI._on_update_click

    fake = _Fake()
    bridge_app.BridgeGUI._self_update_worker(fake, fake._update_release)
    assert fake._update_failed is True and fake._updating is False
    fake._on_update_click()
    return fake, opened


def test_verification_failure_opens_nothing_and_points_to_support(monkeypatch):
    """校验没过：发布页上挂的就是同一个包，点提示条不能打开任何下载，只提示联系客服。
    The releases page serves the very file that failed, so the banner opens nothing."""
    fake, opened = _banner_after_update_error(monkeypatch, bridge_app.UpdateVerificationError("bad"))
    assert opened == []
    assert "客服" in fake.update_var.v and "contact support" in fake.update_var.v


def test_network_failure_opens_the_fixed_releases_page_not_the_direct_link(monkeypatch):
    """网络出错：手动下载只给固定的官方发布页，不用 Release 信息里没验过的直链。
    A network error offers only the fixed releases page, never the unverified link."""
    fake, opened = _banner_after_update_error(monkeypatch, OSError("connection reset"))
    assert opened == [bridge_app.RELEASES_PAGE]
    assert "客服" not in fake.update_var.v


def test_new_version_banner_never_uses_the_direct_link(monkeypatch):
    """不能一键更新时（源码态 / 没有资产），点提示条打开的也是固定发布页。
    When one-click update is unavailable the banner still opens the fixed page."""
    opened = []
    monkeypatch.setattr(bridge_app.webbrowser, "open", lambda url: opened.append(url))
    monkeypatch.setattr(bridge_app, "frozen_exe_path", lambda: None)
    fake = types.SimpleNamespace(
        _update_release=None, _update_failed=False, _updating=False, _update_url=None, _title_row=None,
        update_var=types.SimpleNamespace(set=lambda v: None),
        update_bar=types.SimpleNamespace(pack=lambda **k: None))
    fake._open_update_page = lambda: bridge_app.BridgeGUI._open_update_page(fake)
    direct = f"https://github.com/owner/repo/releases/download/v9/{bridge_app.BRIDGE_ASSET_FILENAME}"
    bridge_app.BridgeGUI._show_update(fake, {"tag": "v9.9.9", "download_url": direct})
    bridge_app.BridgeGUI._on_update_click(fake)
    assert opened == [bridge_app.RELEASES_PAGE]


def test_release_without_signature_assets_is_refused(signer):
    """Release 里没附清单/签名时必须报错，而不是「没有就不校验」。
    A release missing the manifest must fail, not skip verification."""
    with pytest.raises(bridge_app.UpdateVerificationError):
        bridge_app.fetch_expected_sha256({"download_url": "https://github.com/x"})


# ---------- 2) 哈希不符 / digest mismatch ----------

def test_digest_mismatch_is_refused_and_file_discarded(signer, tmp_path):
    dest = _write(tmp_path, "setup.exe", _installer_bytes(b"tampered"))
    with pytest.raises(bridge_app.UpdateVerificationError):
        bridge_app.verify_downloaded_installer(dest, hashlib.sha256(b"something else").hexdigest())
    # 校验不过的文件不能留在原地等着被 swap_in_update 换进去。
    # A rejected download must not be left lying next to the exe.
    assert not os.path.exists(dest)


def test_manifest_without_our_filename_is_refused(signer):
    sums = f"{'b' * 64}  SomeOtherThing.exe\n"
    with pytest.raises(bridge_app.UpdateVerificationError):
        bridge_app.expected_sha256_from_sums(sums, bridge_app.BRIDGE_ASSET_FILENAME)


# ---------- 3) 签名不符 / bad signature ----------

def test_signature_from_another_key_is_refused(signer):
    sums = f"{'c' * 64}  {bridge_app.BRIDGE_ASSET_FILENAME}\n".encode()
    attacker = Ed25519PrivateKey.generate()
    with pytest.raises(bridge_app.UpdateVerificationError):
        bridge_app.verify_sums_signature(sums, _b64(attacker.sign(sums)))


def test_tampered_manifest_is_refused(signer):
    """签名是对原清单签的，清单被改一个字节就必须失败——这正是把哈希换成攻击者
    那份 exe 的哈希的场景。Swapping the digest invalidates the signature."""
    sums = f"{'c' * 64}  {bridge_app.BRIDGE_ASSET_FILENAME}\n".encode()
    sig = _b64(signer.sign(sums))
    tampered = sums.replace(b"c" * 64, b"d" * 64)
    with pytest.raises(bridge_app.UpdateVerificationError):
        bridge_app.verify_sums_signature(tampered, sig)


def test_garbage_signature_is_refused(signer):
    sums = b"whatever"
    with pytest.raises(bridge_app.UpdateVerificationError):
        bridge_app.verify_sums_signature(sums, "not base64 at all !!")
    with pytest.raises(bridge_app.UpdateVerificationError):
        bridge_app.verify_sums_signature(sums, _b64(b"too short"))


# ---------- 4) 公钥未配置 / key not configured ----------

def test_placeholder_key_disables_self_update(monkeypatch):
    """占位符必须让自更新**自动关闭**，而不是放行。
    A placeholder key disables self-update; it must never mean "don't check"."""
    monkeypatch.setattr(
        bridge_app, "UPDATE_PUBLIC_KEY_B64", bridge_app._UPDATE_PUBLIC_KEY_PLACEHOLDER
    )
    assert bridge_app.update_signing_ready() is False
    with pytest.raises(bridge_app.UpdateVerificationError):
        bridge_app.verify_sums_signature(b"anything", _b64(b"\x00" * 64))


def test_shipped_key_is_configured_and_self_update_is_on():
    """仓库里的公钥必须是**真的**，自更新必须是开着的。

    这条断言 2026-09-20 反了过来。此前它断言「默认值就该是占位符」，那在公钥还没生成
    时是对的——它守的是「别在没意识到的情况下以为自更新能用」。公钥生成并填入之后，
    值得守的变成了反面：**别让它悄悄退回占位符**。

    退回去不会有任何报错：程序照常启动、照常交易，只有一键更新的入口整个消失，用户
    退回手动下载，而谁都不会收到通知。合并冲突解错一边、或者为了本地调试临时改回去
    忘了改回来，都会造成这个结果——所以让它在测试里响。

    Inverted on 2026-09-20. It used to assert the default was still the placeholder,
    which guarded "don't assume self-update works before a key exists". With the key in
    place the valuable invariant is the opposite: don't let it silently revert. A
    reversion raises nothing — the app runs and trades, only one-click update vanishes.
    """
    assert bridge_app.UPDATE_PUBLIC_KEY_B64 != bridge_app._UPDATE_PUBLIC_KEY_PLACEHOLDER, \
        "公钥退回占位符了：自更新会整个关闭，且不会有任何报错"
    assert bridge_app.update_signing_ready() is True
    # 顺带钉住格式：Ed25519 原始公钥是 32 字节，base64 后固定 44 个字符。
    assert len(bridge_app.UPDATE_PUBLIC_KEY_B64) == 44


def test_blank_or_malformed_key_disables_self_update(monkeypatch):
    for bad in ("", "   ", "!!!not-base64!!!", _b64(b"\x01" * 31)):   # 31 字节 ≠ Ed25519
        monkeypatch.setattr(bridge_app, "UPDATE_PUBLIC_KEY_B64", bad)
        assert bridge_app.update_signing_ready() is False


# ---------- 下载入口本身 / the download entry point ----------

def test_download_release_requires_an_expected_digest():
    """expected_sha256 是必填位置参数：漏传是 TypeError，不是「静默不校验」。
    Omitting the digest is a TypeError, never a silent skip."""
    with pytest.raises(TypeError):
        bridge_app.download_release("https://github.com/x", "dest", lambda d, t: None)


def test_download_release_rejects_non_github_hosts(signer):
    """域名钉死：被改写的 Release JSON 不能把下载指到任意主机上。
    Host pinning: a rewritten release JSON can't redirect the download anywhere."""
    with pytest.raises(bridge_app.UpdateVerificationError):
        bridge_app.download_release(
            "https://evil.example.com/PRISMX-Bridge-Setup.exe", "dest", lambda d, t: None, "a" * 64
        )


def test_download_release_verifies_what_it_actually_wrote(signer, tmp_path, monkeypatch):
    """跑通「下载 → 校验」这条真实路径：网络被打桩，喂进去的字节与清单不符 → 拒绝。
    Exercise the real download→verify path with the socket stubbed out."""
    class _FakeResponse:
        def __init__(self, data):
            self._data, self.headers = data, {"Content-Length": str(len(data))}
        def read(self, n=-1):
            chunk, self._data = self._data[:n], self._data[n:]
            return chunk
        def geturl(self):
            return "https://objects.githubusercontent.com/whatever"
        def __enter__(self):
            return self
        def __exit__(self, *a):
            return False

    served = _installer_bytes(b"evil")
    monkeypatch.setattr(bridge_app.request, "urlopen", lambda req, timeout=None: _FakeResponse(served))
    dest = str(tmp_path / "setup.exe")
    url = f"https://github.com/owner/repo/releases/download/v1/{bridge_app.BRIDGE_ASSET_FILENAME}"

    # 清单里写的是另一份字节的哈希 → 必须拒绝 / manifest lists different bytes
    with pytest.raises(bridge_app.UpdateVerificationError):
        bridge_app.download_release(url, dest, lambda d, t: None, hashlib.sha256(b"real build").hexdigest())
    assert not os.path.exists(dest)

    # 清单与实际字节一致 → 放行 / matching digest passes
    bridge_app.download_release(url, dest, lambda d, t: None, hashlib.sha256(served).hexdigest())
    assert os.path.exists(dest)


def test_a_cut_off_download_is_a_network_error_not_a_verification_failure(tmp_path, monkeypatch):
    """下到一半断线：按网络错误处理，不能提示「校验未通过、联系客服」。
    A truncated download is a network error, not a failed verification."""
    class _ShortResponse:
        headers = {"Content-Length": "1000"}
        _left = b"MZ" + b"x" * 98

        def read(self, n=-1):
            chunk, self._left = self._left, b""
            return chunk

        def geturl(self):
            return "https://objects.githubusercontent.com/whatever"

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    monkeypatch.setattr(bridge_app.request, "urlopen", lambda req, timeout=None: _ShortResponse())
    url = f"https://github.com/owner/repo/releases/download/v1/{bridge_app.BRIDGE_ASSET_FILENAME}"
    with pytest.raises(OSError) as exc:
        bridge_app.download_release(url, str(tmp_path / "setup.exe"), lambda d, t: None, "a" * 64)
    assert not isinstance(exc.value, bridge_app.UpdateVerificationError)
