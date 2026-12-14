import type { TemplateId } from './types'

export const COVERS: Record<string, string> = {
  teal: '#2f5d57',
  ocean: '#2c4668',
  plum: '#5b3a5e',
  sunset: '#8c4a38',
  forest: '#33553f',
  charcoal: '#33393a',
}

export const COVER_KEYS = Object.keys(COVERS)

export const TEMPLATES: { id: TemplateId; label: string; hint: string }[] = [
  { id: 'blank', label: 'Blank', hint: 'a bare sheet' },
  { id: 'lined', label: 'Lined', hint: 'writing lines' },
  { id: 'grid', label: 'Grid', hint: 'squares' },
  { id: 'dotted', label: 'Dotted', hint: 'dots' },
  { id: 'cornell', label: 'Cornell', hint: 'cue column, notes and a summary band' },
  { id: 'staves', label: 'Staves', hint: 'music manuscript' },
  { id: 'weekly', label: 'Weekly', hint: 'seven days across the sheet' },
  { id: 'isometric', label: 'Isometric', hint: '30° sketching grid' },
]
