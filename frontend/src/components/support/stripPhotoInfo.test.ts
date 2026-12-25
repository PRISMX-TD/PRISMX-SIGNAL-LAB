import { describe, expect, it } from 'vitest'
import { stripPhotoBytes, stripPhotoInfo } from './stripPhotoInfo'

const str = (s: string) => [...s].map((c) => c.charCodeAt(0))
const seg = (marker: number, body: number[]) => [0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 255, ...body]
const exif = (orientation: number, le = false) => {
  const n16 = (n: number) => (le ? [n & 255, n >> 8] : [n >> 8, n & 255])
  const n32 = (n: number) => (le ? [...n16(n), 0, 0] : [0, 0, ...n16(n)])
  return seg(0xe1, [...str('Exif\0\0'), ...(le ? str('II') : str('MM')), ...n16(42), ...n32(8), ...n16(1), ...n16(0x112), ...n16(3), ...n32(1), ...n16(orientation), 0, 0, ...n32(0), ...str('GPS-SECRET')])
}
const text = (b: Uint8Array) => String.fromCharCode(...b)

const JFIF = seg(0xe0, str('JFIF\0'))
const ICC = seg(0xe2, str('ICC_PROFILE\0x'))
const DQT = seg(0xdb, [1, 2, 3])
const SCAN = [...seg(0xda, [1, 2]), 9, 0xff, 0, 8, 0xff, 0xd3, 7]
const jpeg = (...parts: number[][]) => new Uint8Array([0xff, 0xd8, ...parts.flat(), 0xff, 0xd9])

describe('stripPhotoBytes', () => {
  it('JPEG：位置、XMP、备注和主图后面的附带内容都去掉，画面和色彩配置不动', () => {
    const src = new Uint8Array([
      ...jpeg(JFIF, exif(1), seg(0xe1, str('http://ns.adobe.com/xap/ SECRET')), seg(0xed, str('SECRET')), seg(0xe2, str('MPF\0SECRET')), seg(0xfe, str('SECRET')), ICC, DQT, SCAN, DQT, SCAN),
      ...jpeg(exif(1)),
    ])
    expect(stripPhotoBytes(src)).toEqual(jpeg(JFIF, ICC, DQT, SCAN, DQT, SCAN))
  })

  it('JPEG：拍摄方向留着，两种字节序都认', () => {
    for (const le of [false, true]) {
      const out = stripPhotoBytes(jpeg(exif(6, le), DQT, SCAN))!
      expect(text(out)).not.toContain('SECRET')
      // 再过一遍不变：说明写回去的方向读得出来 / stable on a second pass, so the orientation reads back
      expect(stripPhotoBytes(out)).toEqual(out)
      expect(out.length).toBe(jpeg(DQT, SCAN).length + 36)
    }
  })

  it('PNG：去掉文字和 EXIF 块，其余原样', () => {
    const chunk = (type: string, body: number[]) => [0, 0, 0, body.length, ...str(type), ...body, 1, 2, 3, 4]
    const head = [0x89, ...str('PNG'), 13, 10, 26, 10]
    const src = [...head, ...chunk('IHDR', [1]), ...chunk('eXIf', str('SECRET')), ...chunk('iTXt', str('SECRET')), ...chunk('IDAT', [5, 6]), ...chunk('IEND', [])]
    expect(stripPhotoBytes(new Uint8Array(src))).toEqual(new Uint8Array([...head, ...chunk('IHDR', [1]), ...chunk('IDAT', [5, 6]), ...chunk('IEND', [])]))
  })

  it('WebP：去掉 EXIF / XMP 块，文件头的标记和长度一起改，动图保留', () => {
    const chunk = (type: string, body: number[]) => [...str(type), body.length, 0, 0, 0, ...body, ...(body.length % 2 ? [0] : [])]
    const riff = (...c: number[][]) => { const body = c.flat(); return new Uint8Array([...str('RIFF'), body.length + 4, 0, 0, 0, ...str('WEBP'), ...body]) }
    const src = riff(chunk('VP8X', [0x0e, 0, 0, 0]), chunk('ANMF', [1, 2, 3]), chunk('EXIF', str('SECRET!')), chunk('XMP ', str('SECRET')))
    expect(stripPhotoBytes(src)).toEqual(riff(chunk('VP8X', [0x02, 0, 0, 0]), chunk('ANMF', [1, 2, 3])))
  })

  it('看不懂或残缺的文件原样返回', async () => {
    const gif = new File(['GIF89a'], 'a.gif', { type: 'image/gif' })
    expect(await stripPhotoInfo(gif)).toBe(gif)
    const cut = new File([jpeg(DQT).slice(0, 6)], 'a.jpg', { type: 'image/jpeg' })
    expect(await stripPhotoInfo(cut)).toBe(cut)
    const ok = await stripPhotoInfo(new File([jpeg(exif(1), DQT, SCAN)], 'a.jpg', { type: 'image/jpeg' }))
    expect([ok.name, ok.type, ok.size]).toEqual(['a.jpg', 'image/jpeg', jpeg(DQT, SCAN).length])
  })
})
