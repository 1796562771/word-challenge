const CHAT_MESSAGE = 'WebcastChatMessage'
const ANSWER_PATTERN = /^[ABCD]$/i

export function extractDycastAnswers(payload, receivedAt = Date.now()) {
  if (!Array.isArray(payload)) return []

  return payload.flatMap((message) => {
    if (message?.method !== CHAT_MESSAGE) return []

    const letter = String(message.content || '').normalize('NFKC').trim().toUpperCase()
    if (!ANSWER_PATTERN.test(letter)) return []

    const name = String(message.user?.name || '').trim().slice(0, 24) || '匿名观众'
    const userId = String(
      message.user?.id ||
      message.user?.id_str ||
      message.user?.sec_uid ||
      `name:${name.toLocaleLowerCase('zh-CN')}`,
    )

    return [{
      messageId: String(message.id || `${userId}:${receivedAt}:${letter}`),
      userId,
      name,
      letter,
      receivedAt,
    }]
  })
}

export function parseDycastMessage(rawMessage, receivedAt = Date.now()) {
  const payload = JSON.parse(String(rawMessage))
  return extractDycastAnswers(payload, receivedAt)
}
