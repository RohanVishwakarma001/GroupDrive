// Starts the website.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { RouterProvider } from 'react-router/dom'
import { ApiError } from './lib/api.ts'
import { LiveUpdates } from './lib/live.tsx'
import { router } from './router.tsx'
import './index.css'

/** Retries network and server errors twice, but not refusals such as "not found". */
const client = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 10_000,
      retry: (count, error) =>
        count < 2 && !(error instanceof ApiError && error.status >= 400 && error.status < 500),
    },
  },
})
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={client}>
      <LiveUpdates />
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
)
