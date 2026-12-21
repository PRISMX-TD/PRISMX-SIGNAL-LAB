import { describe, expect, it } from 'vitest'
import type { PlatformStrategy } from '../api/types'
import { strategyLabel } from './guides'

const g = (id: string, nameZh: string, nameEn: string) => ({ id, nameZh, nameEn }) as PlatformStrategy
const guides = [g('1', '棱镜突破', 'PRISM BREAKOUT'), g('2', '响尾蛇', 'Rattlesnake'), g('3', 'AIFT 超级突破系统', 'AIFT Super Breakout'), g('4', '均线', '')]

describe('strategyLabel', () => {
  it('中文界面原样 / Chinese UI keeps the raw name', () => {
    expect(strategyLabel('响尾蛇', guides, true)).toBe('响尾蛇')
  })
  it('精确对上用英文名 / exact match shows the English name', () => {
    expect(strategyLabel('响尾蛇', guides, false)).toBe('Rattlesnake')
  })
  it('包含关系唯一时对上 / unique containment match', () => {
    expect(strategyLabel('棱镜突破策略', guides, false)).toBe('PRISM BREAKOUT')
  })
  it('拉丁字母的名字不动 / Latin names are kept', () => {
    expect(strategyLabel('AIFT', guides, false)).toBe('AIFT')
  })
  it('对不上、没英文名或没列表时用原名 / falls back to the raw name', () => {
    expect(strategyLabel('海龟', guides, false)).toBe('海龟')
    expect(strategyLabel('均线', guides, false)).toBe('均线')
    expect(strategyLabel('响尾蛇', null, false)).toBe('响尾蛇')
    expect(strategyLabel('', guides, false)).toBe('')
  })
})
