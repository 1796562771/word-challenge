import { useCallback, useEffect, useRef, useState } from 'react'
import { extractAnswers, viewerIdentityKey } from '../utils/danmakuParser.js'

const SCAN_POLL_INTERVAL = 350
const STATIC_OCR_RETRY_INTERVAL = 1800
const CHANGE_SAMPLE_WIDTH = 80
const CHANGE_SAMPLE_HEIGHT = 48
const CHANGE_PIXEL_DELTA = 22
const CHANGE_PIXEL_RATIO = 0.004
const PREVIEW_MAX_HEIGHT = 520
const OCR_TARGET_WIDTH = 1280
const OCR_TARGET_HEIGHT = 900
const OCR_MAX_UPSCALE = 2.4

const STATUS_TEXT = {
  idle: '未连接',
  selecting: '等待选择窗口',
  framing: '请框选弹幕区域',
  loading: '正在加载本地 OCR',
  scanning: '正在识别弹幕',
  paused: '识别已暂停',
  error: '需要处理',
}

function formatProgress(message) {
  const labels = {
    'loading tesseract core': '加载识别核心',
    'initializing tesseract': '初始化识别器',
    'loading language traineddata': '加载中英文模型',
    'initializing api': '准备识别 API',
    'recognizing text': '识别弹幕文字',
  }
  const label = labels[message.status] || '准备本地识别'
  const percent = Number.isFinite(message.progress)
    ? ` ${Math.round(message.progress * 100)}%`
    : ''
  return `${label}${percent}`
}

function DanmakuCapture({ onAnswer, onActiveChange, acceptingAnswers, blockedByDycast = false }) {
  const videoRef = useRef(null)
  const previewRef = useRef(null)
  const streamRef = useRef(null)
  const workerRef = useRef(null)
  const scanningRef = useRef(false)
  const scanTimerRef = useRef(null)
  const selectingRef = useRef(false)
  const selectionStartRef = useRef(null)
  const changeCanvasRef = useRef(null)
  const ocrCanvasRef = useRef(null)
  const lastFrameSampleRef = useRef(null)
  const lastRecognitionAtRef = useRef(0)
  const previousFrameRef = useRef(new Map())
  const hasBaselineRef = useRef(false)
  const onAnswerRef = useRef(onAnswer)
  const onActiveChangeRef = useRef(onActiveChange)
  const acceptingAnswersRef = useRef(acceptingAnswers)
  const [status, setStatus] = useState('idle')
  const [hasStream, setHasStream] = useState(false)
  const [error, setError] = useState('')
  const [progress, setProgress] = useState('')
  const [videoSize, setVideoSize] = useState({ width: 16, height: 9 })
  const [crop, setCrop] = useState({ x: 0.66, y: 0.08, width: 0.31, height: 0.84 })
  const [rawText, setRawText] = useState('')
  const [scanCount, setScanCount] = useState(0)
  const [skippedCount, setSkippedCount] = useState(0)
  const [acceptedCount, setAcceptedCount] = useState(0)
  const [detectedCount, setDetectedCount] = useState(0)
  const [ignoredCount, setIgnoredCount] = useState(0)
  const [parsedPreview, setParsedPreview] = useState([])
  const [lastDispatch, setLastDispatch] = useState(null)
  const [lastScanTime, setLastScanTime] = useState('')
  const [recognitionMs, setRecognitionMs] = useState(0)
  const [captureFps, setCaptureFps] = useState(0)

  useEffect(() => {
    onAnswerRef.current = onAnswer
    onActiveChangeRef.current = onActiveChange
    acceptingAnswersRef.current = acceptingAnswers
  }, [acceptingAnswers, onActiveChange, onAnswer])

  const stopScanning = useCallback((nextStatus = 'paused') => {
    scanningRef.current = false
    if (scanTimerRef.current) window.clearTimeout(scanTimerRef.current)
    scanTimerRef.current = null
    hasBaselineRef.current = false
    setStatus(nextStatus)
    onActiveChangeRef.current?.(false)
  }, [])

  const disconnect = useCallback(async () => {
    stopScanning('idle')
    streamRef.current?.getTracks().forEach((track) => track.stop())
    streamRef.current = null
    setHasStream(false)
    if (videoRef.current) videoRef.current.srcObject = null
    if (workerRef.current) {
      await workerRef.current.terminate()
      workerRef.current = null
    }
    previousFrameRef.current.clear()
    lastFrameSampleRef.current = null
    lastRecognitionAtRef.current = 0
    hasBaselineRef.current = false
    setRawText('')
    setParsedPreview([])
    setLastDispatch(null)
    setError('')
    setProgress('')
    setCaptureFps(0)
    setStatus('idle')
  }, [stopScanning])

  useEffect(() => () => {
    scanningRef.current = false
    if (scanTimerRef.current) window.clearTimeout(scanTimerRef.current)
    streamRef.current?.getTracks().forEach((track) => track.stop())
    workerRef.current?.terminate()
  }, [])

  useEffect(() => {
    const video = videoRef.current
    if (!hasStream || !video || !streamRef.current) return undefined
    video.srcObject = streamRef.current
    video.play().catch((playError) => {
      setError(`无法播放共享窗口预览：${playError.message}`)
      setStatus('error')
    })
    return undefined
  }, [hasStream])

  useEffect(() => {
    const video = videoRef.current
    if (!hasStream || !video?.requestVideoFrameCallback) return undefined
    let frameRequest = 0
    let frameCount = 0
    let windowStartedAt = performance.now()

    const countFrame = (now) => {
      frameCount += 1
      const elapsed = now - windowStartedAt
      if (elapsed >= 1000) {
        setCaptureFps(Math.round((frameCount * 1000) / elapsed))
        frameCount = 0
        windowStartedAt = now
      }
      frameRequest = video.requestVideoFrameCallback(countFrame)
    }

    frameRequest = video.requestVideoFrameCallback(countFrame)
    return () => video.cancelVideoFrameCallback?.(frameRequest)
  }, [hasStream])

  const selectWindow = async () => {
    if (!navigator.mediaDevices?.getDisplayMedia) {
      setError('当前浏览器不支持窗口共享，请使用最新版 Chrome。')
      setStatus('error')
      return
    }

    setError('')
    setStatus('selecting')
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: {
          frameRate: { ideal: 20, max: 30 },
          width: { ideal: 1920 },
          height: { ideal: 1080 },
        },
        audio: false,
      })
      streamRef.current?.getTracks().forEach((track) => track.stop())
      streamRef.current = stream
      const [track] = stream.getVideoTracks()
      track.contentHint = 'detail'
      track.addEventListener('ended', () => {
        stopScanning('error')
        setHasStream(false)
        setError('共享窗口已关闭，请重新选择直播伴侣。')
      })
      setHasStream(true)
      setStatus('framing')
    } catch (captureError) {
      if (captureError.name === 'NotAllowedError') {
        setError('未获得屏幕录制权限。请允许浏览器录制窗口，然后重新选择直播伴侣。')
      } else {
        setError(`无法共享窗口：${captureError.message}`)
      }
      setStatus('error')
    }
  }

  const pointFromEvent = (event) => {
    const bounds = previewRef.current.getBoundingClientRect()
    return {
      x: Math.min(1, Math.max(0, (event.clientX - bounds.left) / bounds.width)),
      y: Math.min(1, Math.max(0, (event.clientY - bounds.top) / bounds.height)),
    }
  }

  const beginCropSelection = (event) => {
    if (!streamRef.current) return
    selectingRef.current = true
    const point = pointFromEvent(event)
    selectionStartRef.current = point
    setCrop({ x: point.x, y: point.y, width: 0.01, height: 0.01 })
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  const updateCropSelection = (event) => {
    if (!selectingRef.current || !selectionStartRef.current) return
    const point = pointFromEvent(event)
    const start = selectionStartRef.current
    setCrop({
      x: Math.min(start.x, point.x),
      y: Math.min(start.y, point.y),
      width: Math.max(0.01, Math.abs(point.x - start.x)),
      height: Math.max(0.01, Math.abs(point.y - start.y)),
    })
  }

  const finishCropSelection = (event) => {
    if (!selectingRef.current) return
    selectingRef.current = false
    event.currentTarget.releasePointerCapture(event.pointerId)
  }

  const prepareWorker = async () => {
    if (workerRef.current) return workerRef.current
    setStatus('loading')
    setProgress('加载本地识别器 0%')
    const { createWorker, OEM, PSM } = await import('tesseract.js')
    // chi_sim 同时包含简体中文和拉丁字母，可识别中文昵称与 A/B/C/D。
    // 当前 Tesseract 核心组合加载多语言时存在兼容问题，因此使用单一模型更稳定。
    const worker = await createWorker('chi_sim', OEM.LSTM_ONLY, {
      workerPath: '/ocr/worker.min.js',
      corePath: '/ocr/core',
      langPath: '/ocr/lang',
      logger: (message) => setProgress(formatProgress(message)),
      errorHandler: (workerError) => setError(`OCR 错误：${workerError.message || workerError}`),
    })
    await worker.setParameters({
      tessedit_pageseg_mode: PSM.SINGLE_BLOCK,
      preserve_interword_spaces: '1',
      user_defined_dpi: '220',
    })
    workerRef.current = worker
    return worker
  }

  const hasFrameChanged = () => {
    const video = videoRef.current
    if (!video?.videoWidth) return true
    const canvas = changeCanvasRef.current || document.createElement('canvas')
    changeCanvasRef.current = canvas
    canvas.width = CHANGE_SAMPLE_WIDTH
    canvas.height = CHANGE_SAMPLE_HEIGHT
    const context = canvas.getContext('2d', { willReadFrequently: true })
    context.drawImage(
      video,
      Math.round(video.videoWidth * crop.x),
      Math.round(video.videoHeight * crop.y),
      Math.max(1, Math.round(video.videoWidth * crop.width)),
      Math.max(1, Math.round(video.videoHeight * crop.height)),
      0,
      0,
      CHANGE_SAMPLE_WIDTH,
      CHANGE_SAMPLE_HEIGHT,
    )

    const pixels = context.getImageData(0, 0, CHANGE_SAMPLE_WIDTH, CHANGE_SAMPLE_HEIGHT).data
    const sample = new Uint8Array(CHANGE_SAMPLE_WIDTH * CHANGE_SAMPLE_HEIGHT)
    for (let source = 0, target = 0; source < pixels.length; source += 4, target += 1) {
      sample[target] = Math.round(
        pixels[source] * 0.299 + pixels[source + 1] * 0.587 + pixels[source + 2] * 0.114,
      )
    }

    const previous = lastFrameSampleRef.current
    lastFrameSampleRef.current = sample
    if (!previous || previous.length !== sample.length) return true

    let changedPixels = 0
    const changedPixelsRequired = Math.max(8, Math.round(sample.length * CHANGE_PIXEL_RATIO))
    for (let index = 0; index < sample.length; index += 1) {
      if (Math.abs(sample[index] - previous[index]) > CHANGE_PIXEL_DELTA) {
        changedPixels += 1
        if (changedPixels >= changedPixelsRequired) return true
      }
    }
    return false
  }

  const captureCrop = () => {
    const video = videoRef.current
    if (!video?.videoWidth || crop.width < 0.02 || crop.height < 0.02) return null
    const sourceWidth = Math.max(1, Math.round(video.videoWidth * crop.width))
    const sourceHeight = Math.max(1, Math.round(video.videoHeight * crop.height))
    const scale = Math.max(
      0.45,
      Math.min(
        OCR_MAX_UPSCALE,
        OCR_TARGET_WIDTH / sourceWidth,
        OCR_TARGET_HEIGHT / sourceHeight,
      ),
    )
    const outputWidth = Math.max(1, Math.round(sourceWidth * scale))
    const outputHeight = Math.max(1, Math.round(sourceHeight * scale))
    const canvas = ocrCanvasRef.current || document.createElement('canvas')
    ocrCanvasRef.current = canvas
    canvas.width = outputWidth
    canvas.height = outputHeight
    const context = canvas.getContext('2d', { willReadFrequently: true })
    context.imageSmoothingEnabled = true
    context.imageSmoothingQuality = 'high'
    context.drawImage(
      video,
      Math.round(video.videoWidth * crop.x),
      Math.round(video.videoHeight * crop.y),
      sourceWidth,
      sourceHeight,
      0,
      0,
      outputWidth,
      outputHeight,
    )

    const image = context.getImageData(0, 0, outputWidth, outputHeight)
    let totalBrightness = 0
    for (let index = 0; index < image.data.length; index += 4) {
      totalBrightness +=
        image.data[index] * 0.299 +
        image.data[index + 1] * 0.587 +
        image.data[index + 2] * 0.114
    }
    const averageBrightness = totalBrightness / (image.data.length / 4)
    const invertDarkInterface = averageBrightness < 115
    for (let index = 0; index < image.data.length; index += 4) {
      const brightness =
        image.data[index] * 0.299 +
        image.data[index + 1] * 0.587 +
        image.data[index + 2] * 0.114
      const normalized = invertDarkInterface ? 255 - brightness : brightness
      const adjusted = Math.max(0, Math.min(255, (normalized - 128) * 1.35 + 128))
      image.data[index] = adjusted
      image.data[index + 1] = adjusted
      image.data[index + 2] = adjusted
    }
    context.putImageData(image, 0, 0)
    return canvas
  }

  const scanOnce = async (worker) => {
    const frameChanged = hasFrameChanged()
    const now = performance.now()
    const needsStaticRetry = now - lastRecognitionAtRef.current >= STATIC_OCR_RETRY_INTERVAL
    if (!frameChanged && !needsStaticRetry) {
      setSkippedCount((count) => count + 1)
      return
    }
    lastRecognitionAtRef.current = now
    const frameObservedAt = Date.now()
    const canvas = captureCrop()
    if (!canvas) throw new Error('弹幕区域过小，请重新框选。')
    const recognitionStartedAt = performance.now()
    const result = await worker.recognize(canvas)
    if (!scanningRef.current) return
    setRecognitionMs(Math.round(performance.now() - recognitionStartedAt))
    const text = result.data.text.trim()
    setRawText(text)
    setScanCount((count) => count + 1)
    setLastScanTime(new Date().toLocaleTimeString('zh-CN', { hour12: false }))

    const parsedAnswers = extractAnswers(text)
    setParsedPreview(parsedAnswers.slice(-6))
    const currentFrame = new Map()
    parsedAnswers.forEach(({ name, letter }) => {
      const fingerprint = `${viewerIdentityKey(name)}-${letter}`
      const item = currentFrame.get(fingerprint) || { name, letter, count: 0 }
      item.count += 1
      currentFrame.set(fingerprint, item)
    })

    // 第一次扫描只建立基线，避免把开播前已经停留在列表里的旧弹幕判成新答案。
    if (!hasBaselineRef.current) {
      previousFrameRef.current = currentFrame
      hasBaselineRef.current = true
      return
    }

    currentFrame.forEach((item, fingerprint) => {
      const previousCount = previousFrameRef.current.get(fingerprint)?.count || 0
      const newCount = Math.max(0, item.count - previousCount)
      for (let index = 0; index < newCount; index += 1) {
        const accepted = Boolean(
          onAnswerRef.current?.(item.name, item.letter, frameObservedAt),
        )
        setDetectedCount((count) => count + 1)
        setLastDispatch({
          name: item.name,
          letter: item.letter,
          accepted,
          reason: accepted
            ? '已进入实时作答'
            : acceptingAnswersRef.current
              ? '本题已答过或识别为重复弹幕'
              : '当前不在答题阶段',
        })
        if (accepted) {
          setAcceptedCount((count) => count + 1)
        } else {
          setIgnoredCount((count) => count + 1)
        }
      }
    })
    previousFrameRef.current = currentFrame
  }

  const runScanLoop = async (worker) => {
    if (!scanningRef.current) return
    try {
      await scanOnce(worker)
      if (scanningRef.current) {
        scanTimerRef.current = window.setTimeout(
          () => runScanLoop(worker),
          SCAN_POLL_INTERVAL,
        )
      }
    } catch (scanError) {
      if (!scanningRef.current) return
      scanningRef.current = false
      setError(`识别已暂停：${scanError.message}`)
      setStatus('error')
      onActiveChangeRef.current?.(false)
    }
  }

  const startScanning = async () => {
    if (status === 'loading' || scanningRef.current) return
    if (!streamRef.current) {
      setError('请先选择直播伴侣窗口。')
      return
    }
    if (crop.width < 0.02 || crop.height < 0.02) {
      setError('请在预览图上拖动框选弹幕区域。')
      return
    }
    setError('')
    try {
      const worker = await prepareWorker()
      if (!streamRef.current) {
        await worker.terminate()
        workerRef.current = null
        return
      }
      previousFrameRef.current.clear()
      lastFrameSampleRef.current = null
      lastRecognitionAtRef.current = 0
      hasBaselineRef.current = false
      scanningRef.current = true
      setStatus('scanning')
      setProgress('')
      onActiveChangeRef.current?.(true)
      runScanLoop(worker)
    } catch (workerError) {
      setError(`本地 OCR 加载失败：${workerError.message}`)
      setStatus('error')
      onActiveChangeRef.current?.(false)
    }
  }

  const isConnected = hasStream
  const isScanning = status === 'scanning'
  const isLoading = status === 'loading'

  return (
    <section className="control-card capture-reader-card">
      <div className="control-card-title">
        <b>本地弹幕识别</b>
        <span className={`reader-status ${status}`}><i />{STATUS_TEXT[status]}</span>
      </div>

      <div className={`reader-gate ${acceptingAnswers ? 'open' : 'closed'}`}>
        <i />
        {blockedByDycast
          ? 'Dycast 已连接：OCR 保留为备用，识别结果不会重复计分'
          : acceptingAnswers
          ? '当前正在答题：新识别的答案可以进入计分'
          : '当前未在答题：OCR 会识别，但答案不会进入排行榜'}
      </div>

      {!isConnected ? (
        <div className="reader-intro">
          <div className="privacy-badge">⌁ 画面仅在本机处理</div>
          <p>选择抖音直播伴侣窗口后，在预览图上框选右侧弹幕区域。</p>
          <button className="reader-primary" type="button" onClick={selectWindow}>
            选择直播伴侣窗口
          </button>
          {status === 'error' && (
            <button className="reader-retry" type="button" onClick={selectWindow}>重新选择</button>
          )}
        </div>
      ) : (
        <>
          <div
            className="capture-preview"
            ref={previewRef}
            style={{
              aspectRatio: `${videoSize.width} / ${videoSize.height}`,
              maxWidth: `${Math.round(PREVIEW_MAX_HEIGHT * (videoSize.width / videoSize.height))}px`,
            }}
            onPointerDown={beginCropSelection}
            onPointerMove={updateCropSelection}
            onPointerUp={finishCropSelection}
          >
            <video
              ref={videoRef}
              muted
              playsInline
              onLoadedMetadata={(event) => setVideoSize({
                width: event.currentTarget.videoWidth || 16,
                height: event.currentTarget.videoHeight || 9,
              })}
            />
            <div
              className="crop-region"
              style={{
                left: `${crop.x * 100}%`,
                top: `${crop.y * 100}%`,
                width: `${crop.width * 100}%`,
                height: `${crop.height * 100}%`,
              }}
            >
              <span>弹幕识别区</span>
            </div>
            <div className="capture-hint">拖动重新框选</div>
          </div>

          <p className="capture-quality-note">
            预览已等比例放大；框选越贴近弹幕文字，识别越清楚。原始清晰度仍由直播伴侣窗口大小决定。
          </p>

          <div className="reader-metrics">
            <span className="metric-guide">
              <b>{captureFps || '--'}</b> 捕获 FPS
              <small>参考 ≥ 12，越高越流畅</small>
            </span>
            <span className="metric-guide">
              <b>{recognitionMs ? `${recognitionMs}ms` : '--'}</b> OCR 耗时
              <small>参考 ≤ 1500ms，越低越好</small>
            </span>
            <span><b>{scanCount}</b> OCR 次数</span>
            <span><b>{detectedCount}</b> 解析到答案</span>
            <span><b>{acceptedCount}</b> 已进入计分</span>
            <span><b>{ignoredCount}</b> 被答题规则拒绝</span>
            <span><b>{skippedCount}</b> 跳过静止帧</span>
            <span><b>{lastScanTime || '--:--:--'}</b> 最近 OCR</span>
          </div>

          {lastDispatch && (
            <div className={`reader-dispatch ${lastDispatch.accepted ? 'accepted' : 'ignored'}`}>
              <b>{lastDispatch.name} · {lastDispatch.letter}</b>
              <span>{lastDispatch.reason}</span>
            </div>
          )}

          {progress && <div className="reader-progress"><i />{progress}</div>}

          <div className="reader-actions">
            {isScanning ? (
              <button type="button" onClick={() => stopScanning('paused')}>暂停识别</button>
            ) : (
              <button className="reader-primary" type="button" disabled={isLoading} onClick={startScanning}>
                {isLoading ? '正在加载识别器…' : '启动本地识别'}
              </button>
            )}
            <button type="button" onClick={disconnect}>断开窗口</button>
          </div>

          <details className="ocr-debug">
            <summary>查看最近 OCR 文字</summary>
            <pre>{rawText || '尚未识别到文字'}</pre>
            <div className="parsed-preview">
              <b>本帧解析结果</b>
              <span>{parsedPreview.length
                ? parsedPreview.map((item) => `${item.name}:${item.letter}`).join(' ｜ ')
                : '没有解析出“昵称 + 单独字母”'}</span>
            </div>
          </details>
        </>
      )}

      {error && <div className="reader-error">{error}</div>}
      <p className="reader-footnote">建议选择“整个屏幕”，保持直播伴侣弹幕区可见。页面只在框选区域变化时运行 OCR，以降低延迟和 CPU 占用。</p>
    </section>
  )
}

export default DanmakuCapture
