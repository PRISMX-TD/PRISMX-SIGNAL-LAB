import type { Plugin } from 'vite'
export const CSS_GROUPS_ID: string
export default function cssSplitPlugin(): Plugin
export function pageCssFiles(html: string): ((page: string) => string[]) | null
