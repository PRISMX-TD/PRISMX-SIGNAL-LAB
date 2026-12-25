// 去掉照片里附带的拍摄位置、设备、时间等信息，画面一个像素不动（2026-12-25 安全审计 #102）。
// 工单图片平时会用画布重画、转成 WebP，这些信息顺带就没了；但重画后没变小、不用缩的 WebP、老浏览器都会传原图。
// 直接改文件里的段落，不重新压缩：画质不变，动图也不会只剩第一帧。
//   · JPEG：只留解码要用的段，主图后面附带的内容（缩略图、连拍数据）一起去掉；拍摄方向要留，不然图会横过来；
//   · PNG / WebP：去掉信息块。看不懂的文件原样返回，由后端判断。
// Removes a photo's location, device and time without touching a pixel (2026-12-25 audit #102). Ticket images are
// normally redrawn to WebP, which drops these; the original is sent when that isn't smaller, for a WebP needing no
// resize, and on old browsers. Editing the container keeps quality and animation. JPEG keeps only the segments needed
// to decode, minus anything after the main image, plus the orientation (or it would show sideways). Files we can't
// parse come back unchanged for the backend to judge.

const ascii = (b: Uint8Array, at: number, s: string) => [...s].every((c, i) => b[at + i] === c.charCodeAt(0))

function join(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

/** EXIF 段里的拍摄方向（1–8），没有就是 1 / the orientation in an EXIF segment, 1 when absent */
function orientationOf(seg: Uint8Array): number {
  // FFE1 长度(2) "Exif\0\0" 之后是 TIFF / the TIFF block follows FFE1, length and "Exif\0\0"
  if (seg.length < 24 || !ascii(seg, 4, 'Exif')) return 1
  const v = new DataView(seg.buffer, seg.byteOffset + 10, seg.length - 10)
  const le = v.getUint16(0) === 0x4949
  const ifd = v.getUint32(4, le)
  if (ifd + 2 > v.byteLength) return 1
  const count = v.getUint16(ifd, le)
  for (let i = 0; i < count; i++) {
    const at = ifd + 2 + i * 12
    if (at + 12 > v.byteLength) return 1
    if (v.getUint16(at, le) === 0x0112) {
      const o = v.getUint16(at + 8, le)
      return o >= 1 && o <= 8 ? o : 1
    }
  }
  return 1
}

// 只含方向的 EXIF 段 / an EXIF segment holding nothing but the orientation
const orientationOnly = (o: number) =>
  new Uint8Array([0xff, 0xe1, 0, 34, 0x45, 0x78, 0x69, 0x66, 0, 0, 0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 1, 0x12, 0, 3, 0, 0, 0, 1, 0, o, 0, 0, 0, 0, 0, 0])

function cleanJpeg(b: Uint8Array): Uint8Array | null {
  const parts = [b.subarray(0, 2)]
  let orientation = 1
  let at = 2
  while (at + 4 <= b.length) {
    if (b[at] !== 0xff) return null
    const marker = b[at + 1]
    if (marker === 0xff) {
      at++ // 填充字节 / fill byte
      continue
    }
    if (marker === 0xd9) break
    let end = at + 2 + ((b[at + 2] << 8) | b[at + 3])
    if (end > b.length) return null
    const seg = b.subarray(at, end)
    if (marker === 0xda) {
      // 图像数据：一直到下一个真正的标记 / image data runs to the next real marker
      while (end + 1 < b.length && !(b[end] === 0xff && b[end + 1] !== 0 && b[end + 1] !== 0xff && !(b[end + 1] >= 0xd0 && b[end + 1] <= 0xd7))) end++
      if (end + 1 >= b.length) end = b.length
      parts.push(b.subarray(at, end))
    } else if (marker === 0xe1) {
      if (orientation === 1) orientation = orientationOf(seg)
    } else if (
      marker < 0xe0 || marker === 0xe0 || marker === 0xee || (marker > 0xef && marker !== 0xfe) ||
      (marker === 0xe2 && ascii(seg, 4, 'ICC_PROFILE'))
    ) {
      parts.push(seg)
    }
    at = end
  }
  if (orientation !== 1) parts.splice(1, 0, orientationOnly(orientation))
  parts.push(new Uint8Array([0xff, 0xd9]))
  return join(parts)
}

function cleanPng(b: Uint8Array): Uint8Array | null {
  const v = new DataView(b.buffer, b.byteOffset, b.length)
  const parts = [b.subarray(0, 8)]
  let at = 8
  while (at + 12 <= b.length) {
    const end = at + 12 + v.getUint32(at)
    if (end > b.length) return null
    if (!['eXIf', 'tEXt', 'zTXt', 'iTXt', 'tIME'].some((t) => ascii(b, at + 4, t))) parts.push(b.subarray(at, end))
    if (ascii(b, at + 4, 'IEND')) return join(parts)
    at = end
  }
  return null
}

function cleanWebp(b: Uint8Array): Uint8Array | null {
  const v = new DataView(b.buffer, b.byteOffset, b.length)
  const parts = [b.slice(0, 12)]
  let at = 12
  while (at + 8 <= b.length) {
    const size = v.getUint32(at + 4, true)
    const end = Math.min(b.length, at + 8 + size + (size & 1))
    if (at + 8 + size > b.length) return null
    if (!ascii(b, at, 'EXIF') && !ascii(b, at, 'XMP ')) {
      const chunk = b.slice(at, end)
      if (ascii(chunk, 0, 'VP8X')) chunk[8] &= ~0x0c // 文件头里「带 EXIF / XMP」两个标记 / the "has EXIF / XMP" flags
      parts.push(chunk)
    }
    at = end
  }
  const out = join(parts)
  new DataView(out.buffer).setUint32(4, out.length - 8, true)
  return out
}

export function stripPhotoBytes(b: Uint8Array): Uint8Array | null {
  if (b[0] === 0xff && b[1] === 0xd8) return cleanJpeg(b)
  if (b[0] === 0x89 && ascii(b, 1, 'PNG')) return cleanPng(b)
  if (ascii(b, 0, 'RIFF') && ascii(b, 8, 'WEBP')) return cleanWebp(b)
  return null
}

export async function stripPhotoInfo(file: File): Promise<File> {
  try {
    // 不用 file.arrayBuffer()：Chrome 76 才有 / file.arrayBuffer() needs Chrome 76
    const out = stripPhotoBytes(new Uint8Array(await new Response(file).arrayBuffer()))
    return out ? new File([out as BlobPart], file.name, { type: file.type }) : file
  } catch {
    return file
  }
}
