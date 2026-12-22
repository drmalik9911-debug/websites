// Dedicated PostHog log exporter. Only lines emitted through `logger` below are sent to PostHog;
// the app's existing console output is not exported.
const { LoggerProvider, BatchLogRecordProcessor } = require('@opentelemetry/sdk-logs')
const { OTLPLogExporter } = require('@opentelemetry/exporter-logs-otlp-http')
const { resourceFromAttributes } = require('@opentelemetry/resources')
const { SeverityNumber } = require('@opentelemetry/api-logs')

const token = process.env.POSTHOG_PROJECT_TOKEN
const host = process.env.POSTHOG_HOST

let provider = null
let otelLogger = null

if (token && host) {
    try {
        provider = new LoggerProvider({
            resource: resourceFromAttributes({ 'service.name': 'webhooks-server' }),
            processors: [
                new BatchLogRecordProcessor(
                    new OTLPLogExporter({
                        url: `${host.replace(/\/+$/, '')}/i/v1/logs`,
                        headers: { Authorization: `Bearer ${token}` }
                    })
                )
            ]
        })
        // Take the logger from the provider we built, not from the global `logs` API
        otelLogger = provider.getLogger('webhooks-posthog')
    } catch (e) {
        console.warn('Could not start PostHog log export', e)
        provider = null
        otelLogger = null
    }
} else if (process.env.NODE_ENV !== 'production') {
    console.warn('POSTHOG_PROJECT_TOKEN and POSTHOG_HOST variables required by PostHog logs are missing or un-configured, this causes logs to be silently missed. This error stops appearing once POSTHOG_PROJECT_TOKEN and POSTHOG_HOST are configured')
}

function emit(severityText, severityNumber, body, attributes) {
    if (!otelLogger) return
    try {
        otelLogger.emit({ severityText, severityNumber, body, attributes })
    } catch (e) {
        // logging must never break the app
    }
}

const logger = {
    info: (body, attributes) => emit('info', SeverityNumber.INFO, body, attributes),
    warn: (body, attributes) => emit('warn', SeverityNumber.WARN, body, attributes),
    error: (body, attributes) => emit('error', SeverityNumber.ERROR, body, attributes)
}

// Flush at shutdown only, with a bounded wait
async function shutdownLogs(timeoutMs = 3000) {
    if (!provider) return
    try {
        await Promise.race([
            provider.shutdown(),
            new Promise(resolve => setTimeout(resolve, timeoutMs))
        ])
    } catch (e) {
        // never let log delivery block exit
    }
}

module.exports = { logger, shutdownLogs }
