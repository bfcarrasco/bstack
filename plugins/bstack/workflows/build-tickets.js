export const meta = {
  name: 'build-tickets',
  description: 'Build a spec or a list of tickets in parallel lanes: scout, build, judge and merge each ticket, return PR states and the questions for the owner',
  whenToUse: 'The owner asks to build a queue of ready tickets. Run it from a session in the target repo. args: {repo, spec | tickets, lanes, dryRun}',
  phases: [
    { title: 'Queue', detail: 'the tickets and their open blockers' },
    { title: 'Scout', detail: 'files each ticket touches, and its builder model' },
    { title: 'Lanes', detail: 'build, judge, fix rounds and merge, one lane at a time per file group' },
    { title: 'Main', detail: 'one check of the default branch after the last merge' },
  ],
}

const MAX_ROUNDS = 3
const CHEAP = { model: 'haiku', effort: 'low' }
const SCRIPTS = 'the bstack scripts directory your rules name'

const QUEUE_SCHEMA = {
  type: 'object',
  properties: {
    tickets: {
      type: 'array',
      items: {
        type: 'object',
        properties: { number: { type: 'integer' }, blockedBy: { type: 'array', items: { type: 'integer' } } },
        required: ['number', 'blockedBy'],
      },
    },
  },
  required: ['tickets'],
}
const SCOUT_SCHEMA = {
  type: 'object',
  properties: { files: { type: 'array', items: { type: 'string' } }, model: { type: 'string', enum: ['opus', 'sonnet', 'session'] } },
  required: ['files', 'model'],
}
const BUILD_SCHEMA = {
  type: 'object',
  properties: { state: { type: 'string', enum: ['pr', 'question', 'failed'] }, pr: { type: 'integer' }, question: { type: 'string' } },
  required: ['state', 'pr'],
}
const JUDGE_MODEL_SCHEMA = {
  type: 'object',
  properties: { model: { type: 'string', enum: ['opus', 'sonnet', 'session', 'none'] } },
  required: ['model'],
}
const MERGE_SCHEMA = {
  type: 'object',
  properties: { state: { type: 'string', enum: ['merged', 'refused'] }, reason: { type: 'string' } },
  required: ['state'],
}
const MAIN_SCHEMA = {
  type: 'object',
  properties: { state: { type: 'string', enum: ['green', 'red'] }, failing: { type: 'string' } },
  required: ['state'],
}

function laneGroups(tickets, filesOf, lanes) {
  const parent = new Map(tickets.map(t => [t.number, t.number]))
  const root = n => (parent.get(n) === n ? n : root(parent.get(n)))
  const join = (a, b) => parent.set(root(b), root(a))
  const owner = new Map()
  for (const t of tickets) {
    for (const file of filesOf.get(t.number) ?? []) {
      if (owner.has(file)) join(owner.get(file), t.number)
      else owner.set(file, t.number)
    }
    for (const b of t.blockedBy) if (parent.has(b)) join(b, t.number)
  }
  const groups = new Map()
  for (const t of tickets) groups.set(root(t.number), [...(groups.get(root(t.number)) ?? []), t])
  const packed = Array.from({ length: Math.max(1, Math.min(lanes, groups.size)) }, () => [])
  for (const group of [...groups.values()].sort((a, b) => b.length - a.length)) {
    const lane = packed.reduce((min, l) => (l.length < min.length ? l : min))
    lane.push(...blockerOrder(group))
  }
  return packed.filter(l => l.length).map(l => l.map(t => t.number))
}

function blockerOrder(group) {
  const inGroup = new Set(group.map(t => t.number))
  const done = new Set()
  const order = []
  while (order.length < group.length) {
    const next = group.find(t => !done.has(t.number) && t.blockedBy.every(b => !inGroup.has(b) || done.has(b)))
      ?? group.find(t => !done.has(t.number))
    done.add(next.number)
    order.push(next)
  }
  return order
}

function judgeResult(report) {
  const lines = [...String(report ?? '').matchAll(/bstack-judge:\s*(PASS\+NOTES|PASS|FAIL|UNPROVEN)\b/g)]
  return lines.length ? lines.at(-1)[1] : 'none'
}

const repo = args?.repo
if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? '')) throw new Error('args.repo must be owner/repo')
const lanesWanted = Number.isInteger(args?.lanes) && args.lanes > 0 ? args.lanes : 3
const listed = Array.isArray(args?.tickets) ? args.tickets.filter(Number.isInteger) : null
if (!listed?.length && !Number.isInteger(args?.spec)) throw new Error('args needs spec (an issue number) or tickets (issue numbers)')

phase('Queue')
const source = listed?.length
  ? `the tickets ${listed.map(n => `#${n}`).join(', ')}`
  : `the open sub-issues of spec #${args.spec} that \`node <${SCRIPTS}>/tracker.mjs next ${args.spec} -R ${repo}\` lists as ready or blocked`
const queue = await agent(
  `In ${repo}, take ${source}. For each, read \`gh issue view <n> -R ${repo} --json number,state,blockedBy\` and return its number and the numbers of its open blockers. Leave out closed issues. Change nothing.`,
  { ...CHEAP, label: 'queue', schema: QUEUE_SCHEMA },
)
const tickets = (queue?.tickets ?? []).filter(t => Number.isInteger(t.number))
const inQueue = new Set(tickets.map(t => t.number))
const outside = tickets.filter(t => t.blockedBy.some(b => !inQueue.has(b)))
const runnable = tickets.filter(t => !outside.includes(t))
if (outside.length) log(`left out, blocked outside the queue: ${outside.map(t => `#${t.number}`).join(', ')}`)

phase('Scout')
const scouted = await parallel(runnable.map(t => () => agent(
  `Ticket #${t.number} in ${repo}: read it (\`gh issue view ${t.number} -R ${repo}\`) and the code, and list the repo-relative files a build of it is likely to change. Then run \`node <${SCRIPTS}>/model.mjs worker ${t.number} -R ${repo}\` and return its output as model. Change nothing.`,
  { ...CHEAP, label: `scout #${t.number}`, phase: 'Scout', schema: SCOUT_SCHEMA },
)))
const filesOf = new Map(runnable.map((t, i) => [t.number, scouted[i]?.files ?? []]))
const workerModel = new Map(runnable.map((t, i) => [t.number, scouted[i]?.model ?? 'session']))
const lanes = laneGroups(runnable, filesOf, lanesWanted)
log(`lanes: ${lanes.map(l => l.map(n => `#${n}`).join(' > ')).join(' | ')}`)
if (args?.dryRun) return { lanes, leftOut: outside.map(t => t.number) }

const results = new Map(outside.map(t => [t.number, { ticket: t.number, pr: null, state: 'blocked', rounds: 0 }]))
const questions = []
const ask = (ticket, question) => questions.push({ ticket, question: String(question).slice(0, 300) })
const modelOpt = model => (model && model !== 'session' ? { model } : {})
const blockersOf = new Map(tickets.map(t => [t.number, t.blockedBy]))

let mergeQueue = Promise.resolve()
function merge(ticket, pr) {
  const run = mergeQueue.then(() => agent(
    `PR ${pr} in ${repo}: wait for its checks (\`gh pr checks ${pr} -R ${repo} --watch\`), then run \`gh pr merge ${pr} -R ${repo} --squash --delete-branch\` once and read back \`gh pr view ${pr} -R ${repo} --json state\`. Do not fix, retry or work around a refusal. Return merged, or refused with the refusal's first line as reason.`,
    { ...CHEAP, label: `merge #${ticket}`, phase: 'Lanes', schema: MERGE_SCHEMA },
  ))
  mergeQueue = run.catch(() => null)
  return run
}

async function judgeModel(ticket, pr, round) {
  const out = await agent(
    `Run \`node <${SCRIPTS}>/model.mjs judge ${pr} -R ${repo}\` and return its output as model. Change nothing.`,
    { ...CHEAP, label: `judge model #${ticket} r${round}`, phase: 'Lanes', schema: JUDGE_MODEL_SCHEMA },
  )
  return out?.model ?? 'opus'
}

async function judged(ticket, pr) {
  for (let round = 1; ; round++) {
    const model = await judgeModel(ticket, pr, round)
    if (model === 'none') return { state: 'judged', rounds: round - 1 }
    const verdict = judgeResult(await agent(`PR ${pr} in ${repo}`, {
      agentType: 'bstack:judge', isolation: 'worktree', ...modelOpt(model), label: `judge #${ticket} r${round}`, phase: 'Lanes',
    }))
    if (verdict === 'PASS' || verdict === 'PASS+NOTES') return { state: 'judged', rounds: round }
    if (verdict !== 'FAIL') {
      ask(ticket, `PR ${pr}: judge ${verdict === 'none' ? 'gave no result line' : 'UNPROVEN'}; see its status on the head`)
      return { state: verdict === 'none' ? 'no-verdict' : 'unproven', rounds: round }
    }
    if (round === MAX_ROUNDS) {
      ask(ticket, `PR ${pr}: ${MAX_ROUNDS} blocking judge rounds; merge with bstack-user-ok, or close`)
      return { state: 'fail-cap', rounds: round }
    }
    const fix = await agent(
      `PR ${pr} in ${repo} builds ticket #${ticket}. The judge's FAIL findings are on the PR. Fix all of them in one round and push once. Do not merge.`,
      { agentType: 'bstack:worker', isolation: 'worktree', ...modelOpt(workerModel.get(ticket)), label: `fix #${ticket} r${round}`, phase: 'Lanes', schema: BUILD_SCHEMA },
    )
    if (fix?.state !== 'pr') {
      if (fix?.state === 'question') ask(ticket, fix.question ?? `PR ${pr}: the fix stopped for a question`)
      return { state: fix?.state ?? 'failed', rounds: round }
    }
  }
}

async function runTicket(ticket) {
  const unmerged = (blockersOf.get(ticket) ?? []).filter(b => results.get(b)?.state !== 'merged')
  if (unmerged.length) return { ticket, pr: null, state: 'blocked', rounds: 0 }
  const built = await agent(
    `Build ticket #${ticket} in ${repo} with the ticket playbook. This queue run hands it to you: claim it and build it whatever its assignee. Open the PR with \`Closes #${ticket}\` and push once; do not merge, a judge follows. If it needs a decision on the stop list, stop and return the question.`,
    { agentType: 'bstack:worker', isolation: 'worktree', ...modelOpt(workerModel.get(ticket)), label: `build #${ticket}`, phase: 'Lanes', schema: BUILD_SCHEMA },
  )
  if (built?.state !== 'pr' || !built.pr) {
    if (built?.state === 'question') ask(ticket, built.question ?? 'the build stopped for a question')
    return { ticket, pr: null, state: built?.state ?? 'failed', rounds: 0 }
  }
  const pr = built.pr
  const judgement = await judged(ticket, pr)
  if (judgement.state !== 'judged') return { ticket, pr, ...judgement }
  const merged = await merge(ticket, pr)
  if (merged?.state !== 'merged') ask(ticket, `PR ${pr}: merge refused: ${merged?.reason ?? 'no result'}`)
  return { ticket, pr, state: merged?.state ?? 'refused', rounds: judgement.rounds }
}

phase('Lanes')
await pipeline(lanes, async lane => {
  for (const ticket of lane) results.set(ticket, await runTicket(ticket))
})

phase('Main')
let main = 'not run'
if ([...results.values()].some(r => r.state === 'merged')) {
  const checked = await agent(
    `In ${repo}, check out the default branch's head from origin detached and run \`node <${SCRIPTS}>/checks.mjs\` there. Return green, or red with the failing command. Change nothing.`,
    { ...CHEAP, isolation: 'worktree', label: 'check main', phase: 'Main', schema: MAIN_SCHEMA },
  )
  main = checked?.state ?? 'no result'
  if (main !== 'green') ask(null, `the default branch after the queue: ${checked?.failing ?? main}`)
}

return { lanes, tickets: [...results.values()].sort((a, b) => a.ticket - b.ticket), questions, main }
