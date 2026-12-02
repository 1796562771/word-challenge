const ANSWER_PATTERN = /^[ABCD]$/i
const ANSWER_ONLY_PATTERN = /^[\s:：丨|·•\-—_()[\]【】<>《》]*([ABCD])[\s:：丨|·•\-—_()[\]【】<>《》。.!！]*$/i
const IGNORED_LABELS = new Set([
  'live', 'top', 'sec', '实时作答', '本场排行榜', '直播互动', '全部消息',
  '互动消息', '在线观众榜', '高级消息', '发送', '关注', '粉丝团', '管理员',
])

function normalizeLine(value) {
  return value
    .normalize('NFKC')
    .replace(/[;；]/g, ':')
    .replace(/[<>《》【】]/g, '')
    .replaceAll('[', '')
    .replaceAll(']', '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\s*(?:刚刚|\d+\s*(?:秒|分钟|分)前)\s*$/i, '')
    .replace(/\s+/g, ' ')
    .trim()
}

export function normalizeViewerName(value) {
  return normalizeLine(value)
    .replace(/^(?:Lv\.?\s*\d+|等级\s*\d+|用户等级\s*\d+)\s*/i, '')
    .replace(/(?:粉丝团|管理员|主播)\s*$/i, '')
    .replace(/[：:;,，.。丨|]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 24)
}

export function viewerIdentityKey(value) {
  return normalizeViewerName(value).toLocaleLowerCase('zh-CN')
}

export function areLikelySameViewer(firstValue, secondValue) {
  const first = viewerIdentityKey(firstValue).replace(/[^\p{L}\p{N}]/gu, '')
  const second = viewerIdentityKey(secondValue).replace(/[^\p{L}\p{N}]/gu, '')
  if (!first || !second) return false
  if (first === second) return true

  const shorter = first.length <= second.length ? first : second
  const longer = first.length > second.length ? first : second
  if (shorter.length >= 2 && longer.length - shorter.length === 1 && longer.includes(shorter)) {
    return true
  }

  if (first.length !== second.length || first.length < 3) return false
  const differentIndexes = []
  for (let index = 0; index < first.length; index += 1) {
    if (first[index] !== second[index]) differentIndexes.push(index)
    if (differentIndexes.length > 1) return false
  }

  // 直播伴侣的昵称徽章通常位于昵称首尾，OCR 偶尔会把它识别成不同汉字。
  return differentIndexes.length === 1 && (
    differentIndexes[0] === 0 || differentIndexes[0] === first.length - 1
  )
}

function answerFromLine(value) {
  const match = normalizeLine(value).match(ANSWER_ONLY_PATTERN)
  return match?.[1]?.toUpperCase() || ''
}

function isPossibleName(value) {
  const cleaned = normalizeViewerName(value)
  return (
    cleaned.length > 0 &&
    cleaned.length <= 24 &&
    !answerFromLine(cleaned) &&
    !/(?:选择|回答|答案|答|发送|选|[：:]|\s)[ABCD]$/i.test(cleaned) &&
    !/^\d+\s*(?:秒|分钟|分)前$/i.test(cleaned) &&
    !IGNORED_LABELS.has(cleaned.toLowerCase())
  )
}

export function extractAnswers(rawText) {
  const lines = rawText
    .replace(/\r/g, '')
    .split('\n')
    .map(normalizeLine)
    .filter(Boolean)

  const answers = []

  const addAnswer = (name, letter) => {
    const safeName = normalizeViewerName(name)
    const safeLetter = normalizeLine(letter).toUpperCase()
    if (!isPossibleName(safeName) || !ANSWER_PATTERN.test(safeLetter)) return
    answers.push({ name: safeName, letter: safeLetter })
  }

  lines.forEach((line, index) => {
    const inlineMatch = line.match(
      /^(.{1,48}?)(?:\s*(?:选择|回答|答案|答|发送|选)\s*|\s*[：:丨|·•\-—]\s*|\s+)[(（]?\s*([ABCD])\s*[)）。.!！]?$/i,
    )
    if (inlineMatch) {
      addAnswer(inlineMatch[1], inlineMatch[2])
      return
    }

    // OCR 有时会把昵称和单字母弹幕粘在一起，例如“小明A”。
    const attachedMatch = line.match(/^(.{2,24}?)([ABCD])$/i)
    if (attachedMatch && /[\p{Script=Han}\d_·.-]/u.test(attachedMatch[1])) {
      addAnswer(attachedMatch[1], attachedMatch[2])
      return
    }

    const standaloneAnswer = answerFromLine(line)
    if (!standaloneAnswer) return

    // 真实公屏常在昵称和答案之间插入“粉丝团/管理员”等一行标签。
    for (let offset = 1; offset <= 3; offset += 1) {
      const previousLine = lines[index - offset]
      if (!previousLine) break
      if (answerFromLine(previousLine)) break
      if (isPossibleName(previousLine)) {
        addAnswer(previousLine, standaloneAnswer)
        break
      }
    }
  })

  return answers
}
