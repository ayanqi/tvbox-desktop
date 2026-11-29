import Artplayer from 'artplayer'
import Hls from 'hls.js'
import { isHls } from '@/utils/media'
import { attachHlsAdSkip, findHlsAdRanges } from '@/utils/hls-ad-skip'

/** Artplayer 的构造由点播页和直播页共用。 */
function makeM3u8Loader(referer?: string, live = false) {
  return function playM3u8(video: HTMLVideoElement, url: string, art: Artplayer): void {
    const host = art as Artplayer & { hls?: Hls }
    if (host.hls) {
      host.hls.destroy()
      host.hls = undefined
    }
    if (Hls.isSupported()) {
      const hls = new Hls({
        maxBufferLength: 30,
        manifestLoadingTimeOut: 15000,
        abrEwmaDefaultEstimate: 4_000_000,
        manifestLoadingMaxRetry: 3,
        levelLoadingMaxRetry: 4,
        fragLoadingMaxRetry: 4,
        xhrSetup: referer
          ? (xhr): void => {
              try {
                xhr.setRequestHeader('Referer', referer)
              } catch {
                /* 某些环境不允许设置，忽略 */
              }
            }
          : undefined
      })
      host.hls = hls

      // 修改说明：仅对点播启用已确认的广告分片跳过，不修改原始清单。
      if (!live) {
        let stopAdSkip: (() => void) | undefined
        const clearAdSkip = (): void => {
          stopAdSkip?.()
          stopAdSkip = undefined
        }
        hls.on(Hls.Events.LEVEL_LOADED, (_event, { details }) => {
          clearAdSkip()
          if (details.live || !details.m3u8 || !details.url) return
          const ranges = findHlsAdRanges(details.m3u8, details.url)
          if (ranges.length > 0) stopAdSkip = attachHlsAdSkip(video, ranges)
        })
        // 切集会销毁旧 Hls，顺便移除旧视频时间监听。
        hls.on(Hls.Events.DESTROYING, clearAdSkip)
      }

      hls.on(Hls.Events.MANIFEST_PARSED, (_event, data) => {
        if (data.levels.length < 2) return
        let best = 0
        let bestScore = (data.levels[0].height ?? 0) * 1e6 + (data.levels[0].bitrate ?? 0)
        for (let i = 1; i < data.levels.length; i++) {
          const score = (data.levels[i].height ?? 0) * 1e6 + (data.levels[i].bitrate ?? 0)
          if (score > bestScore) {
            best = i
            bestScore = score
          }
        }
        // 只调整下一片，保留 ABR 自适应。
        if (best > 0) hls.nextLevel = best
      })

      let recovered = 0
      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (!data.fatal) return
        if (recovered < 2) {
          if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
            recovered++
            hls.startLoad()
            return
          }
          if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
            recovered++
            hls.recoverMediaError()
            return
          }
        }
        art.notice.show = `播放出错：${data.details}`
      })
      art.on('destroy', () => {
        // 同一个 Artplayer 切集后，不重复销毁已经销毁的旧实例。
        if (host.hls !== hls) return
        host.hls = undefined
        hls.destroy()
      })
      // 先注册监听，再加载清单，避免漏掉媒体子清单事件。
      hls.loadSource(url)
      hls.attachMedia(video)
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = url
    } else {
      art.notice.show = '当前环境不支持 HLS 播放'
    }
  }
}

export interface ArtOptions {
  url: string
  referer?: string
  accent?: string
  poster?: string
  /** 直播源通常没有时长或倍速的意义。 */
  live?: boolean
}

export function createArt(el: HTMLDivElement, opts: ArtOptions): Artplayer {
  const hls = isHls(opts.url)
  return new Artplayer({
    container: el,
    url: opts.url,
    // Artplayer 的选项校验不接受显式传入 undefined。
    ...(opts.poster ? { poster: opts.poster } : {}),
    ...(hls ? { type: 'm3u8' as const, customType: { m3u8: makeM3u8Loader(opts.referer, opts.live) } } : {}),
    autoplay: true,
    volume: 0.8,
    pip: true,
    fullscreen: true,
    fullscreenWeb: true,
    setting: true,
    hotkey: true,
    playbackRate: !opts.live,
    aspectRatio: true,
    miniProgressBar: true,
    airplay: true,
    theme: opts.accent ?? '#2563EB',
    lang: 'zh-CN',
    moreVideoAttr: opts.referer ? { crossOrigin: 'anonymous' } : {}
  })
}
