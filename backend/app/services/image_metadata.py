"""去掉图片里夹带的信息：拍摄地点、设备、时间、注释（审计 2026-12-25）。

工单截图、分享图常是手机直接拍的，EXIF 里有 GPS，客服和拿到链接的人都能读出来。前端大多数情况会
重新编码、顺带去掉，但那是在用户的浏览器里，直接调接口就绕过了。这里只删附带信息、不重新压缩，画面
一个像素不变。JPEG 的旋转方向要留下，不然竖拍的照片会躺倒。解析不了的原样返回。
Strip location, device, time and comments from uploaded images. Phone photos carry GPS in EXIF, and the
browser-side re-encode can be bypassed by calling the API. Only metadata is removed; nothing is
recompressed. A JPEG's orientation is kept so portrait photos stay upright. Unparseable data is returned
unchanged.
"""
import struct

_EXIF = b"Exif\x00\x00"
# PNG：只留画面和颜色相关的，其余附带文字、时间、EXIF 都不要 / ancillary chunks to drop
_PNG_DROP = {b"eXIf", b"tEXt", b"iTXt", b"zTXt", b"tIME"}


def strip_metadata(data: bytes, ext: str) -> bytes:
    fn = {"jpg": _jpeg, "jpeg": _jpeg, "png": _png, "webp": _webp}.get(ext)
    if fn is None:
        return data
    try:
        return fn(data)
    except (struct.error, IndexError, ValueError):
        return data


def _orientation(tiff: bytes) -> int | None:
    end = {b"II": "<", b"MM": ">"}.get(tiff[:2])
    if end is None:
        return None
    start = struct.unpack_from(end + "I", tiff, 4)[0]
    for i in range(struct.unpack_from(end + "H", tiff, start)[0]):
        tag, kind = struct.unpack_from(end + "HH", tiff, start + 2 + i * 12)
        if tag == 0x0112 and kind == 3:
            v = struct.unpack_from(end + "H", tiff, start + 10 + i * 12)[0]
            return v if 2 <= v <= 8 else None
    return None


def _jpeg(data: bytes) -> bytes:
    head: list[bytes] = []
    orient = None
    i = 2
    while True:
        if data[i] != 0xFF:
            raise ValueError("marker expected")
        marker = data[i + 1]
        if marker == 0xFF:        # 填充字节 / fill byte
            i += 1
            continue
        if marker == 0xD9:        # 图到这里结束，后面跟的东西（附带的第二张图等）不要 / drop anything after EOI
            break
        n = struct.unpack_from(">H", data, i + 2)[0]
        end = i + 2 + n
        if n < 2 or end > len(data):
            raise ValueError("bad segment")
        if marker == 0xDA:        # 一段压缩数据：找到下一个真正的标记 / entropy-coded data up to the next marker
            j = end
            while True:
                j = data.index(b"\xff", j)
                if data[j + 1] == 0 or 0xD0 <= data[j + 1] <= 0xD7:
                    j += 2
                elif data[j + 1] == 0xFF:
                    j += 1
                else:
                    break
            end = j
            head.append(data[i:end])
        elif marker == 0xE1:      # EXIF / XMP
            if orient is None and data[i + 4:i + 10] == _EXIF:
                try:
                    orient = _orientation(data[i + 10:end])
                except struct.error:
                    orient = None
        elif marker not in (0xED, 0xFE):   # APP13（IPTC）与注释 / IPTC and comments
            head.append(data[i:end])
        i = end
    if orient is not None:
        body = _EXIF + b"MM\x00*\x00\x00\x00\x08" + struct.pack(">HHHIHHI", 1, 0x0112, 3, 1, orient, 0, 0)
        head.insert(1 if head and head[0][1] == 0xE0 else 0, b"\xff\xe1" + struct.pack(">H", len(body) + 2) + body)
    return data[:2] + b"".join(head) + b"\xff\xd9"


def _png(data: bytes) -> bytes:
    out = [data[:8]]
    i = 8
    while True:
        n = struct.unpack_from(">I", data, i)[0]
        kind, end = data[i + 4:i + 8], i + 12 + n
        if end > len(data):
            raise ValueError("bad chunk")
        if kind not in _PNG_DROP:
            out.append(data[i:end])
        if kind == b"IEND":
            return b"".join(out)
        i = end


def _webp(data: bytes) -> bytes:
    out = []
    i, stop = 12, min(len(data), 8 + struct.unpack_from("<I", data, 4)[0])
    while i + 8 <= stop:
        kind, n = data[i:i + 4], struct.unpack_from("<I", data, i + 4)[0]
        end = i + 8 + n + (n & 1)
        if i + 8 + n > len(data):
            raise ValueError("bad chunk")
        chunk = data[i:end]
        if kind == b"VP8X":       # 清掉「带 EXIF / 带 XMP」两个标志 / clear the EXIF and XMP flags
            chunk = chunk[:8] + bytes([chunk[8] & ~0x0C]) + chunk[9:]
        if kind not in (b"EXIF", b"XMP "):
            out.append(chunk)
        i = end
    body = b"WEBP" + b"".join(out)
    return b"RIFF" + struct.pack("<I", len(body)) + body
