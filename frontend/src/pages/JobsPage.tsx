import { useCallback, useEffect, useState } from 'react'
import { sampleApiClient } from '../api/sampleApp'
import { usePorthContext } from '../context/PorthContext'
import { PERMISSIONS } from '../constants'

interface Job {
  number: number
  status: string
  count: number
  size: number
  total: number
  pause_seconds: number
  created_by: string
  created_by_name: string
  created_at: string
  started_at: string
  finished_at: string
  error: string
  error_message: string
  error_position: number | null
}

const SET_SIZE = 40
const MAX_NUMBERS = 200
const MAX_PAUSE = 1000
const POLL_MS = 2000

const STATUS_BADGE: Record<string, string> = {
  queued: 'bg-gray-100 text-gray-800',
  running: 'bg-yellow-100 text-yellow-800',
  done: 'bg-green-100 text-green-800',
  failed: 'bg-red-100 text-red-800',
  stalled: 'bg-orange-100 text-orange-800',
}

const isActive = (job: Job) => job.status === 'queued' || job.status === 'running'

const randomSet = () =>
  Array.from({ length: SET_SIZE }, () => 1 + Math.floor(Math.random() * 1000)).join(', ')

/** The numbers in the box, or why they are not a set that can be run. */
function parseNumbers(text: string): { numbers: number[]; problem: string | null } {
  const parts = text.split(/[\s,]+/).filter(Boolean)
  const bad = parts.find(p => !/^\d+$/.test(p) || Number(p) > 1_000_000)
  if (bad !== undefined) return { numbers: [], problem: `"${bad}" is not a whole number from 0 to 1,000,000` }
  if (parts.length === 0) return { numbers: [], problem: 'Enter at least one number' }
  if (parts.length > MAX_NUMBERS) return { numbers: [], problem: `At most ${MAX_NUMBERS} numbers` }
  return { numbers: parts.map(Number), problem: null }
}

function duration(job: Job): string {
  if (!job.started_at) return '—'
  const end = job.finished_at ? new Date(job.finished_at).getTime() : Date.now()
  if (!job.finished_at && !isActive(job)) return '—'
  const seconds = Math.max(0, (end - new Date(job.started_at).getTime()) / 1000)
  return seconds < 60 ? `${seconds.toFixed(1)}s` : `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`
}

export default function JobsPage() {
  const { currentUser } = usePorthContext()
  const [jobs, setJobs] = useState<Job[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [text, setText] = useState(randomSet)
  const [fail, setFail] = useState(false)
  const [pause, setPause] = useState('0')
  const [starting, setStarting] = useState(false)

  const canRun = currentUser?.permissions?.includes(PERMISSIONS.JOBS_RUN) ?? false
  const { numbers, problem } = parseNumbers(text)
  const pauseSeconds = Number(pause)
  const pauseProblem =
    /^\d+$/.test(pause) && pauseSeconds <= MAX_PAUSE ? null : `Pause must be 0 to ${MAX_PAUSE} seconds`

  const load = useCallback(
    () =>
      sampleApiClient
        .get<Job[]>('/sample/jobs')
        .then(r => {
          setJobs(r.data)
          setError(null)
        })
        .catch(err => setError(err instanceof Error ? err.message : String(err))),
    []
  )

  useEffect(() => {
    if (!currentUser) return
    setLoading(true)
    load().finally(() => setLoading(false))
  }, [currentUser, load])

  // Only while something is moving, and each poll waits for the one before it.
  useEffect(() => {
    if (!jobs.some(isActive)) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout>
    const tick = () => {
      timer = setTimeout(() => {
        void load().then(() => {
          if (!stopped) tick()
        })
      }, POLL_MS)
    }
    tick()
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [jobs, load])

  const run = () => {
    const set = [...numbers]
    if (fail) set[Math.floor(Math.random() * set.length)] = 0
    setStarting(true)
    setError(null)
    sampleApiClient
      .post<Job>('/sample/jobs', { numbers: set, pause_seconds: pauseSeconds })
      .then(() => load())
      // Reloaded on failure too: a job that could not be started is in the list.
      .catch(async err => {
        await load()
        setError(err instanceof Error ? err.message : String(err))
      })
      .finally(() => setStarting(false))
  }

  return (
    <div>
      <h1 className="text-2xl font-bold text-gray-900 mb-1">Jobs</h1>
      <p className="text-sm text-gray-500 mb-6">
        Each job divides 1,000 by every number in its set, in the background, and adds up the results. A 0 fails it.
      </p>

      {error && (
        <div className="mb-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          {error}
        </div>
      )}

      {canRun && (
        <div className="mb-6 bg-white rounded-lg border border-gray-200 p-5">
          <label htmlFor="job-numbers" className="block text-sm font-medium text-gray-700 mb-1">
            Numbers
          </label>
          <textarea
            id="job-numbers"
            rows={4}
            value={text}
            onChange={e => setText(e.target.value)}
            className="w-full rounded-md border border-gray-300 px-3 py-2 text-sm font-mono"
          />
          <p className={`mt-1 text-xs ${problem || pauseProblem ? 'text-red-700' : 'text-gray-500'}`}>
            {problem ?? pauseProblem ?? `${numbers.length} numbers`}
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-4">
            <button
              type="button"
              onClick={() => setText(randomSet())}
              className="rounded-md border border-gray-300 px-3 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-50"
            >
              Randomise
            </button>
            <label className="flex items-center gap-2 text-sm text-gray-700">
              <input type="checkbox" checked={fail} onChange={e => setFail(e.target.checked)} />
              Make it fail
            </label>
            <label className="flex items-center gap-2 text-sm text-gray-700">
              Pause (seconds)
              <input
                type="number"
                min={0}
                max={MAX_PAUSE}
                value={pause}
                onChange={e => setPause(e.target.value)}
                className="w-24 rounded-md border border-gray-300 px-2 py-1 text-sm"
              />
            </label>
            <button
              type="button"
              onClick={run}
              disabled={starting || problem !== null || pauseProblem !== null}
              className="ml-auto rounded-md bg-indigo-600 px-4 py-1.5 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
            >
              {starting ? 'Starting…' : 'Run job'}
            </button>
          </div>
        </div>
      )}

      <div className="bg-white rounded-lg border border-gray-200 overflow-x-auto">
        {loading ? (
          <div className="p-8 space-y-3">
            {Array.from({ length: 3 }).map((_, i) => (
              <div key={i} className="h-6 bg-gray-200 rounded animate-pulse" />
            ))}
          </div>
        ) : jobs.length === 0 ? (
          <div className="p-8 text-center text-gray-400 text-sm">No jobs yet</div>
        ) : (
          <table className="min-w-full divide-y divide-gray-200">
            <thead className="bg-gray-50">
              <tr>
                {['Job', 'Status', 'Counted', 'Total', 'Started by', 'When', 'Took'].map(h => (
                  <th key={h} className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="bg-white divide-y divide-gray-200">
              {jobs.map(job => (
                <tr key={job.number} className="hover:bg-gray-50">
                  <td className="px-4 py-3 text-sm font-mono text-gray-900">#{job.number}</td>
                  <td className="px-4 py-3 text-sm">
                    <span
                      className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium ${
                        STATUS_BADGE[job.status] ?? 'bg-gray-100 text-gray-800'
                      }`}
                    >
                      {job.status}
                    </span>
                    {job.status === 'failed' && (
                      <p className="mt-1 text-xs text-red-700">
                        {job.error}
                        {job.error_message && `: ${job.error_message}`}
                        {job.error_position !== null && ` (number ${job.error_position} of ${job.size})`}
                      </p>
                    )}
                  </td>
                  <td className="px-4 py-3 text-sm text-gray-900">{job.count} of {job.size}</td>
                  <td className="px-4 py-3 text-sm text-gray-900">{job.total.toFixed(2)}</td>
                  <td className="px-4 py-3 text-sm text-gray-500">{job.created_by_name || job.created_by || '—'}</td>
                  <td className="px-4 py-3 text-sm text-gray-500">{new Date(job.created_at).toLocaleString()}</td>
                  <td className="px-4 py-3 text-sm text-gray-500">{duration(job)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  )
}
