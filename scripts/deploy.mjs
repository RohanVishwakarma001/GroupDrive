// Deploys the API to Render and checks it. If the new version is unhealthy, it goes back
// to the version that was running before. Used by .github/workflows/deploy.yml.
const { RENDER_API_KEY, RENDER_SERVICE_ID, API_ORIGIN, COMMIT } = process.env
const RENDER_API = process.env.RENDER_API ?? 'https://api.render.com/v1'
const PAUSE_MS = Number(process.env.PAUSE_MS ?? 10_000)
const CHECKS = 6
const FAILED = ['build_failed', 'update_failed', 'pre_deploy_failed', 'canceled', 'deactivated']

for (const [name, value] of Object.entries({
  RENDER_API_KEY,
  RENDER_SERVICE_ID,
  API_ORIGIN,
  COMMIT,
}))
  if (!value) throw new Error(`${name} is required`)

const pause = () => new Promise((resolve) => setTimeout(resolve, PAUSE_MS))

/** Calls the Render API for this service. */
async function render(path, method = 'GET', body) {
  const response = await fetch(`${RENDER_API}/services/${RENDER_SERVICE_ID}${path}`, {
    method,
    headers: { authorization: `Bearer ${RENDER_API_KEY}`, 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  })
  if (!response.ok) throw new Error(`Render refused ${method} ${path} (${response.status})`)
  return response.json()
}

/** Waits until a deploy is live. Render keeps the old version running if the new one never starts. */
async function waitUntilLive(id) {
  for (let i = 0; i < 180; i++) {
    const { status } = await render(`/deploys/${id}`)
    if (status === 'live') return true
    if (FAILED.includes(status)) return false
    await pause()
  }
  return false
}

/** The expected version is running, and it can read from the database. */
async function isHealthy(version) {
  try {
    const get = (path) => fetch(API_ORIGIN + path, { signal: AbortSignal.timeout(10_000) })
    const health = await get('/api/health')
    const cars = await get('/api/v1/cars')
    return health.ok && cars.ok && (await health.json()).version === version
  } catch {
    return false
  }
}

/** Runs the deployment and returns true only if the new version is healthy. */
async function deploy() {
  const [previous] = await render('/deploys?status=live&limit=1')
  const started = await render('/deploys', 'POST', { commitId: COMMIT })
  console.log(`Deploying ${COMMIT}`)

  if (!(await waitUntilLive(started.id))) {
    console.error('The new version did not start. Render kept the previous version running.')
    return false
  }

  // The old server may still answer for a moment, so only the last three checks must pass in a row
  let passed = 0
  for (let i = 0; i < CHECKS; i++) {
    await pause()
    passed = (await isHealthy(COMMIT)) ? passed + 1 : 0
  }
  if (passed >= 3) {
    console.log('The new version is healthy.')
    return true
  }

  if (!previous) {
    console.error('The new version is unhealthy, and there is no earlier version to go back to.')
    return false
  }
  console.error(`The new version is unhealthy. Going back to ${previous.deploy.id}.`)
  const rollback = await render('/rollback', 'POST', { deployId: previous.deploy.id })
  const restored = await waitUntilLive(rollback.id)
  console.error(restored ? 'The previous version is running again.' : 'ROLLBACK FAILED: act now.')
  return false
}

process.exitCode = (await deploy()) ? 0 : 1
