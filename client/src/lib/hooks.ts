// Small shared hooks.
import { useQuery } from '@tanstack/react-query'
import { useEffect } from 'react'
import { useSearchParams } from 'react-router'
import type { DealRules } from '../../../shared/rules.ts'
import { api } from './api.ts'

/** Sets the browser tab title. */
export function useTitle(title: string) {
  useEffect(() => {
    document.title = `${title} | GroupDrive`
  }, [title])
}
/** The current deal rules, so help pages always show the real numbers. */
export const useRules = () =>
  useQuery({
    queryKey: ['rules'],
    queryFn: () => api<{ rules: DealRules }>('/rules').then((r) => r.rules),
    staleTime: 10 * 60_000,
  })
/** Where to go after logging in. Only pages on this site are allowed. */
export function useNext(fallback: string) {
  const next = useSearchParams()[0].get('next')
  return next && /^\/(?![/\\])/.test(next) ? next : fallback
}
/** The first page for each role. */
export const homeFor = (role: string) =>
  role === 'buyer' ? '/account' : role === 'dealer' ? '/dealer' : '/admin'
