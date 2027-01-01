import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { classifyDrift, driftGroups, isCurrentDefaultBranch, renderDriftReport, syncAlert } from '../scripts/upstream-issue-sync.mjs'

const repo = { owner: 'owner', repo: 'repo' }
const bot = { login: 'github-actions[bot]' }
const channels = driftGroups.flatMap(group => group.channels)
const job = (channel: string, conclusion = 'success', boot = 'success', attempt = 1) => ({
  id: attempt * 100 + channels.indexOf(channel),
  name: 'drift (' + channel + ')', status: 'completed', conclusion, run_attempt: attempt,
  html_url: 'https://example.test/job/' + channel,
  steps: [{ name: 'Boot smoke — the row must survive a real host (' + channel + ')', conclusion: boot }],
})
const legacy = (jobs: any[]) => classifyDrift(jobs)[2]!
test('every upstream matrix channel belongs to exactly one tracker', () => {
  const source = readFileSync(new URL('../.github/workflows/upstream.yml', import.meta.url), 'utf8')
  const matrix = [...source.matchAll(/^\s+- channel: ([^\s]+)$/gm)].map(m => m[1]).sort()
  assert.deepEqual([...channels].sort(), matrix)
  assert.equal(new Set(channels).size, channels.length)
  assert.match(source, /needs: drift/)
  assert.match(source, /actions: read/)
})
test('pinned supported family failures are aggregated independently from next and alpha', () => {
  const result = classifyDrift(channels.map((c: string) => job(c, c.startsWith('pinned') ? 'failure' : 'success', c.startsWith('pinned') ? 'failure' : 'success')))
  assert.deepEqual(result.map(x => x.state), ['passed', 'passed', 'failed'])
  assert.equal(result[2]!.lanes.length, 3)
  const report = renderDriftReport(result[2]!, 'https://example.test/run/1')
  assert.match(report, /pinned-0\.4\.0-rc\.2/)
  assert.match(report, /pinned-0\.3\.0-rc\.5/)
  assert.match(report, /pinned-0\.2\.2-rc\.1/)
})
test('partial or skipped boot cannot close a legacy tracker; a single failure still alerts', () => {
  const good = channels.map((c: string) => job(c))
  assert.equal(legacy(good).state, 'passed')
  assert.equal(legacy(good.slice(0, -1)).state, 'unverified')
  assert.equal(legacy([...good.slice(0, -1), job(channels.at(-1)!, 'success', 'skipped')]).state, 'unverified')
  assert.equal(legacy([...good.slice(0, -1), job(channels.at(-1)!, 'cancelled', 'cancelled')]).state, 'unverified')
  assert.equal(legacy([job(channels.at(-1)!, 'failure', 'failure')]).state, 'failed')
  assert.equal(legacy([...good, job(channels.at(-1)!, 'failure', 'failure', 2)]).state, 'failed')
})
function fake(existing: any[] = [], comments: any[] = []) {
  const calls: any[] = []
  const listIssues = () => {}
  const listComments = () => {}
  const record = (name: string) => async (args: any) => { calls.push([name, args]) }
  const github = {
    paginate: async (fn: any) => fn === listIssues ? existing : comments,
    rest: { issues: { listForRepo: listIssues, listComments,
      create: record('create'), createComment: record('comment'),
      updateComment: record('updateComment'), update: record('update') },
      git: { getRef: async () => ({ data: { object: { sha: 'latest' } } }) },
    },
  }
  return { github, calls }
}
const title = driftGroups[2]!.title
test('existing grouped tracker keeps human body and refreshes one rolling bot comment', async () => {
  const f = fake([{ number: 115, title, user: bot }], [
    { id: 1, body: '<!-- upstream-sentinel:rolling-report -->\nold', user: bot },
    { id: 2, body: '<!-- upstream-sentinel:rolling-report -->\nhuman', user: { login: 'owner' } },
  ])
  assert.equal(await syncAlert({ github: f.github, repo, title, state: 'failed', report: 'new' }), 'updated')
  assert.deepEqual(f.calls.map(c => c[0]), ['updateComment'])
  assert.equal(f.calls[0][1].comment_id, 1)
})
test('a group with no open tracker opens one; subsequent report is a single comment', async () => {
  const f = fake()
  await syncAlert({ github: f.github, repo, title, state: 'failed', report: 'new' })
  assert.deepEqual(f.calls.map(c => c[0]), ['create'])
  const g = fake([{ number: 115, title, user: bot }])
  await syncAlert({ github: g.github, repo, title, state: 'failed', report: 'latest' })
  assert.deepEqual(g.calls.map(c => c[0]), ['comment'])
  assert.match(g.calls[0][1].body, /rolling-report/)
})
test('no evidence causes zero writes; complete recovery closes only bot tracker', async () => {
  const f = fake([{ number: 115, title, user: bot }])
  await syncAlert({ github: f.github, repo, title, state: 'unverified', report: '' })
  assert.deepEqual(f.calls, [])
  await syncAlert({ github: f.github, repo, title, state: 'passed', report: 'all green' })
  assert.deepEqual(f.calls.map(c => c[0]), ['comment', 'update'])
  assert.equal(f.calls[1][1].state_reason, 'completed')
  const human = fake([{ number: 99, title, user: { login: 'owner' } }])
  await syncAlert({ github: human.github, repo, title, state: 'passed', report: 'all green' })
  assert.deepEqual(human.calls, [])
})
test('passing pinned 0.2.2/0.3.0/0.4.0 lanes never auto-closes legacy 4-family issue #115', async () => {
  const legacyTitle = '[upstream drift] pinned legacy host families'
  assert.notEqual(driftGroups[2]!.title, legacyTitle)
  const f = fake([{ number: 115, title: legacyTitle, user: bot }])
  const group = classifyDrift(channels.map((c: string) => job(c)))[2]!
  assert.equal(group.state, 'passed')
  assert.equal(await syncAlert({ github: f.github, repo, title: group.title, state: group.state, report: 'green' }), 'unchanged')
  assert.deepEqual(f.calls, [])
})

test('passing stateless desktop-watch never auto-closes legacy 4-file desktop baseline issue #79', async () => {
  const workflow = readFileSync(new URL('../.github/workflows/upstream.yml', import.meta.url), 'utf8')
  const match = /Sync desktop invariant alert[\s\S]*?const title = '([^']+)'/.exec(workflow)
  assert.ok(match !== null, 'desktop-watch alert title must exist in upstream.yml')
  const desktopTitle = match[1]!
  const legacyDesktopTitle = '[upstream watch] the desktop composition moved'
  assert.notEqual(desktopTitle, legacyDesktopTitle)
  const f = fake([{ number: 79, title: legacyDesktopTitle, user: bot }])
  assert.equal(await syncAlert({ github: f.github, repo, title: desktopTitle, state: 'passed', report: 'holds' }), 'unchanged')
  assert.deepEqual(f.calls, [])
})

test('old revision and feature branch must not mutate canonical trackers', async () => {
  const { github } = fake()
  const context = { payload: { repository: { default_branch: 'master' } }, repo, ref: 'refs/heads/master', sha: 'latest' }
  assert.equal(await isCurrentDefaultBranch(github, context), true)
  assert.equal(await isCurrentDefaultBranch(github, { ...context, sha: 'old' }), false)
  assert.equal(await isCurrentDefaultBranch(github, { ...context, ref: 'refs/heads/feature' }), false)
})
