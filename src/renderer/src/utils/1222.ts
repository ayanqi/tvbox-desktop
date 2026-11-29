export interface AdRange { start: number; end: number }

const AD_DIRECTORY = '/20261009/RCP0FQBQ/9622kb/hls/'
const AD_FILES = [
  'lNyGCaVC.ts', 'ESYCf5Kt.ts', 'lQodzuYw.ts', 'M9ZWQ9P2.ts',
  'VQ6cwdQB.ts', 'O0Lu3pM0.ts', '3TeBRtPM.ts', 'keBHx9iS.ts', 'nsb6vApv.ts'
]
const expected = AD_FILES.map(file => AD_DIRECTORY + file)

// 只匹配这条资源站已确认的完整广告分片序列；不凭断点或时长猜测。
export function findHlsAdRanges(text: string, playlistUrl: string): AdRange[] {
  if (!/^\uFEFF?#EXTM3U\s*(?:\r?\n|$)/.test(text)) return []
  if (!/^#EXT-X-ENDLIST\s*$/m.test(text) || /^#EXT-X-STREAM-INF:/m.test(text)) return []
  let base: URL
  try { base = new URL(playlistUrl) } catch { return [] }
  if (base.hostname !== '2611.v155p.com') return []
  const segments: Array<AdRange & { path: string }> = []
  let elapsed = 0
  let duration: number | undefined
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line.startsWith('#EXTINF:')) {
      if (duration !== undefined) return []
      duration = Number(line.slice(8).split(',')[0])
      if (!Number.isFinite(duration) || duration <= 0) return []
    } else if (line && !line.startsWith('#')) {
      if (duration === undefined) return []
      try {
        const uri = new URL(line, base)
        segments.push({ path: uri.origin === base.origin ? uri.pathname : '', start: elapsed, end: elapsed + duration })
      } catch { return [] }
      elapsed += duration
      duration = undefined
    }
  }
  if (duration !== undefined) return []
  const ranges: AdRange[] = []
  for (let i = 0; i + expected.length < segments.length; i++) {
    if (!expected.every((file, offset) => segments[i + offset].path === file)) continue
    const tail = i + expected.length - 1
    const start = segments[i].start
    const end = segments[tail].end
    if (Math.abs(end - start - 25.76) > 0.1) continue
    ranges.push({ start, end })
    i = tail
  }
  return ranges
}

// 不改清单，只在播放进入广告区间时跳转。切片或销毁播放器时清理监听。
export function attachHlsAdSkip(video: HTMLVideoElement, ranges: readonly AdRange[]): () => void {
  const skip = (): void => {
    if (video.seeking) return
    const t = video.currentTime
    const range = ranges.find(r => t >= r.start && t < r.end)
    if (!range) return
    for (let i = 0; i < video.seekable.length; i++) {
      if (video.seekable.start(i) <= range.end && range.end < video.seekable.end(i)) {
        video.currentTime = range.end
        return
      }
    }
  }
  const events = ['loadedmetadata', 'canplay', 'timeupdate', 'seeked'] as const
  for (const event of events) video.addEventListener(event, skip)
  skip()
  return () => { for (const event of events) video.removeEventListener(event, skip) }
}
