import { WebSocket, WebSocketServer } from 'ws'
import { parseDycastMessage } from './dycastMessages.js'

const HOST = '127.0.0.1'
const PORT = Number.parseInt(process.env.DYCAST_RELAY_PORT || '8765', 10)
const MESSAGE_CACHE_LIMIT = 5000

const dycastClients = new Set()
const gameClients = new Set()
const processedMessageIds = new Set()
const stats = {
  receivedBatches: 0,
  validAnswers: 0,
  duplicateMessages: 0,
  invalidPayloads: 0,
}

const server = new WebSocketServer({
  host: HOST,
  port: PORT,
  maxPayload: 2 * 1024 * 1024,
})

function sendJson(client, payload) {
  if (client.readyState === WebSocket.OPEN) {
    client.send(JSON.stringify(payload))
  }
}

function broadcastToGame(payload) {
  gameClients.forEach((client) => sendJson(client, payload))
}

function broadcastStatus() {
  broadcastToGame({
    type: 'relay-status',
    relayConnected: true,
    dycastConnected: dycastClients.size > 0,
    stats,
  })
}

function rememberMessage(messageId) {
  if (processedMessageIds.has(messageId)) return false
  processedMessageIds.add(messageId)
  if (processedMessageIds.size > MESSAGE_CACHE_LIMIT) {
    const oldestId = processedMessageIds.values().next().value
    processedMessageIds.delete(oldestId)
  }
  return true
}

server.on('connection', (client, request) => {
  const pathname = new URL(request.url || '/', `ws://${HOST}:${PORT}`).pathname

  if (pathname === '/game') {
    gameClients.add(client)
    sendJson(client, {
      type: 'relay-status',
      relayConnected: true,
      dycastConnected: dycastClients.size > 0,
      stats,
    })
    client.on('close', () => gameClients.delete(client))
    return
  }

  // Dycast Desktop 的不同版本可能保留、移除或改写地址末尾路径。
  // 本服务只监听 127.0.0.1，因此除网页专用的 /game 外，其余路径均作为 Dycast 输入。
  dycastClients.add(client)
  console.log(`[Dycast] 已连接（路径 ${pathname}），当前 ${dycastClients.size} 个转发连接`)
  broadcastStatus()

  client.on('message', (rawMessage, isBinary) => {
    if (isBinary) return
    const receivedAt = Date.now()
    stats.receivedBatches += 1

    try {
      const answers = parseDycastMessage(rawMessage, receivedAt)
      answers.forEach((answer) => {
        if (!rememberMessage(answer.messageId)) {
          stats.duplicateMessages += 1
          return
        }
        stats.validAnswers += 1
        broadcastToGame({ type: 'dycast-answer', ...answer })
      })
      broadcastToGame({ type: 'relay-stats', stats })
    } catch (error) {
      stats.invalidPayloads += 1
      console.warn(`[Dycast] 忽略无法解析的消息：${error.message}`)
      broadcastToGame({ type: 'relay-stats', stats })
    }
  })

  client.on('close', () => {
    dycastClients.delete(client)
    console.log('[Dycast] 转发连接已断开')
    broadcastStatus()
  })
})

server.on('listening', () => {
  console.log('')
  console.log(`Dycast 弹幕中转已启动：ws://${HOST}:${PORT}/dycast`)
  console.log('请把上面的地址填写到 Dycast 的“WS地址”，然后点击“转发”。')
  console.log('')
})

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    console.error(`端口 ${PORT} 已被占用，请先关闭旧的弹幕中转进程。`)
  } else {
    console.error(`弹幕中转启动失败：${error.message}`)
  }
  process.exitCode = 1
})

function shutdown() {
  dycastClients.forEach((client) => client.close(1001, '服务停止'))
  gameClients.forEach((client) => client.close(1001, '服务停止'))
  server.close(() => process.exit(0))
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
