const { PostHog } = require('posthog-node')

const token = process.env.POSTHOG_PROJECT_TOKEN
const host = process.env.POSTHOG_HOST

if (!token && process.env.NODE_ENV !== 'production') {
    console.warn('POSTHOG_PROJECT_TOKEN variable required by PostHog is missing or un-configured, this causes events to be silently missed. This error stops appearing once POSTHOG_PROJECT_TOKEN is configured')
}

// One client for the lifetime of the process. Null when PostHog is not configured,
// so call sites should use optional chaining: posthog?.capture(...)
const posthog = token
    ? new PostHog(token, {
        host,
        enableExceptionAutocapture: true
    })
    : null

module.exports = posthog
