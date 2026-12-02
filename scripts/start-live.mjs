import { spawn } from 'node:child_process'

const children = [
  spawn(process.execPath, ['server/dycast-relay.js'], { stdio: 'inherit' }),
  spawn('npm', ['run', 'dev'], { stdio: 'inherit' }),
]

let stopping = false

function stopAll(signal = 'SIGTERM') {
  if (stopping) return
  stopping = true
  children.forEach((child) => {
    if (!child.killed) child.kill(signal)
  })
}

children.forEach((child) => {
  child.on('exit', (code, signal) => {
    if (stopping) return
    console.error(`一个本地服务已停止（${signal || `退出码 ${code}`}），正在关闭其余服务。`)
    process.exitCode = code || 1
    stopAll()
  })
})

process.on('SIGINT', () => stopAll('SIGINT'))
process.on('SIGTERM', () => stopAll('SIGTERM'))
