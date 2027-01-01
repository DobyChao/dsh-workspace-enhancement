/** One live tracker per compatibility group. A skipped, absent, cancelled or
 * incomplete lane is never proof of recovery. */
const pinned = ['pinned-0.4.0-rc.2', 'pinned-0.3.0-rc.5', 'pinned-0.2.2-rc.1']
export const driftGroups = [
  { title: "[upstream drift] the 'next' seam family moved", channels: ['next'] },
  { title: "[upstream drift] the 'alpha' seam family moved", channels: ['alpha'] },
  // Distinct title from legacy 4-family tracker #115 (`[upstream drift] pinned legacy host families`)
  // so green 0.2.2/0.3.0/0.4.0 runs cannot silently auto-close #115 after retiring 0.1.7–0.2.1.
  { title: '[upstream drift] pinned supported host families (0.2.2 / 0.3.0 / 0.4.0)', channels: pinned },
]
const marker = '<!-- upstream-sentinel:rolling-report -->'
const isBotIssue = issue => issue?.user?.login === 'github-actions[bot]'
const isBotReport = comment => isBotIssue(comment) && comment.body?.startsWith(marker)

export function classifyDrift(jobs) {
  return driftGroups.map(group => {
    const lanes = group.channels.map(channel => {
      const candidates = jobs.filter(job => job.name === 'drift (' + channel + ')')
      const job = candidates.sort((a, b) => (b.run_attempt ?? 0) - (a.run_attempt ?? 0) || b.id - a.id)[0]
      const failedStep = job?.steps?.find(step => step.conclusion === 'failure')
      const boot = job?.steps?.find(step => step.name === 'Boot smoke — the row must survive a real host (' + channel + ')')
      const failed = job?.status === 'completed' && job.conclusion === 'failure'
      const passed = job?.status === 'completed' && job.conclusion === 'success' && boot?.conclusion === 'success'
      return { channel, job, state: failed ? 'failed' : passed ? 'passed' : 'unverified', failedStep: failedStep?.name }
    })
    return { ...group, lanes, state: lanes.some(lane => lane.state === 'failed') ? 'failed' : lanes.every(lane => lane.state === 'passed') ? 'passed' : 'unverified' }
  })
}

export function renderDriftReport(group, runUrl) {
  const rows = group.lanes.map(lane => {
    const link = lane.job?.html_url ? '[job log](' + lane.job.html_url + ')' : 'no completed job'
    return '| ' + lane.channel + ' | ' + lane.state + ' | ' + (lane.failedStep ?? '—') + ' | ' + link + ' |'
  })
  return [
    'Latest compatibility probe (one tracker for this group).', '',
    'Run: ' + runUrl, '',
    '| Channel | Result | First failed step | Evidence |', '|---|---|---|---|',
    ...rows, '',
    'A failed probe needs diagnosis; it does not by itself prove a plugin regression. Unverified lanes are not treated as passed.',
    'See docs/compatibility.md.',
  ].join('\n')
}

/** An old rerun must not close an alert raised for newer code; a manual
 * feature-branch run must not mutate the canonical trackers. */
export async function isCurrentDefaultBranch(github, context) {
  const branch = context.payload.repository?.default_branch
  if (!branch || context.ref !== 'refs/heads/' + branch) return false
  const { data } = await github.rest.git.getRef({ ...context.repo, ref: 'heads/' + branch })
  return data.object.sha === context.sha
}

export async function syncAlert({ github, repo, title, state, report }) {
  if (state === 'unverified') return 'unchanged'
  const open = await github.paginate(github.rest.issues.listForRepo, { ...repo, state: 'open', per_page: 100 })
  const issue = open.find(candidate => !candidate.pull_request && candidate.title === title && isBotIssue(candidate))
  if (state === 'passed') {
    if (!issue) return 'unchanged'
    await github.rest.issues.createComment({ ...repo, issue_number: issue.number, body: 'Recovered / baseline confirmed.\n\n' + report })
    await github.rest.issues.update({ ...repo, issue_number: issue.number, state: 'closed', state_reason: 'completed' })
    return 'closed'
  }
  if (!issue) {
    if (open.some(candidate => !candidate.pull_request && candidate.title === title)) return 'unchanged'
    await github.rest.issues.create({ ...repo, title, body: report })
    return 'created'
  }
  // Preserve historical body and human comments. Refresh one bot-generated
  // report rather than appending a comment for every failing run.
  const body = marker + '\n' + report
  const comments = await github.paginate(github.rest.issues.listComments, { ...repo, issue_number: issue.number, per_page: 100 })
  const old = comments.filter(isBotReport).at(-1)
  if (old?.body === body) return 'unchanged'
  if (old) await github.rest.issues.updateComment({ ...repo, comment_id: old.id, body })
  else await github.rest.issues.createComment({ ...repo, issue_number: issue.number, body })
  return 'updated'
}
