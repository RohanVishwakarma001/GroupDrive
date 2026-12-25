// OpenTelemetry tracing: shows where the time goes inside each request. Loaded before the app
// with --import, and does nothing unless OTEL_EXPORTER_OTLP_ENDPOINT is set.
import { register } from 'node:module'
import type { NodeSDK } from '@opentelemetry/sdk-node'

let sdk: NodeSDK | undefined

if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT) {
  // Lets OpenTelemetry follow packages loaded with import
  register('@opentelemetry/instrumentation/hook.mjs', import.meta.url)
  const [
    { NodeSDK },
    { HttpInstrumentation },
    { ExpressInstrumentation },
    { MongooseInstrumentation },
    { UndiciInstrumentation },
  ] = await Promise.all([
    import('@opentelemetry/sdk-node'),
    import('@opentelemetry/instrumentation-http'),
    import('@opentelemetry/instrumentation-express'),
    import('@opentelemetry/instrumentation-mongoose'),
    import('@opentelemetry/instrumentation-undici'),
  ])
  sdk = new NodeSDK({
    serviceName: process.env.OTEL_SERVICE_NAME ?? 'groupdrive-api',
    instrumentations: [
      new HttpInstrumentation({
        ignoreIncomingRequestHook: (req) => req.url === '/api/health',
        // Searches can contain names and phone numbers, and an address can identify a visitor
        requestHook: (span) => {
          for (const key of ['url.query', 'client.address', 'network.peer.address'])
            span.setAttribute(key, '[hidden]')
        },
      }),
      new ExpressInstrumentation(),
      // Record which query ran, but never the values in it
      new MongooseInstrumentation({ dbStatementSerializer: (operation) => operation }),
      new UndiciInstrumentation(), // Calls to the payment and SMS services
    ],
  })
  sdk.start()
}

/** Sends any waiting traces before the server stops. */
export const stopTracing = async () => sdk?.shutdown().catch(() => {})
