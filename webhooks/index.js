console.log(`CWD: ${process.cwd()}`)

const { port, secret, sites, cf_email, cf_key, cf_zone_id } = require(`${process.cwd()}/config.json`)
const http = require('http')
const request = require('request-promise')
const crypto = require('crypto')
const {
    spawn
} = require('child_process')
const fs = require('fs')
const path = require('path')
const vuepress = require('vuepress')

// No user identity exists here (callers are GitHub webhooks), so events use a service-level id.
const DISTINCT_ID = 'webhooks-server'
// Loading this module starts PostHog exception autocapture (uncaught exceptions and unhandled rejections)
const posthog = require('./posthog')
const { logger: phLogger, shutdownLogs } = require('./posthog-logs')

// Flush queued events (with a bounded wait) before the process exits on a termination signal
for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, async () => {
        try {
            await Promise.all([posthog?.shutdown(3000), shutdownLogs(3000)])
        } catch (e) {
            // never let analytics block exit
        }
        process.exit(0)
    })
}

console.log(`Port: ${port}`)
console.log(`Secret: ${secret}`)
console.log(`CF_Email: ${cf_email}`)
console.log(`CF_Key: ${cf_key}`)
console.log(`CF_Zone_Id: ${cf_zone_id}`)

async function buildVuePress(path) {
    const app = vuepress.createApp({
        sourceDir: path,
    })
    await app.process()
    return app.build()
}

async function purgeCloudflareCache(urls, site) {
    let failedBatches = 0
    for (let index = 0; index < urls.length; index += 30) {
        let sliced = urls.slice(index, index + 30 < urls.length ? urls.length : index + 30)
        try {
            let res = await request(
                {
                    url: `https://api.cloudflare.com/client/v4/zones/${cf_zone_id}/purge_cache`,
                    method: 'POST',
                    body: {
                        "files": sliced
                    },
                    json: true,
                    headers: {
                        "X-Auth-Email": cf_email,
                        "X-Auth-Key": cf_key
                    }
                })
            console.log(JSON.stringify(res))
        } catch (e) {
            failedBatches++
            console.log(JSON.stringify(e))
            posthog?.captureException(e, { distinctId: DISTINCT_ID })
        }
    }
    posthog?.capture({
        distinctId: DISTINCT_ID,
        event: 'cloudflare_cache_purged',
        properties: { site, url_count: urls.size ?? urls.length, failed_batches: failedBatches }
    })
}

function collectTargets(body) {
    let targets = new Set()
    body.commits.forEach(commit => {
        let changes = commit.added.concat(commit.removed).concat(commit.modified)
        changes.forEach(change => {
            let i = change.indexOf('/')
            if (i != -1) {
                let target = change.substring(0, i)
                if (target in sites) {
                    targets.add(target)
                }
            }
        })
    })

    return targets
}

function collectFiles(parent, files) {
    fs.readdirSync(parent).forEach(file => {
        var child = parent + path.sep + file;
        if (fs.lstatSync(child).isDirectory()) {
            collectFiles(child, files);
        } else {
            files.push(parent + path.sep + file);
        }
    });
}

function collectUrls(target, path) {
    let urls = new Set()

    let files = []
    collectFiles(path, files)
    for (const file of files) {
        urls.add(`https://${sites[target]}/${file.replace(path, "").replace(/\\/g, "/").substring(1)}`)
    }

    return urls
}

http.createServer(function (req, res) {
    let body = []

    req.on('error', (err) => {
        console.error(err)
        posthog?.captureException(err, { distinctId: DISTINCT_ID })
    }).on('data', function (data) {
        body.push(data)
    }).on('end', async () => {
        res.on('error', (err) => {
            console.error(err)
            posthog?.captureException(err, { distinctId: DISTINCT_ID })
        })

        body = Buffer.concat(body).toString()

        let sig = "sha1=" + crypto.createHmac('sha1', secret).update(body).digest('hex')

        if (process.env.NODE_ENV === 'production') {
            if (req.headers['x-hub-signature'] != sig) {
                console.error(`bad request: ${req.headers['x-hub-signature']} rather than ${sig}`)
                posthog?.capture({
                    distinctId: DISTINCT_ID,
                    event: 'webhook_signature_rejected',
                    properties: { has_signature_header: Boolean(req.headers['x-hub-signature']) }
                })
                res.statusCode = 403
                res.end()
                return
            }
        }

        let targets
        try {
            targets = collectTargets(JSON.parse(body))
        } catch (e) {
            console.log(e)
            res.write(e.toString())
            res.write('\n')
        }
        targets.forEach(value => {
            res.write(`Site https://${sites[value]} requires rebuild.\n`)
            console.log(`Site https://${sites[value]} requires rebuild`)
        })

        res.write("Calling git pull...\n")
        console.log("Calling git pull")
        let child = spawn('git', ['pull'])
        child.stdout.on('data', function (data) {
            res.write(data)
            console.log(data.toString())
        })
        child.stderr.on('data', function (data) {
            res.write(data)
            console.error(data.toString())
        })
        child.on('close', async (code) => {
            res.write(`Child process exited with code ${code}`)
            console.log(`Child process exited with code ${code}`)
            phLogger.info('git pull finished', { exit_code: code, sites_requiring_rebuild: targets ? targets.size : 0 })
            posthog?.capture({
                distinctId: DISTINCT_ID,
                event: 'git_pull_completed',
                properties: { exit_code: code, sites_requiring_rebuild: targets ? targets.size : 0 }
            })

            res.statusCode = 200
            res.end()

            for (const target of targets) {
                console.log(`vuepress build ../${target}...`)
                const buildStart = Date.now()
                try {
                    await buildVuePress(`../${target}`)
                } catch (e) {
                    console.error(e)
                    phLogger.error('site rebuild failed', { site: target, duration_ms: Date.now() - buildStart })
                    posthog?.captureException(e, { distinctId: DISTINCT_ID })
                    posthog?.capture({
                        distinctId: DISTINCT_ID,
                        event: 'site_rebuild_completed',
                        properties: { site: target, success: false, duration_ms: Date.now() - buildStart }
                    })
                    continue
                }
                posthog?.capture({
                    distinctId: DISTINCT_ID,
                    event: 'site_rebuild_completed',
                    properties: { site: target, success: true, duration_ms: Date.now() - buildStart }
                })
                phLogger.info('site rebuild succeeded', { site: target, duration_ms: Date.now() - buildStart })
                console.log(`purge Cloudflare cache...`)

                let urls = collectUrls(target, `../${target}/.vuepress/dist`)
                urls.forEach(value => {
                    console.log(`Url ${value} requires purge cache`)
                })
                await purgeCloudflareCache(urls, target)
            }
        })
    })
}).listen(port, () => {
    phLogger.info('webhooks server listening', { port })
});