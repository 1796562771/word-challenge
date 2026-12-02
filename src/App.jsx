import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import DanmakuCapture from './components/DanmakuCapture.jsx'
import { WORD_BANK } from './data/wordBank.js'
import { useDycastRelay } from './hooks/useDycastRelay.js'
import {
  areLikelySameViewer,
  normalizeViewerName,
  viewerIdentityKey,
} from './utils/danmakuParser.js'
import { calculateAnswerScore } from './utils/scoring.js'
import './App.css'

const ANSWER_SECONDS = 10
const SYNC_SECONDS = 2
const REVEAL_SECONDS = 5
const ANSWER_DURATION_MS = ANSWER_SECONDS * 1000
const SYNC_GRACE_MS = SYNC_SECONDS * 1000
const SCORE_REVEAL_DELAY_MS = 1200
const LETTERS = ['A', 'B', 'C', 'D']
const BOT_NAMES = [
  '橘子汽水', '背单词的小林', '小熊同学', '晚风', '努力上岸', '月亮邮差',
  '可乐加冰', '小雨点', '阿哲', '星星不熬夜', '小鹿乱撞', '米粒',
  '英语课代表', '向日葵', '北岛', '蓝莓同学', '一颗糖', '山茶花',
]

function shuffle(items) {
  const result = [...items]
  for (let index = result.length - 1; index > 0; index -= 1) {
    const target = Math.floor(Math.random() * (index + 1))
    ;[result[index], result[target]] = [result[target], result[index]]
  }
  return result
}

function createQuestion(previousWord = '') {
  const candidates = WORD_BANK.filter((item) => item.word !== previousWord)
  const correct = candidates[Math.floor(Math.random() * candidates.length)]
  const distractorPool = shuffle(
    WORD_BANK.filter(
      (item) => item.id !== correct.id && item.meaning !== correct.meaning,
    ),
  )
  const distractors = []
  const usedMeanings = new Set([correct.meaning])
  for (const item of distractorPool) {
    if (usedMeanings.has(item.meaning)) continue
    distractors.push(item)
    usedMeanings.add(item.meaning)
    if (distractors.length === 3) break
  }
  const options = shuffle([correct, ...distractors]).map((item, index) => ({
    letter: LETTERS[index],
    meaning: item.meaning,
    isCorrect: item.id === correct.id,
  }))

  return {
    ...correct,
    options,
    correctLetter: options.find((option) => option.isCorrect).letter,
  }
}

function speakEnglish(word) {
  if (!('speechSynthesis' in window)) return
  window.speechSynthesis.cancel()
  const utterance = new SpeechSynthesisUtterance(word)
  const voices = window.speechSynthesis.getVoices()
  utterance.voice =
    voices.find((voice) => voice.lang === 'en-US') ||
    voices.find((voice) => voice.lang.startsWith('en')) ||
    null
  utterance.lang = 'en-US'
  utterance.rate = 0.78
  utterance.pitch = 1
  window.speechSynthesis.speak(utterance)
}

function phaseLabel(phase) {
  if (phase === 'answering') return '答题进行中'
  if (phase === 'syncing') return '同步最后弹幕'
  if (phase === 'reveal') return '答案揭晓'
  if (phase === 'paused') return '已暂停'
  return '等待开始'
}

function App() {
  const displayOnly = new URLSearchParams(window.location.search).has('display')
  const [question, setQuestion] = useState(() => createQuestion())
  const [questionNumber, setQuestionNumber] = useState(1)
  const [phase, setPhase] = useState('idle')
  const [secondsLeft, setSecondsLeft] = useState(ANSWER_SECONDS)
  const [answers, setAnswers] = useState({})
  const [players, setPlayers] = useState({})
  const [recentAnswers, setRecentAnswers] = useState([])
  const [voiceEnabled, setVoiceEnabled] = useState(true)
  const [simulationEnabled, setSimulationEnabled] = useState(true)
  const [ocrActive, setOcrActive] = useState(false)
  const [mockName, setMockName] = useState('测试观众')
  const [toast, setToast] = useState('')
  const pausedPhaseRef = useRef('answering')
  const answeredNamesRef = useRef(new Set())
  const viewerAliasesRef = useRef(new Map())
  const answersRef = useRef({})
  const questionDeadlineAtRef = useRef(0)
  const pauseStartedAtRef = useRef(0)
  const settledQuestionRef = useRef(0)
  const submitAnswerRef = useRef(null)
  const syncChannelRef = useRef(null)

  const correctCount = Object.values(answers).filter((answer) => answer.correct).length
  const answerCount = Object.keys(answers).length
  const progress =
    phase === 'reveal'
      ? secondsLeft / REVEAL_SECONDS
      : phase === 'syncing'
        ? secondsLeft / SYNC_SECONDS
      : secondsLeft / ANSWER_SECONDS

  const leaderboard = useMemo(
    () =>
      Object.values(players)
        .sort((a, b) => b.score - a.score || b.correct - a.correct)
        .slice(0, 10),
    [players],
  )

  const moveToNextQuestion = useCallback(() => {
    const nextQuestion = createQuestion(question.word)
    answeredNamesRef.current.clear()
    answersRef.current = {}
    questionDeadlineAtRef.current = Date.now() + ANSWER_DURATION_MS
    setQuestion(nextQuestion)
    setQuestionNumber((number) => number + 1)
    setAnswers({})
    setRecentAnswers([])
    setPhase('answering')
    setSecondsLeft(ANSWER_SECONDS)
    window.setTimeout(() => {
      if (voiceEnabled) speakEnglish(nextQuestion.word)
    }, 180)
  }, [question.word, voiceEnabled])

  const startSession = () => {
    const firstQuestion = createQuestion()
    answeredNamesRef.current.clear()
    viewerAliasesRef.current.clear()
    answersRef.current = {}
    questionDeadlineAtRef.current = Date.now() + ANSWER_DURATION_MS
    settledQuestionRef.current = 0
    setQuestion(firstQuestion)
    setQuestionNumber(1)
    setPlayers({})
    setAnswers({})
    setRecentAnswers([])
    setPhase('answering')
    setSecondsLeft(ANSWER_SECONDS)
    setToast('新一场答题已开始')
    window.setTimeout(() => {
      if (voiceEnabled) speakEnglish(firstQuestion.word)
    }, 180)
  }

  const togglePause = () => {
    if (phase === 'paused') {
      if (
        (pausedPhaseRef.current === 'answering' || pausedPhaseRef.current === 'syncing') &&
        pauseStartedAtRef.current
      ) {
        questionDeadlineAtRef.current += Date.now() - pauseStartedAtRef.current
      }
      pauseStartedAtRef.current = 0
      setPhase(pausedPhaseRef.current)
      setToast('答题已继续')
      return
    }
    if (phase === 'answering' || phase === 'syncing' || phase === 'reveal') {
      pausedPhaseRef.current = phase
      pauseStartedAtRef.current = Date.now()
      setPhase('paused')
      window.speechSynthesis?.cancel()
      setToast('计时已暂停')
    }
  }

  const submitAnswer = useCallback(
    (name, rawText, observedAt = Date.now(), externalViewerId = '') => {
      const safeName = normalizeViewerName(name).slice(0, 16) || '匿名观众'
      const letter = rawText.trim().toUpperCase()
      if (!/^[ABCD]$/.test(letter)) return false

      const rawViewerKey = viewerIdentityKey(safeName) || '匿名观众'
      const knownAlias = [...viewerAliasesRef.current.entries()].find(([aliasName]) =>
        areLikelySameViewer(aliasName, rawViewerKey),
      )
      const viewerKey = externalViewerId
        ? `dycast:${String(externalViewerId)}`
        : knownAlias?.[1] || rawViewerKey
      const recognizedBeforeDeadline = observedAt <= questionDeadlineAtRef.current
      const recognizedBeforeGraceEnds =
        observedAt <= questionDeadlineAtRef.current + SYNC_GRACE_MS
      const canAcceptSyncing = phase === 'syncing' && recognizedBeforeGraceEnds
      const canAcceptDelayedOcr =
        phase === 'reveal' &&
        recognizedBeforeGraceEnds &&
        settledQuestionRef.current !== questionNumber

      // 非 A/B/C/D 不会占用首次作答机会；只锁定观众第一次合规答案。
      if (
        (phase !== 'answering' || !recognizedBeforeDeadline) &&
        !canAcceptSyncing &&
        !canAcceptDelayedOcr
      ) {
        return false
      }
      if (answeredNamesRef.current.has(viewerKey)) return false
      viewerAliasesRef.current.set(rawViewerKey, viewerKey)
      answeredNamesRef.current.add(viewerKey)

      const correct = letter === question.correctLetter
      const remainingMs = questionDeadlineAtRef.current - observedAt
      const score = calculateAnswerScore(remainingMs, correct, ANSWER_DURATION_MS)
      const answer = {
        id: `${questionNumber}-${viewerKey}`,
        viewerKey,
        name: safeName,
        letter,
        correct,
        score,
        observedAt,
        settled: false,
      }

      setAnswers((current) => {
        const next = { ...current, [viewerKey]: answer }
        answersRef.current = next
        return next
      })
      setPlayers((current) => {
        if (current[viewerKey]) {
          if (current[viewerKey].name === safeName) return current
          return {
            ...current,
            [viewerKey]: { ...current[viewerKey], name: safeName },
          }
        }
        return {
          ...current,
          [viewerKey]: {
            id: viewerKey,
            viewerKey,
            name: safeName,
            score: 0,
            correct: 0,
            answered: 0,
            lastGain: 0,
            lastGainQuestion: 0,
          },
        }
      })
      setRecentAnswers((current) => [answer, ...current].slice(0, 5))
      return true
    },
    [phase, question.correctLetter, questionNumber],
  )

  useEffect(() => {
    submitAnswerRef.current = submitAnswer
  }, [submitAnswer])

  const handleDycastAnswer = useCallback(
    (name, letter, receivedAt, userId) =>
      submitAnswerRef.current?.(name, letter, receivedAt, userId) ?? false,
    [],
  )

  const handleDycastLiveChange = useCallback((live) => {
    if (live) setSimulationEnabled(false)
  }, [])

  const dycast = useDycastRelay({
    enabled: !displayOnly,
    onAnswer: handleDycastAnswer,
    onLiveChange: handleDycastLiveChange,
  })
  const dycastLive = dycast.relayConnected && dycast.dycastConnected

  useEffect(() => {
    if (displayOnly || phase !== 'reveal') return undefined
    if (settledQuestionRef.current === questionNumber) return undefined

    // 稍等片刻，让“截止前截到、但仍在 OCR 中”的弹幕也能进入本题结算。
    const settlementTimer = window.setTimeout(() => {
      if (settledQuestionRef.current === questionNumber) return
      settledQuestionRef.current = questionNumber
      const submittedAnswers = Object.values(answersRef.current).filter(
        (answer) => !answer.settled,
      )

      if (submittedAnswers.length === 0) return

      setPlayers((current) => {
        const next = { ...current }
        submittedAnswers.forEach((answer) => {
          const previous = next[answer.viewerKey] || {
            id: answer.viewerKey,
            viewerKey: answer.viewerKey,
            name: answer.name,
            score: 0,
            correct: 0,
            answered: 0,
          }
          next[answer.viewerKey] = {
            ...previous,
            name: answer.name,
            score: previous.score + answer.score,
            correct: previous.correct + (answer.correct ? 1 : 0),
            answered: previous.answered + 1,
            lastGain: answer.score,
            lastGainQuestion: questionNumber,
          }
        })
        return next
      })

      const settledAnswers = Object.fromEntries(
        Object.entries(answersRef.current).map(([viewerKey, answer]) => [
          viewerKey,
          { ...answer, settled: true },
        ]),
      )
      answersRef.current = settledAnswers
      setAnswers(settledAnswers)
      setRecentAnswers((current) =>
        current.map((answer) => ({ ...answer, settled: true })),
      )
    }, SCORE_REVEAL_DELAY_MS)

    return () => window.clearTimeout(settlementTimer)
  }, [displayOnly, phase, questionNumber])

  useEffect(() => {
    if (!('BroadcastChannel' in window)) return undefined
    const channel = new BroadcastChannel('vocab-live-state')
    syncChannelRef.current = channel
    if (displayOnly) {
      channel.onmessage = (event) => {
        if (event.data?.type !== 'STATE') return
        const state = event.data.state
        setQuestion(state.question)
        setQuestionNumber(state.questionNumber)
        setPhase(state.phase)
        setSecondsLeft(state.secondsLeft)
        setAnswers(state.answers)
        setPlayers(state.players)
        setRecentAnswers(state.recentAnswers)
      }
      channel.postMessage({ type: 'REQUEST_STATE' })
    }
    return () => {
      syncChannelRef.current = null
      channel.close()
    }
  }, [displayOnly])

  useEffect(() => {
    if (displayOnly || !syncChannelRef.current) return
    syncChannelRef.current.postMessage({
      type: 'STATE',
      state: {
        question,
        questionNumber,
        phase,
        secondsLeft,
        answers,
        players,
        recentAnswers,
      },
    })
  }, [answers, displayOnly, phase, players, question, questionNumber, recentAnswers, secondsLeft])

  useEffect(() => {
    if (displayOnly || !syncChannelRef.current) return undefined
    const channel = syncChannelRef.current
    const answerStateRequest = (event) => {
      if (event.data?.type !== 'REQUEST_STATE') return
      channel.postMessage({
        type: 'STATE',
        state: {
          question,
          questionNumber,
          phase,
          secondsLeft,
          answers,
          players,
          recentAnswers,
        },
      })
    }
    channel.addEventListener('message', answerStateRequest)
    return () => channel.removeEventListener('message', answerStateRequest)
  }, [answers, displayOnly, phase, players, question, questionNumber, recentAnswers, secondsLeft])

  useEffect(() => {
    if (displayOnly) return undefined
    if (phase !== 'answering' && phase !== 'syncing' && phase !== 'reveal') return undefined
    const timer = window.setInterval(() => {
      setSecondsLeft((value) => Math.max(0, value - 1))
    }, 1000)
    return () => window.clearInterval(timer)
  }, [displayOnly, phase])

  useEffect(() => {
    if (displayOnly) return undefined
    if (secondsLeft !== 0) return
    const transitionTimer = window.setTimeout(() => {
      if (phase === 'answering') {
        setPhase('syncing')
        setSecondsLeft(SYNC_SECONDS)
      } else if (phase === 'syncing') {
        setPhase('reveal')
        setSecondsLeft(REVEAL_SECONDS)
      } else if (phase === 'reveal') {
        moveToNextQuestion()
      }
    }, 0)
    return () => window.clearTimeout(transitionTimer)
  }, [displayOnly, moveToNextQuestion, phase, secondsLeft])

  useEffect(() => {
    if (displayOnly) return undefined
    if (phase !== 'answering' || !simulationEnabled) return undefined
    const names = shuffle(BOT_NAMES).slice(0, 8 + Math.floor(Math.random() * 7))
    const timers = names.map((name, index) => {
      const delay = 550 + index * 430 + Math.random() * 2600
      return window.setTimeout(() => {
        const answer =
          Math.random() < 0.64
            ? question.correctLetter
            : LETTERS[Math.floor(Math.random() * LETTERS.length)]
        submitAnswerRef.current?.(name, answer)
      }, Math.min(delay, 9400))
    })
    return () => timers.forEach((timer) => window.clearTimeout(timer))
  }, [displayOnly, phase, question.id, question.correctLetter, simulationEnabled])

  useEffect(() => {
    if (!toast) return undefined
    const timer = window.setTimeout(() => setToast(''), 2200)
    return () => window.clearTimeout(timer)
  }, [toast])

  const sendMockAnswer = (letter) => {
    const sent = submitAnswer(mockName, letter)
    setToast(sent ? `已模拟发送 ${letter}` : '当前不可作答或本题已答过')
  }

  const handleOcrActiveChange = useCallback((active) => {
    setOcrActive(active)
    if (active) setSimulationEnabled(false)
  }, [])

  const handleOcrAnswer = useCallback(
    (...args) => {
      if (dycastLive) return false
      return submitAnswerRef.current?.(...args) ?? false
    },
    [dycastLive],
  )

  return (
    <main className={displayOnly ? 'app display-mode' : 'app'}>
      {!displayOnly && (
        <header className="studio-header">
          <div className="brand-lockup">
            <span className="brand-mark">V</span>
            <div>
              <strong>VOCAB LIVE</strong>
              <span>英文弹幕答题台</span>
            </div>
          </div>
          <div className="connection-pill">
            <i /> {dycastLive
              ? 'Dycast 实时弹幕已连接'
              : ocrActive
                ? '本地弹幕识别中'
                : simulationEnabled
                  ? '模拟弹幕已连接'
                  : '等待弹幕连接'}
          </div>
        </header>
      )}

      <div className="workspace">
        <section className={`broadcast-frame phase-${phase}`} aria-label="直播答题画面">
          <div className="broadcast-bg" aria-hidden="true">
            <span className="orb orb-one" />
            <span className="orb orb-two" />
            <span className="grid-lines" />
          </div>

          <header className="broadcast-header">
            <div className="live-title">
              <span className="live-dot" />
              <div><b>词力全开</b><small>ENGLISH WORD CHALLENGE</small></div>
            </div>
            <div className="round-number">Q {String(questionNumber).padStart(2, '0')}</div>
          </header>

          <section className="question-zone">
            <div className={`phase-badge ${phase}`}>
              <span>{phaseLabel(phase)}</span>
              {(phase === 'answering' || phase === 'syncing') && <em>{answerCount} 人已答</em>}
              {phase === 'reveal' && <em>{correctCount} 人答对</em>}
            </div>

            <div
              className={`timer ${phase} ${phase === 'answering' && secondsLeft <= 3 ? 'urgent' : ''}`}
              style={{ '--progress': `${Math.max(0, progress) * 360}deg` }}
              aria-label={`剩余 ${secondsLeft} 秒`}
            >
              {phase === 'reveal' ? (
                <div className="reveal-timer-content">
                  <strong>✓</strong>
                  <span>答案揭晓</span>
                  <small>{secondsLeft} 秒后下一题</small>
                </div>
              ) : phase === 'syncing' ? (
                <div className="sync-timer-content">
                  <strong>···</strong>
                  <span>同步最后弹幕</span>
                  <small>{secondsLeft} 秒</small>
                </div>
              ) : (
                <div><strong>{secondsLeft}</strong><span>答题秒数</span></div>
              )}
            </div>

            <p className="prompt">
              {phase === 'reveal'
                ? '本题正确答案已经公布'
                : phase === 'syncing'
                  ? '正在等待直播伴侣送达最后弹幕'
                  : '选出正确的中文释义'}
            </p>
            <div className="word-row">
              <h1>{question.word}</h1>
            </div>
            <div className={`word-meta ${phase === 'reveal' ? 'closed' : ''}`}>
              {phase === 'reveal'
                ? <span>本题已停止收集答案 · 请等待下一题</span>
                : phase === 'syncing'
                  ? <span>正在同步已发送的答案 · 请勿重复发送</span>
                : (
                  <>
                    <span>系统有延迟，请在倒计时2秒前发送A/B/C/D</span>
                    <strong>答得越快，得分越高</strong>
                  </>
                )}
            </div>

            <div className="options-grid">
              {question.options.map((option) => {
                const revealed = phase === 'reveal'
                const className = revealed
                  ? option.isCorrect
                    ? 'option correct'
                    : 'option muted'
                  : 'option'
                return (
                  <div className={className} key={option.letter}>
                    <span>{option.letter}</span>
                    <strong>{option.meaning}</strong>
                    {revealed && option.isCorrect && <i>✓</i>}
                  </div>
                )
              })}
            </div>

            <div className={`answer-banner ${phase === 'reveal' ? 'visible' : ''}`}>
              <span>正确答案</span>
              <b>{question.correctLetter}</b>
              <strong>{question.meaning}</strong>
            </div>
          </section>

          <section className="live-data">
            <div className="answer-feed">
              <div className="section-label"><span>实时作答</span><em>LIVE</em></div>
              <div className="feed-list">
                {recentAnswers.length === 0 ? (
                  <div className="empty-feed">等待弹幕答案...</div>
                ) : recentAnswers.map((answer) => (
                  <div
                    className={`feed-item ${answer.settled ? (answer.correct ? 'correct' : 'wrong') : ''}`}
                    key={answer.id}
                  >
                    <span className="avatar">{answer.name.slice(0, 1)}</span>
                    <b>{answer.name}</b>
                    {answer.settled ? (
                      <span className="feed-result">
                        {answer.correct ? `✓ +${answer.score}` : '✕ +0'}
                      </span>
                    ) : (
                      <>
                        <em>选择</em>
                        <strong>{answer.letter}</strong>
                      </>
                    )}
                  </div>
                ))}
              </div>
            </div>

            <div className="leaderboard">
              <div className="section-label"><span>本场排行榜</span><em>TOP 10</em></div>
              <div className="rank-list">
                {leaderboard.length === 0 ? (
                  <div className="empty-rank">答对即可登榜</div>
                ) : leaderboard.map((player, index) => (
                  <div
                    className={`rank-item ${player.lastGainQuestion === questionNumber ? 'score-reveal' : ''}`}
                    key={player.id}
                  >
                    <span className={`rank rank-${index + 1}`}>{index + 1}</span>
                    <b>{player.name}</b>
                    <small>{player.correct} 题</small>
                    {player.lastGainQuestion === questionNumber && (
                      <em className={player.lastGain > 0 ? 'score-gain' : 'score-gain zero'}>
                        +{player.lastGain}
                      </em>
                    )}
                    <strong>{player.score}</strong>
                  </div>
                ))}
              </div>
            </div>
          </section>

          <footer className="broadcast-footer">
            {phase === 'reveal' ? (
              <><b>本题答题已截止</b><span>请等待下一题</span></>
            ) : phase === 'syncing' ? (
              <><b>正在同步最后弹幕</b><span>即将公布答案</span></>
            ) : (
              <><span>发送</span><b>A / B / C / D</b><span>约 2 秒后显示</span></>
            )}
          </footer>

          {phase === 'idle' && (
            <div className="idle-overlay">
              <span className="idle-icon">V</span>
              <h2>英文弹幕挑战</h2>
              <p>准备好了吗？答题即将开始</p>
            </div>
          )}
          {phase === 'paused' && (
            <div className="paused-overlay"><span>Ⅱ</span><b>答题暂停</b></div>
          )}
        </section>

        {!displayOnly && (
          <aside className="control-panel">
            <div className="panel-heading">
              <div><span>CONTROL ROOM</span><h2>直播控制台</h2></div>
              <span className="session-tag">本场 · {Object.keys(players).length} 人</span>
            </div>

            <section className="control-card primary-controls">
              <div className="control-card-title"><b>场次控制</b><span>{phaseLabel(phase)}</span></div>
              <button className="start-button" type="button" onClick={startSession}>
                <span>▶</span>{phase === 'idle' ? '开始本场答题' : '重新开始本场'}
              </button>
              <div className="button-row">
                <button type="button" onClick={togglePause} disabled={phase === 'idle'}>
                  {phase === 'paused' ? '▶ 继续' : 'Ⅱ 暂停'}
                </button>
                <button type="button" onClick={moveToNextQuestion} disabled={phase === 'idle'}>
                  下一题 →
                </button>
              </div>
            </section>

            <section className="control-card">
              <div className="control-card-title"><b>运行设置</b><span>仅保留本场数据</span></div>
              <label className="toggle-row">
                <span><b>自动英文朗读</b><small>优先使用美式英语语音</small></span>
                <input type="checkbox" checked={voiceEnabled} onChange={(event) => setVoiceEnabled(event.target.checked)} />
                <i />
              </label>
              <label className="toggle-row">
                <span><b>模拟观众弹幕</b><small>{ocrActive || dycastLive ? '真实弹幕连接期间自动关闭' : '用于开播前测试完整流程'}</small></span>
                <input type="checkbox" checked={simulationEnabled} disabled={ocrActive || dycastLive} onChange={(event) => setSimulationEnabled(event.target.checked)} />
                <i />
              </label>
            </section>

            <section className="control-card dycast-card">
              <div className="control-card-title">
                <b>Dycast 实时弹幕</b>
                <span className={dycastLive ? 'dycast-state live' : 'dycast-state'}>
                  {dycastLive
                    ? '已连接直播间'
                    : dycast.relayConnected
                      ? '等待 Dycast 转发'
                      : '中转服务未连接'}
                </span>
              </div>
              <div className="dycast-address">
                <span>在 Dycast 的“WS地址”填写</span>
                <code>ws://127.0.0.1:8765/dycast</code>
              </div>
              <div className="dycast-metrics">
                <span><b>{dycast.receivedCount}</b> 收到合规答案</span>
                <span><b>{dycast.acceptedCount}</b> 进入本题作答</span>
              </div>
              {dycast.lastAnswer && (
                <div className={`dycast-last ${dycast.lastAnswer.accepted ? 'accepted' : 'ignored'}`}>
                  <b>{dycast.lastAnswer.name} · {dycast.lastAnswer.letter}</b>
                  <span>{dycast.lastAnswer.accepted ? '已进入实时作答' : '非答题阶段或本题已答过'}</span>
                </div>
              )}
              <p className="dycast-help">
                使用 <code>npm run live</code> 启动项目。Dycast 连接成功后会自动停用模拟观众，并优先使用用户 ID 去重。
              </p>
            </section>

            <DanmakuCapture
              onAnswer={handleOcrAnswer}
              onActiveChange={handleOcrActiveChange}
              acceptingAnswers={!dycastLive && (phase === 'answering' || phase === 'syncing')}
              blockedByDycast={dycastLive}
            />

            <section className="control-card mock-card">
              <div className="control-card-title"><b>手动模拟弹幕</b><span>仅接受单独字母</span></div>
              <input
                className="name-input"
                value={mockName}
                onChange={(event) => setMockName(event.target.value)}
                placeholder="模拟观众昵称"
                maxLength={16}
              />
              <div className="answer-buttons">
                {LETTERS.map((letter) => (
                  <button type="button" key={letter} onClick={() => sendMockAnswer(letter)}>{letter}</button>
                ))}
              </div>
            </section>

            <section className="control-card capture-card">
              <div className="control-card-title"><b>直播伴侣画面</b><span>9:16 竖屏</span></div>
              <p>在直播伴侣中捕获下面的纯净展示页面：</p>
              <div className="url-box">
                <code>{window.location.origin}/?display=1</code>
                <a href="/?display=1" target="_blank" rel="noreferrer">打开纯净画面</a>
              </div>
              <p className="display-window-tip">隐藏浏览器顶部栏：使用 Chrome 应用窗口模式，或按 Control + Command + F 进入全屏。</p>
            </section>

            <div className="stage-note">
              <span>02</span>
              <p><b>本地双通道模式</b>优先使用 Dycast 结构化弹幕，连接失败时可改用 OCR。中转服务只监听本机地址，不向局域网开放。</p>
            </div>
          </aside>
        )}
      </div>

      {toast && <div className="toast" role="status">{toast}</div>}
    </main>
  )
}

export default App
