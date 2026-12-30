import { expect, it } from 'vitest'
import { splitNamiworkWorkerReport } from './namiwork-acp-worker-report.mjs'

const card =
  '[README.md](https://ns.chat.360.cn/zhaomi-so/client-up/abc/README.md?file_name=README.md&nm_name=README.md&nm_size=7649&nm_type=md&nm_card=true&nm_video_source=true&nm_preview=true)'

it('keeps appended Nami Work file cards without losing or changing the worker outcome', () => {
  const html =
    '[报告.html](https://work.n.cn/pcdn/abc?nm_name=report.html&nm_type=html&nm_card=true)'
  const files = `${card}\n\n${card.replace('README.md', '说明 (2).md')}\n${html}`
  expect(splitNamiworkWorkerReport(`核验完成\nORCA_WORKER_OUTCOME: succeeded\n\n${files}`)).toEqual(
    {
      outcome: 'succeeded',
      body: `核验完成\n\n${files}`
    }
  )
  expect(splitNamiworkWorkerReport(`未完成\r\nORCA_WORKER_OUTCOME: failed\r\n${card}`)).toEqual({
    outcome: 'failed',
    body: `未完成\n\n${card}`
  })
  expect(splitNamiworkWorkerReport('ok\nORCA_WORKER_OUTCOME: succeeded\n')).toEqual({
    outcome: 'succeeded',
    body: 'ok'
  })
})

it('never treats a quoted outcome, ordinary link, or unfinished answer as a report', () => {
  for (const answer of [
    `ORCA_WORKER_OUTCOME: succeeded\n\n${card}`,
    `Example\n\`\`\`text\nORCA_WORKER_OUTCOME: succeeded\n\n${card}`,
    '未结束\nORCA_WORKER_OUTCOME: succeeded\n等待确认',
    `未结束\nORCA_WORKER_OUTCOME: succeeded\n${card}\n等待确认`,
    `未结束\nORCA_WORKER_OUTCOME: succeeded\n${card.replace('ns.chat.360.cn', 'example.org')}`,
    `未结束\nORCA_WORKER_OUTCOME: succeeded\n${card.replace('ns.chat.360.cn', 'work.n.cn')}`,
    `未结束\nORCA_WORKER_OUTCOME: succeeded\n${card.replace('ns.chat.360.cn', 'work.n.cn.evil.test/pcdn')}`,
    `未结束\nORCA_WORKER_OUTCOME: succeeded\n${card.replace('nm_card=true', 'nm_card=false')}`
  ]) {
    expect(splitNamiworkWorkerReport(answer)).toBeNull()
  }
})
