import { useEffect, useRef, useState } from 'react'

const GAME_RELAY_URL = 'ws://127.0.0.1:8765/game'
const RECONNECT_DELAY_MS = 1600

const INITIAL_STATE = {
  relayConnected: false,
  dycastConnected: false,
  receivedCount: 0,
  acceptedCount: 0,
  lastAnswer: null,
  stats: null,
}

export function useDycastRelay({ enabled, onAnswer, onLiveChange }) {
  const onAnswerRef = useRef(onAnswer)
  const onLiveChangeRef = useRef(onLiveChange)
  const [state, setState] = useState(INITIAL_STATE)

  useEffect(() => {
    onAnswerRef.current = onAnswer
    onLiveChangeRef.current = onLiveChange
  }, [onAnswer, onLiveChange])

  useEffect(() => {
    if (!enabled) return undefined

    let socket = null
    let reconnectTimer = null
    let stopped = false

    const connect = () => {
      if (stopped) return
      socket = new WebSocket(GAME_RELAY_URL)

      socket.addEventListener('open', () => {
        setState((current) => ({ ...current, relayConnected: true }))
      })

      socket.addEventListener('message', (event) => {
        let message
        try {
          message = JSON.parse(event.data)
        } catch {
          return
        }

        if (message.type === 'relay-status') {
          onLiveChangeRef.current?.(Boolean(message.dycastConnected))
          setState((current) => ({
            ...current,
            relayConnected: true,
            dycastConnected: Boolean(message.dycastConnected),
            stats: message.stats || current.stats,
          }))
          return
        }

        if (message.type === 'relay-stats') {
          setState((current) => ({ ...current, stats: message.stats || current.stats }))
          return
        }

        if (message.type !== 'dycast-answer') return
        const accepted = Boolean(onAnswerRef.current?.(
          message.name,
          message.letter,
          message.receivedAt,
          message.userId,
        ))
        setState((current) => ({
          ...current,
          receivedCount: current.receivedCount + 1,
          acceptedCount: current.acceptedCount + (accepted ? 1 : 0),
          lastAnswer: { ...message, accepted },
        }))
      })

      socket.addEventListener('close', () => {
        onLiveChangeRef.current?.(false)
        setState((current) => ({
          ...current,
          relayConnected: false,
          dycastConnected: false,
        }))
        if (!stopped) reconnectTimer = window.setTimeout(connect, RECONNECT_DELAY_MS)
      })

      socket.addEventListener('error', () => socket.close())
    }

    connect()

    return () => {
      stopped = true
      if (reconnectTimer) window.clearTimeout(reconnectTimer)
      socket?.close()
    }
  }, [enabled])

  return state
}
