export const CODE_TTL = 5 * 60_000
export const MAX_GUESTS = 5
export const CHUNK = 8 * 1024 * 1024
export const FRAME_OVERHEAD = 12 + 16 // IV + authentication tag
export const RTC_CHUNK = 16_384
export const MAX_INLINE = 512 * 1024
export const exportsByMime = {
  'application/vnd.google-apps.document': ['application/pdf', '.pdf'],
  'application/vnd.google-apps.spreadsheet': [
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.xlsx',
  ],
  'application/vnd.google-apps.presentation': [
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    '.pptx',
  ],
} as const
