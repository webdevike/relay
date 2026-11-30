import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReviewPr } from '@evaos/contract'
import { invoke } from '../ipc'
import { prKey } from './review-model'

interface Ref {
  repo: string
  number: number
}

interface Snapshot {
  key: string
  pr: ReviewPr
  at: number
}

/** One route's cached PR, with refresh errors scoped to it. A late reply cannot replace a newer read. */
export function useReviewPr(ref: Ref | null) {
  const { repo, number } = ref ?? {}
  const key = ref ? prKey(ref) : ''
  const [data, setData] = useState<Snapshot | null>(null)
  const [problem, setProblem] = useState<{ key: string; message: string } | null>(null)
  const request = useRef(0)
  const active = useRef<string | null>(null)
  const load = useCallback(async (): Promise<boolean> => {
    if (repo === undefined || number === undefined || active.current !== key) return false
    const id = ++request.current
    setProblem(null)
    const result = await invoke('reviews.pr', { repo, number })
    if (id !== request.current) return false
    if (result.ok) setData({ key, pr: result.value, at: Date.now() })
    else setProblem({ key, message: result.error.message })
    return result.ok
  }, [key, repo, number])
  useEffect(() => {
    active.current = key
    void load()
    return () => {
      active.current = null
      request.current += 1
    }
  }, [key, load])
  return {
    data: data?.key === key ? data : null,
    error: problem?.key === key ? problem.message : null,
    load,
  }
}
