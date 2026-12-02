export const MAX_ANSWER_SCORE = 100
export const MIN_ANSWER_SCORE = 10

export function calculateAnswerScore(remainingMs, correct, answerDurationMs = 10_000) {
  if (!correct) return 0

  const safeDuration = Math.max(1, answerDurationMs)
  const safeRemaining = Math.min(safeDuration, Math.max(0, remainingMs))
  const scoreRange = MAX_ANSWER_SCORE - MIN_ANSWER_SCORE

  return Math.round(MIN_ANSWER_SCORE + scoreRange * (safeRemaining / safeDuration))
}
